import type { KnownLine, RequestRef } from "../domain/requests";
import { BY_PLATFORM } from "../domain/todos";
import { tidyName, TIDYING_NOTHING } from "../conversation-words";
import { addTodoNeed, needsForTodos, removeTodoNeed } from "../store/bound/needs";
import { getTeam, lockRequest, mergeRequestInto, recordEvents, requestEvents, setRequestNeed, setRequestRanks, teamTidiedBy } from "../store/bound/teams";
import { updateTodo } from "../store/bound/todo-writes";
import type { StoredRequest } from "../store/requests";
import { closeRequest, requestClosedTold, type RequestTellers } from "./close";
import { requestBody } from "./file";
import { standingAnswers } from "./position";
import { recordRequest } from "./record";
import { follow, PressRefused, type Moved } from "./team-press";
import { planOf, type TidyGave, type TidyPlan } from "./tidy-plan";
import { answeredLine, sourceWords } from "./words";

const refuse = (words: string): never => {
  throw new PressRefused(words, 400);
};

/**
 * What a tidy writes (AFK-14298, part E of AFK-14150's plan), once
 * `planOf` has read it whole: answers found elsewhere, merges, rewrites and
 * the order, in turn. The wake is `tidy-wake.ts`'s and what the session
 * reads `tidy-read.ts`'s.
 */

export interface Tidied {
  merged: { ref: string; into: string }[];
  closed: { ref: string; where: string }[];
  rewritten: string[];
  ordered: number;
}

/** The actor a tidy's writes and Audit's rows name. */
const AFK = { name: "afk" };

/**
 * Tidy a team's open requests, as its tidying session gave it (AFK-14298):
 * read whole and refused, nothing written, where any part is wrong. Then,
 * in turn: each request answered elsewhere recorded with where and closed
 * done; each merge's waiting work moved onto the kept request with its
 * duplicates' what-we-know lines and part answers, and each duplicate closed
 * as merged; each rewrite; and the order.
 */
export async function tidyRequests(teamId: string, tidiedFor: string, gave: TidyGave, tell?: RequestTellers): Promise<Tidied> {
  const team = (await getTeam(teamId)) ?? refuse("That team has been removed, so there is nothing to tidy.");
  const plan = await planOf(gave, team, tidiedFor);
  const occasion = `tidying for ${tidyName(tidiedFor)}`;
  const closed: Tidied["closed"] = [];
  for (const a of plan.answered) closed.push(await answerElsewhere(team, a, occasion, tell));
  const merged: Tidied["merged"] = [];
  for (const m of plan.merges) for (const d of m.merge) merged.push(await mergeOne(d, m.keep, tidiedFor, occasion));
  for (const w of plan.rewrites) await rewrite(w, occasion);
  if (plan.order) await setRequestRanks(team.id, plan.order.map((r, i) => ({ id: r.id, rank: i + 1 })), tidiedFor);
  return { merged, closed, rewritten: plan.rewrites.map((w) => w.request.ref), ordered: plan.order?.length ?? 0 };
}

/**
 * One request answered elsewhere: its answer recorded with where, then
 * closed done as any full answer closes it. Where it was found rides on the
 * answer's `source` alone, which each reader's cut names or hides
 * (`tidy-cut.ts`); its `saidBy`, the closing's reason and Audit's row name
 * no document or request, since nothing cuts them.
 */
async function answerElsewhere(team: { id: string; clientId: string }, a: TidyPlan["answered"][number], occasion: string, tell?: RequestTellers): Promise<{ ref: string; where: string }> {
  const where = sourceWords(a.source);
  const reason = `Answered elsewhere: ${a.words}`;
  let moved: Moved = { state: "open", closing: null };
  const gate = async () => {
    const now = await lockRequest(a.request.id);
    if (!now || now.state !== "open") refuse(`${a.request.ref} has closed since it was read.`);
  };
  const then = async () => {
    moved = await follow({ request: a.request, fullness: "full", reason, by: null });
  };
  const event = { kind: "answer" as const, requestId: a.request.id, at: new Date().toISOString(), how: "elsewhere" as const, source: a.source, words: a.words, saidBy: "afk", fullness: "full" as const, corrects: null };
  await recordEvents(team, [event], null, { gate, then });
  await recordRequest({ productId: a.request.productId, on: a.request.ref, by: AFK, what: `Recorded ${a.request.ref} as answered elsewhere, ${occasion}` });
  if (moved.closing) await requestClosedTold({ ...a.request, state: "closed" }, { how: moved.closing, reason, by: AFK }, tell);
  return { ref: a.request.ref, where };
}

/**
 * One duplicate merged into the request kept: each open work that needs it
 * needs the kept request instead, written before the duplicate closes so a
 * Do parked on it waits on the kept one rather than hearing a close; the
 * kept request names it and takes its what-we-know lines and part answers;
 * then it closes won't do as merged.
 */
async function mergeOne(dup: StoredRequest, keep: StoredRequest, tidiedFor: string, occasion: string): Promise<{ ref: string; into: string }> {
  const waiting = ((await needsForTodos([dup.id])).get(dup.id)?.neededBy ?? []).filter((w) => w.state === "open");
  for (const w of waiting) {
    await addTodoNeed(BY_PLATFORM, w.id, keep.id);
    await removeTodoNeed(BY_PLATFORM, w.id, dup.id);
  }
  const events = (await requestEvents([dup.id])).get(dup.id)!;
  const parts: KnownLine[] = standingAnswers(events.answers)
    .filter((a) => a.fullness === "part")
    .map((a) => ({ line: `Answered in part: "${a.words}"`, source: answeredLine(a) }));
  const into: RequestRef = { id: keep.id, ref: keep.ref, productId: keep.productId };
  // A line the kept request already holds, word for word with its source, isn't added again.
  const held = new Set(keep.request.known.map((k) => `${k.line}\n${k.source}`));
  const known = [...dup.request.known, ...parts].filter((k) => !held.has(`${k.line}\n${k.source}`));
  await mergeRequestInto(keep.id, { id: dup.id, ref: dup.ref, productId: dup.productId }, known);
  await closeRequest(dup, { how: "merged", reason: "Merged into a request asking the same", by: AFK, merged: { into, tidiedFor } }, { actor: BY_PLATFORM, closedBy: "platform" });
  await auditMerge(dup, keep, occasion);
  return { ref: dup.ref, into: keep.ref };
}

/**
 * Audit's row for a merge, on each product's list naming only that
 * product's own request, since a reader of one product's Audit may not see
 * the other: one row naming both where they share a product.
 */
async function auditMerge(dup: StoredRequest, keep: StoredRequest, occasion: string): Promise<void> {
  if (dup.productId === keep.productId) return await recordRequest({ productId: keep.productId, on: keep.ref, by: AFK, what: `Merged ${dup.ref} into ${keep.ref}, ${occasion}` });
  await recordRequest({ productId: dup.productId, on: dup.ref, by: AFK, what: `Merged ${dup.ref} into a request asking the same, ${occasion}` });
  await recordRequest({ productId: keep.productId, on: keep.ref, by: AFK, what: `Merged a request asking the same into ${keep.ref}, ${occasion}` });
}

/** A request's title and need rewritten: its todo's title and body by the todo writes, which keep the old in its history. */
async function rewrite(w: TidyPlan["rewrites"][number], occasion: string): Promise<void> {
  const r = w.request.request;
  await setRequestNeed(w.request.id, w.need);
  await updateTodo(BY_PLATFORM, w.request.id, { title: w.title, body: requestBody({ need: w.need, why: r.why, known: r.known, neededBy: r.neededBy ?? undefined }) });
  await recordRequest({ productId: w.request.productId, on: w.request.ref, by: AFK, what: `Rewrote ${w.request.ref}, ${occasion}` });
}

/**
 * What `tidy_requests` does for the session started to tidy a team
 * (AFK-14298), and what it tells the session: what it did, or why nothing
 * was done, so it calls again put right.
 */
export async function tidyRequestsFor(sessionId: string, gave: TidyGave): Promise<string> {
  const t = await teamTidiedBy(sessionId);
  if (!t) return TIDYING_NOTHING;
  try {
    return tidiedWords(await tidyRequests(t.teamId, t.for, gave));
  } catch (e) {
    if (e instanceof PressRefused) return `Nothing was tidied: ${e.message} Put it right and call tidy_requests again.`;
    throw e;
  }
}

/** What a tidy tells its session. */
export function tidiedWords(done: Tidied): string {
  const parts = [
    ...done.merged.map((m) => `merged ${m.ref} into ${m.into}`),
    ...done.closed.map((c) => `closed ${c.ref}, answered in ${c.where}`),
    ...(done.rewritten.length ? [`rewrote ${done.rewritten.join(", ")}`] : []),
    ...(done.ordered ? [`ordered ${done.ordered} ${done.ordered === 1 ? "request" : "requests"}`] : []),
  ];
  return `Tidied: ${parts.length ? parts.join("; ") : "nothing"}. End your turn.`;
}
