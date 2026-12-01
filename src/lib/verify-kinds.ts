import { planVerificationsOf } from "./store/bound/plan-verifications";
import { getProduct } from "./store/bound/products";
import { requeueRangeReview, startRangeReviewRow } from "./store/bound/range-reviews";
import { getSession } from "./store/bound/sessions";
import { startVerification } from "./store/bound/verifications";
import { planVerifyTitle, rangeReviewTitle, rangeVerifyName, verifyTitle, type PlanVerification, type RangeReview, type Verification } from "./domain/chrome-status";
import { servedHistory } from "./history/pools";
import { isPlatformProduct } from "./history/reach";
import { PLATFORM_SKILLS } from "./job-profiles";
import { planVerifyPreamble, rangeVerifyPreamble, verifyPreamble, type CellSetup } from "./preambles";
import type { PlatformText } from "./platform-text";
import type { VerifyKind } from "./verify-rounds";
import type { RoundRecord } from "./verify-round-of";
import { rangeReviewFindings } from "./verify-findings";
import { planVerifyTask, rangeVerifyTask, verifyTask, type PlanVerifyHistory } from "./wakes";
import { log } from "./log";
import { productSessionName } from "./session-name";
import { bornPlanVerify, lapsePlanVerify, planDraftOf } from "./plan-verify";
import { unstartedNote } from "./first-turn";
import { planJourneys } from "./verify-journeys";

/**
 * The server's half of a Verify (AFK-2008): which kind a session is, and
 * each kind's adapter, so the session manager keeps one spec builder and one
 * start for all three, and the pure round rules (`verify-rounds.ts`) are
 * read from the store and the live map here.
 *
 * A fourth kind is one adapter here (`VERIFY_ADAPTERS`, which the compiler
 * asks for), its name in `VERIFY_KINDS` with its `KIND_SPEND` and
 * `ROUND_GRACE` rows, and its read in `roundOfSession` (`verify-round-of.ts`).
 * What the verify job may do (push, a ref, its surface, its spend) stays on
 * its one `JOB_PROFILE` row.
 */

export { roundOfSession, type RoundOf, type RoundRecord } from "./verify-round-of";

/** What every kind's briefing shares, as the session manager's spec builder works it out. */
export interface VerifyBriefingFacts {
  workspacePath: string;
  name: string;
  credentials?: { vars: string[]; job: string };
  context: string;
  /** Where the Do's branch can be copied (AFK-1860): `ProofPlace` in preambles.ts. */
  proofPlace?: "branch-copy" | "dev-server";
  /** In a cell, the product's setup to run in its clone (AFK-4626). */
  setup?: CellSetup | null;
}

/**
 * One kind of Verify, as the session manager starts and briefs it. Its
 * record, whom it tells and how it lapses stay in its own module
 * (`verify.ts`, `plan-verify.ts`, `range-review.ts`), which `record_verify`
 * reaches through `roundOfSession`.
 */
export interface VerifyKindAdapter<K extends VerifyKind> {
  kind: K;
  /** The one skill its session runs: a Verify is offered nothing else (AFK-1988's finding). */
  skill: string;
  /**
   * Where its start is admitted: `ceiling`, queued and started by the ready
   * sweep inside the cell's ceiling, as a Do is, since it may run the suite;
   * `now`, started as it is asked, outside the ceiling, since it reads and
   * runs no suite (a plan's exploration, a range's delivery).
   */
  admission: "ceiling" | "now";
  /**
   * What undoing a claim whose session never came up does: `requeue`, back
   * for its sweep to start again; `lapse`, ended, since nothing would start
   * it again (a plan's exploration asks anew).
   */
  undo: "requeue" | "lapse";
  /** What its session goes by: the last segment of its peer name, `afk/verify/<this>`. */
  nameOf(round: RoundRecord[K]): Promise<string>;
  /** Its briefing, from what every kind's shares. */
  preamble(round: RoundRecord[K], facts: VerifyBriefingFacts): Promise<string>;
  /** Its first prompt and title, or why it can't start. */
  brief(round: RoundRecord[K]): Promise<{ task: PlatformText; title: string } | string>;
  /** Claim the round for its newborn session, before its spec is built; false where it no longer can be. */
  claim(round: RoundRecord[K], sessionId: string): Promise<boolean>;
  /**
   * Undo the claim of a start whose session never reached its first turn, as
   * `undo` says, saying `why` (AFK-5298): in this process (`ifStartFails`), or
   * cut by a restart and read by its sweep (`firstTurnMissed`).
   */
  release(round: RoundRecord[K], sessionId: string, why: string): Promise<void>;
}

const change: VerifyKindAdapter<"change"> = {
  kind: "change",
  skill: PLATFORM_SKILLS.verify,
  admission: "ceiling",
  undo: "requeue",
  nameOf: async (v) => (await todoRef(v.todoId)) ?? "product",
  preamble: async (_v, facts) => verifyPreamble(facts),
  brief: async (v) => {
    const { briefOf } = await import("./verify");
    const brief = await briefOf(v);
    if (!brief) return "its todo or its product is gone";
    return { task: verifyTask(brief.todo.ref, v, brief.earlier, { findings: brief.findings, rules: brief.rules, history: servedHistory("verify", isPlatformProduct(brief.product)), name: productSessionName(brief.product.slug, "verify", brief.todo.ref) }), title: verifyTitle(brief.todo.ref, v.round) };
  },
  claim: async (v, sessionId) => await startVerification(v.id, sessionId),
  release: async (v, _sessionId, why) => {
    const { requeueUnstartedVerify } = await import("./verify");
    await requeueUnstartedVerify(v, why);
  },
};

/** How a plan Verify on this product reads history (AFK-10522): afk's own reads it by query_history or, where the hub names no connection, by read_session; any other its round's exploration alone. */
function planHistory(product: { slug: string | null } | null | undefined): PlanVerifyHistory {
  if (!product || !isPlatformProduct(product)) return "round";
  return servedHistory("verify", true) ? "query_history" : "read_session";
}

const plan: VerifyKindAdapter<"plan"> = {
  kind: "plan",
  skill: PLATFORM_SKILLS.verifyPlan,
  admission: "now",
  undo: "lapse",
  nameOf: async (v) => (await getSession(v.explorationSessionId))?.ref ?? "product",
  preamble: async (v, facts) => planVerifyPreamble({ ...facts, ref: (await getSession(v.explorationSessionId))?.ref ?? "an exploration" }),
  brief: async (v) => {
    const exploration = await getSession(v.explorationSessionId);
    if (!exploration) return "its exploration is gone";
    const ref = exploration.ref ?? exploration.title;
    const draft = v.docId ? { docId: v.docId } : { designId: v.designId! };
    const read = await planDraftOf(draft);
    if (!read) return "its draft is gone";
    const earlier = (await planVerificationsOf(v.explorationSessionId, draft)).filter((o) => o.round < v.round && o.state !== "lapsed");
    const { acceptedArchitecture } = await import("./architect");
    const product = await getProduct(v.productId);
    const architecture = product?.rolesOn.includes("architect") ? (await acceptedArchitecture(product.id))?.id : undefined;
    const journeys = await planJourneys(v.productId);
    return {
      task: planVerifyTask({ ref, sessionId: exploration.id, title: read.title }, v, earlier, { architecture, history: planHistory(product), journeys }),
      title: planVerifyTitle(ref, v.round),
    };
  },
  claim: async (v, sessionId) => {
    await bornPlanVerify(v.id, sessionId);
    return true;
  },
  release: async (v, sessionId, why) => {
    await lapsePlanVerify({ ...v, sessionId }, { tell: true, why: unstartedNote(why) });
  },
};

const range: VerifyKindAdapter<"range"> = {
  kind: "range",
  skill: PLATFORM_SKILLS.verifyRange,
  admission: "now",
  undo: "requeue",
  nameOf: async (r) => rangeVerifyName(r.target),
  preamble: async (r, facts) => rangeVerifyPreamble({ ...facts, target: r.target }),
  brief: async (r) => {
    // The fixes earlier reviews filed over these commits, which a finding cites rather than files again (AFK-2246).
    const { earlierFixes } = await import("./range-review");
    const earlier = await earlierFixes(r).catch((e) => {
      log.error("verify-kinds", `the earlier fixes over ${r.target}'s range couldn't be read for its release Verify`, e);
      return [];
    });
    return { task: rangeVerifyTask(r, await rangeReviewFindings(r), earlier), title: rangeReviewTitle(r.target, r.ranges) };
  },
  claim: async (r, sessionId) => await startRangeReviewRow(r.id, sessionId),
  release: async (r, _sessionId, why) => {
    // Counted for the range sweep's backoff, with a line for each (AFK-4781).
    if (await requeueRangeReview(r.id, why)) log.error("verify-kinds", `the release Verify of ${r.target}'s range didn't start, so its clock tries it again after its backoff: ${why}`);
  },
};

/** Every kind's adapter. */
export const VERIFY_ADAPTERS: { [K in VerifyKind]: VerifyKindAdapter<K> } = { change, plan, range };

async function todoRef(todoId: string): Promise<string | null> {
  const { getTodo } = await import("./store/bound/products");
  return (await getTodo(todoId))?.ref ?? null;
}
