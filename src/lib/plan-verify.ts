import { createHash } from "node:crypto";
import { getDesign } from "./store/bound/designs";
import { getDoc } from "./store/bound/docs";
import { createPlanVerification, endPlanVerification, planVerificationOfSession, planVerificationsOf, runningPlanVerifications, setPlanVerificationSession } from "./store/bound/plan-verifications";
import { type PlanVerification, type RulingAsk } from "./domain/chrome-status";
import { type VerificationOutcome } from "./domain/todos";
import type { VerifyVerdict } from "./verify-types";
import { askRound, cappedWords, lastRoundWords, ROUND_GRACE, verdictRefusal } from "./verify-rounds";
import { rulingsFromStore } from "./verify-rulings";
import { roundLost } from "./round-lost";
import { firstTurnMissed, missedWords, unstartedNote } from "./first-turn";
import { planVerifySaid } from "./wakes";
import { log } from "./log";
import { launchManager } from "./session-spec";
import { goneNote } from "./verify-idle";

/**
 * A plan Verify (AFK-1750, T9 of AFK-1676's plan): the Verify job reading one
 * of an exploration's drafts, against the product's policies and the code it
 * touches, before `make_plan` makes it a plan. The replay's plan checkers
 * found what later went wrong, and the serious security findings traced to
 * decisions made when the work was planned (decision 7).
 *
 * - **Only `make_plan` is gated** (AFK-1676's call). A draft becomes a plan
 *   only with a pass on its content as it stands. A plan edited afterwards is
 *   not gated again, and `add_todo` never is: a found defect needs no pass.
 * - **A pass follows the content, not the call.** It is recorded on a key of
 *   what the Verify read: a hash of a document's title and text, or a
 *   design's version, with the latest version of each design a document
 *   links unpinned. An edit before `make_plan` needs another round, and a
 *   document written while its round reads it lapses that round, even where
 *   the write was put back (AFK-2171): the Verify reads it live.
 * - **The exploration asks and carries on.** It can't rest as a Do does, so
 *   `verify_plan` starts the round at once, outside the cell's ceiling (it
 *   runs no suite and a person is waiting), and the verdict reaches the
 *   exploration as a platform message: into its turn, or a revival.
 * - **The user rules.** A finding the exploration won't fix goes straight to
 *   the user, who is in the conversation, and the answer is a ruling on the
 *   next round, binding it. There is no dispute step. The exploration names
 *   the question; the answer, and that a person gave it, are read from the
 *   store (AFK-2104, `verify-rulings.ts`). A finding sent back
 *   `FINDING_CAP` times needs a ruling before another round, and past
 *   `VERIFY_BACKSTOP` send-backs every finding still standing does.
 */

export type PlanDraft = { docId: string } | { designId: string };

/** A draft as a plan Verify reads it: its title, and the key of its content as it stands. */
export async function planDraftOf(
  draft: PlanDraft,
): Promise<{ title: string; contentKey: string; link: string; sessionId: string | null; plan: boolean; record: boolean; updatedAt?: string } | null> {
  if ("docId" in draft) {
    const doc = await getDoc(draft.docId);
    if (!doc) return null;
    const hash = createHash("sha256").update(doc.title).update("\n").update(doc.content);
    // A design it links unpinned is read at its latest version, so that version is part of what was read (AFK-2171).
    for (const id of unpinnedDesigns(doc.content)) hash.update(`\ndesign:${id}@${(await getDesign(id))?.latest ?? "gone"}`);
    return { title: doc.title, contentKey: `doc:${hash.digest("hex")}`, link: `doc:${doc.id}`, sessionId: doc.sessionId, plan: doc.plan, record: doc.record, updatedAt: doc.updatedAt };
  }
  const design = await getDesign(draft.designId);
  if (!design) return null;
  return {
    title: design.title,
    contentKey: `design:${design.id}@${design.latest}`,
    link: `design:${design.id}@${design.latest}`,
    sessionId: design.sessionId,
    plan: design.plan,
    record: false,
  };
}

/** The designs a document links without pinning a version, each once, in order. */
function unpinnedDesigns(content: string): string[] {
  const ids = [...content.matchAll(/design:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?!@\d)/gi)].map((m) => m[1].toLowerCase());
  return [...new Set(ids)].sort();
}

/**
 * Why a round's verdict can't stand for the draft as it is keyed (AFK-2171),
 * or null where it can. A document is read live, so a write to it while the
 * round reads it — even one put back before the verdict — leaves no telling
 * which text the Verify read. A design's round reads the version its key pins.
 */
async function draftMovedDuring(v: PlanVerification): Promise<string | null> {
  const read = await planDraftOf(v.docId ? { docId: v.docId } : { designId: v.designId! });
  if (!read) return "its draft is gone";
  if (v.docId && (read.contentKey !== v.contentKey || (read.updatedAt && Date.parse(read.updatedAt) > Date.parse(v.createdAt)))) {
    return "its draft was changed while it was read";
  }
  return null;
}

/**
 * Whether a running round's session has gone without recording a verdict:
 * by a plan Verify's grace, which also lapses a round whose session was never
 * born a minute on (`ROUND_GRACE`).
 */
export async function planVerifyGone(v: PlanVerification, now = Date.now()): Promise<boolean> {
  return await roundLost(v, ROUND_GRACE.plan, now);
}

/**
 * The plan gate's match (AFK-2558), stated once: whether a round read the
 * draft as it stands, by its content key. `planPassFor` and `askPlanVerify`
 * both read it.
 */
export function planPassHolds(read: { contentKey: string }): (v: Pick<PlanVerification, "contentKey">) => boolean {
  return (v) => v.contentKey === read.contentKey;
}

/**
 * The pass `make_plan` makes a draft a plan on, or why it refuses: no pass
 * on the draft as it stands.
 */
export async function planPassFor(explorationSessionId: string, draft: PlanDraft): Promise<PlanVerification | string> {
  const read = await planDraftOf(draft);
  if (!read) return "no such draft";
  const rounds = await planVerificationsOf(explorationSessionId, draft);
  const holds = planPassHolds(read);
  const pass = rounds.filter((v) => v.state === "passed" && holds(v)).at(-1);
  if (pass) return pass;
  const where = lastRoundWords(rounds, { name: "plan Verify", subject: "the draft", liveTail: ", and its verdict will reach you as a message" });
  return `"${read.title}" has no plan Verify pass on it as it stands: ${where}. A draft becomes a plan only once a plan Verify passes it (AFK-1750): verify_plan({ ${"docId" in draft ? "doc_id" : "design_id"}: "${"docId" in draft ? draft.docId : draft.designId}" }), then make_plan once it passes.`;
}

/**
 * The exploration asks for a plan Verify on one of its drafts: a round
 * started at once. Refused, with what to do instead, where the draft isn't
 * its own, it already passed as it stands, a round is under way, a ruling
 * names no finding of the last round, or the cap leaves a finding owing a
 * ruling.
 */
export async function askPlanVerify(
  productId: string,
  explorationSessionId: string,
  input: { draft: PlanDraft; context?: string; rulings?: RulingAsk[] },
  start: (v: PlanVerification) => Promise<string | null>,
): Promise<{ verification: PlanVerification; already?: "running" } | string> {
  const read = await planDraftOf(input.draft);
  if (!read) return "docId" in input.draft ? `no document ${input.draft.docId}` : `no design ${input.draft.designId}`;
  if (read.sessionId !== explorationSessionId) return `"${read.title}" is not one of this exploration's own drafts: only your own drafts are verified as your plan`;
  if (read.record) return `"${read.title}" is a record of this pass, which is not a plan`;
  const rounds = await planVerificationsOf(explorationSessionId, input.draft);
  for (const live of rounds.filter((v) => v.state === "running")) {
    if (await planVerifyGone(live)) {
      await lapsePlanVerify(live, { tell: false });
      live.state = "lapsed";
    }
  }
  const next = await askRound(rounds, { rulings: input.rulings }, planPassHolds(read), (asks) =>
    rulingsFromStore({ sessionId: explorationSessionId }, asks, rounds, { kind: "plan" }),
  );
  if (typeof next === "string") return next;
  switch (next.kind) {
    case "passed":
      return `your plan Verify already passed "${read.title}" as it stands, in round ${next.pass.round}: make_plan it now`;
    case "live":
      return { verification: next.round, already: "running" };
    case "unknown":
      return next.last
        ? `round ${next.last.round} raised no finding ${next.unknown.join(", ")}: rule on its findings by their ids (${next.ids.join(", ")})`
        : "there is no earlier round to rule on: leave rulings out";
    case "capped":
      return `${cappedWords(next, "your plan Verify", `"${read.title}"`, rounds)} Put ${next.unruled.length === 1 ? "it" : "each"} to the user with ask_questions, its id in the question, then pass each as a ruling: { finding, question }, the question exactly as you asked it. The platform reads their answer from what was recorded.`;
  }
  const verification = await createPlanVerification({
    productId,
    explorationSessionId,
    docId: "docId" in input.draft ? input.draft.docId : null,
    designId: "designId" in input.draft ? input.draft.designId : null,
    contentKey: read.contentKey,
    round: next.round,
    context: (input.context ?? "").slice(0, CONTEXT_MAX),
    rulings: next.rulings,
  });
  let missed: string | null;
  try {
    missed = await start(verification);
  } catch (e) {
    missed = e instanceof Error ? e.message : String(e);
  }
  if (missed) {
    await endPlanVerification(verification.id, "lapsed", [], `its session could not start: ${missed}`);
    return `your plan Verify could not start: ${missed}`;
  }
  return { verification };
}

/** What the exploration hands its plan Verify, at most: the decisions the draft rests on, not the conversation. */
export const CONTEXT_MAX = 8_000;

/** A round's session is born: it names it, so record_verify can find the round. */
export async function bornPlanVerify(id: string, sessionId: string): Promise<void> {
  await setPlanVerificationSession(id, sessionId);
}

/**
 * A plan Verify records its verdict, once, and its exploration hears it at
 * once: into its turn where it is live, revived with it where it is not.
 */
export async function recordPlanVerify(sessionId: string, verdict: VerifyVerdict): Promise<{ verification: PlanVerification; outcome: VerificationOutcome } | string | null> {
  const v = await planVerificationOfSession(sessionId);
  if (!v) return null;
  if (v.state !== "running") return `round ${v.round} already ended (${v.state.replace("_", " ")}): this session records nothing more`;
  const refused = verdictRefusal(verdict, { sendBack: "send the draft back", aSendBack: "a send-back" });
  if (refused) return refused;
  const moved = await draftMovedDuring(v);
  if (moved) {
    if (!(await lapsePlanVerify(v, { tell: true, why: moved }))) return `round ${v.round} already ended: this session records nothing more`;
    return `round ${v.round} lapsed unrecorded: ${moved}, so no verdict can say which text it read. Its exploration is told to ask again; this session records nothing more.`;
  }
  const outcome: VerificationOutcome = verdict.verdict === "pass" ? "passed" : "sent_back";
  if (!(await endPlanVerification(v.id, outcome, verdict.findings, verdict.note ?? null))) return `round ${v.round} already ended: this session records nothing more`;
  const ended: PlanVerification = { ...v, state: outcome, findings: verdict.findings, note: verdict.note ?? null };
  await tellExploration(ended, outcome);
  return { verification: ended, outcome };
}

/** A round whose session ended without a verdict: it counts for nothing, and its exploration is told to ask again. */
export async function lapsePlanVerify(v: PlanVerification, opts: { tell: boolean; why?: string } = { tell: true }): Promise<boolean> {
  const note = opts.why ?? "its session ended without recording a verdict";
  if (!(await endPlanVerification(v.id, "lapsed", [], note))) return false;
  if (opts.tell) await tellExploration({ ...v, state: "lapsed", note }, "lapsed");
  return true;
}

/** Lapse every running round whose session has gone (the park sweep's turn), saying so where it never started. */
export async function lapseLostPlanVerifies(now = Date.now()): Promise<void> {
  for (const v of await runningPlanVerifications()) {
    try {
      if (!(await planVerifyGone(v, now))) continue;
      // One cut before its first turn says so, never "ended without recording a verdict" (AFK-5298).
      const missed = v.sessionId ? await firstTurnMissed(v.sessionId) : null;
      // And one afk ended idle says that (AFK-11200).
      await lapsePlanVerify(v, { tell: true, why: missed ? unstartedNote(await missedWords(missed)) : await goneNote(v.sessionId) });
    } catch (e) {
      log.error("plan-verify", `the park sweep could not read plan Verify round ${v.round} of ${v.explorationSessionId}`, e);
    }
  }
}

/** The exploration hears the verdict: told where it is live, revived with it where it is not. */
async function tellExploration(v: PlanVerification, outcome: VerificationOutcome): Promise<void> {
  const draft: PlanDraft = v.docId ? { docId: v.docId } : { designId: v.designId! };
  const read = await planDraftOf(draft);
  const title = read?.title ?? "your draft";
  const rounds = (await planVerificationsOf(v.explorationSessionId, draft)).map((o) => (o.id === v.id ? v : o));
  try {
    await launchManager().tellAsker(
      { todoId: null, sessionId: v.explorationSessionId },
      () => planVerifySaid(title, v, outcome, rounds),
      { type: "plan_verify_recorded", payload: { planVerificationId: v.id, round: v.round, outcome } },
    );
  } catch (e) {
    log.error("plan-verify", `could not tell exploration ${v.explorationSessionId} its plan Verify's verdict`, e);
  }
}
