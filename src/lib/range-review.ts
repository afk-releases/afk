import { sessionTells } from "./session-tells";
import { getProduct, getTodo } from "./store/bound/products";
import type { RoleWordsEvent } from "./told-stamp";
import { firstTurnMissed, missedWords, unstartedNote } from "./first-turn";
import { rangeReviewsTo } from "./store/bound/range-cover";
import { createRangeReviewUnlessAsked, endRangeReview, noteRangeReviewStartFailure, failedReviewsWithFixes, markRangeReviewFixedTold, rangeReviewOfSession, rangeReviewsFixed, rangeReviewsFor, setRangeReviewFixes } from "./store/bound/range-reviews";
import { getSession, lastSessionEnd } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { coverOf } from "./delivery/range-gate";
import { bareOf, commitsBetween, isAncestor } from "./delivery/verdicts";
import type { RangeReview, ReviewedRange, VerifyFinding } from "./domain/chrome-status";
import type { Delivery } from "./domain/declared-tools";
import type { Product } from "./domain/products";
import type { PlatformText } from "./platform-text";
import { rangeReviewFailedMessage, rangeReviewFixedMessage, rangeReviewLapsedAgainMessage } from "./wakes";
import { verdictRefusal } from "./verify-rounds";
import { log } from "./log";
import { isKillSwitchRefused } from "./kill-switch-refused";
import { sessionFactory } from "./session-factories";
import type { EarlierFix } from "./range-review-types";
import { goneNote } from "./verify-idle";
import { startErrorWords } from "./start-error";
export type { EarlierFix } from "./range-review-types";

/**
 * The release Verify of a delivered range (AFK-1749, T8 of AFK-1676's plan,
 * decision 16). A Verify reads every Do's change before it lands (AFK-1746),
 * so a chain step no longer needs a role's verdict on each commit: it needs
 * each commit verified at its Do (`verified`, read through the landing
 * record) and one review of the range as a whole (`range`), for how its
 * changes interact, the class no per-change review sees.
 *
 * - **Asked for by the evaluating call.** `judgeChain` reads; the delivery's
 *   evaluation queues a review where none covers the range, and starts it at
 *   once, outside the cell's ceiling: it reads diffs and runs no suite. Its
 *   clock starts any that didn't start.
 * - **Asked again when one ends uncovered** (AFK-4518). A review's end
 *   re-reads each evaluated delivery's line, and where nothing covers its
 *   range, as after a lapse, asks for one, once per delivery: a second
 *   review of its ranges lapsing since it was evaluated stops the asking and
 *   tells its asker and the ops manager, since a review that dies on its own
 *   range would die again. A lapse whose session a person ended asks nothing.
 * - **One review covers a later one inside it.** A review covers a range with
 *   the same tips whose start lies inside its own, so stg then prd costs one.
 * - **One ask, one review** (AFK-2337). An ask's check reads git, so it can't
 *   sit in one statement: its insert is a claim instead, refused where a
 *   review it didn't read has appeared since, and a refused ask checks again
 *   and returns what got in first. So deliver's evaluate beside its confirm,
 *   two Dos on one target, or Review now beside the daily sweep start one.
 * - **No round loop.** No Do owns a range: a fail holds the delivery with its
 *   findings on the line, files a fix todo per finding, and tells the session
 *   that asked and the ops manager. A later version gets its own review, or a
 *   Production approver overrides the line.
 * - **No finding filed twice** (AFK-2246). Each chain re-reads the commits
 *   another chain's review read, so the brief lists the fix todos earlier
 *   failed reviews filed over commits this range shares (`earlierFixes`),
 *   and a finding one covers cites it instead: the cited ref takes the
 *   finding's place in `fixTodos`, so `rangeLine` still pairs them.
 * - **Told when fixed** (AFK-2246). Once every fix of a failed review has
 *   closed as done, the range review sweep tells the asker and the ops
 *   manager, as of the fail, once (`fixed_told_at`), saying whether afk
 *   prepares the next build past it (`afkPreparesPast`, AFK-10653).
 *   What the fixes hold meanwhile is `range-hold.ts`'s.
 */

const short = (sha: string) => sha.slice(0, 7);

/** The hook a review's session starts through: the session manager's, set at boot, since it imports this module's callers. */
type Starter = (r: RangeReview) => Promise<void>;
const hooks = globalThis as unknown as { __afkRangeReviewStarter?: Starter | null };

export function setRangeReviewStarter(s: Starter | null): void {
  hooks.__afkRangeReviewStarter = s;
}

/**
 * What re-reads the deliveries' range lines once a review ends: the
 * deliveries' own (`refreshRangeLines`), set at boot beside the starter,
 * since `delivery/deliver.ts` imports this module (AFK-5214).
 */
type Follower = (ended: EndedReview) => Promise<unknown>;
const followers = globalThis as unknown as { __afkRangeLinesFollower?: Follower };

export function setRangeLinesFollower(f: Follower): void {
  followers.__afkRangeLinesFollower = f;
}

/**
 * Start a queued review's session where a starter is set; one that fails stays
 * queued for the clock. The kill switch's refusal is a hold, not a failed
 * start (AFK-8354): it counts nothing, so the clock's next tick once the
 * switch is released starts it, with no backoff left behind.
 */
export async function startNow(r: RangeReview): Promise<void> {
  const start = hooks.__afkRangeReviewStarter;
  if (!start) return;
  try {
    await start(r);
  } catch (e) {
    if (isKillSwitchRefused(e)) {
      log.info("range-review", `the release Verify of ${r.target}'s range waits on the kill switch, so its clock starts it once the switch is released`);
      return;
    }
    const why = await startErrorWords(e instanceof Error ? e.message : String(e));
    log.error("range-review", `the release Verify of ${r.target}'s range didn't start, so its clock tries again after its backoff: ${why}`);
    // Counted for its backoff (AFK-4781), as a start that fails once under way is.
    await noteRangeReviewStartFailure(r.id, why).catch((err: unknown) => log.error("range-review", `the failed start of ${r.target}'s release Verify couldn't be counted`, err));
  }
}

/** The evaluating call asks for a review of what its `range` gate read, unless one covering it was asked for since. */
export async function askRangeReview(product: Product, target: string, ask: { chain: string; ranges: ReviewedRange[] }, gits: Map<string, string>, askedBy: string | null): Promise<RangeReview> {
  return (await claimRangeReview(product, target, ask, gits, askedBy)).review;
}

/** What an ask came to: a review of its own, one covering its range, or, with `oneUnderWay`, the target's under way. */
export type RangeClaim = { asked: true; review: RangeReview } | { asked: false; review: RangeReview; by: "covering" | "under_way" };

/** How many times an ask checks again after another ask's review got in first and didn't cover its range. */
const CLAIM_TRIES = 3;

/**
 * Ask for a review of `ask.ranges` unless one covers them, or, with
 * `oneUnderWay` (Install now's rule), unless one of `target` is queued or
 * running, as a claim (AFK-2337): the check reads, the insert refuses where
 * a review the check didn't read has appeared since, and a refusal checks
 * again. A new review starts at once, outside the claim.
 */
export async function claimRangeReview(
  product: Product,
  target: string,
  ask: { chain: string; ranges: ReviewedRange[] },
  gits: Map<string, string>,
  askedBy: string | null,
  opts: { oneUnderWay?: boolean } = {},
): Promise<RangeClaim> {
  const oneUnderWay = opts.oneUnderWay ?? false;
  for (let tries = 1; ; tries++) {
    const cover = await coverOf(product.id, ask.chain, ask.ranges, gits);
    if (cover.review) return { asked: false, review: cover.review, by: "covering" };
    const read = [...cover.read];
    if (oneUnderWay) {
      const asked = await rangeReviewsFor(product.id, target);
      const live = asked.find((x) => x.state === "queued" || x.state === "running");
      if (live) return { asked: false, review: live, by: "under_way" };
      read.push(...asked.map((x) => x.id));
    }
    const review = await createRangeReviewUnlessAsked({ productId: product.id, chain: ask.chain, target, ranges: ask.ranges, askedBy }, { read, oneUnderWay });
    if (review) {
      await startNow(review);
      return { asked: true, review };
    }
    if (tries >= CLAIM_TRIES) throw new Error(`another ask's release Verify of ${target}'s range got in first ${CLAIM_TRIES} times without covering this one, so none was asked: ask again`);
  }
}

/** What a release Verify records. */
export interface RangeVerdict {
  verdict: "pass" | "send_back";
  findings: VerifyFinding[];
  note?: string;
}

/**
 * A release Verify records its verdict, once. A fail files a fix todo per
 * finding, filed by the review's own session, and tells the session that
 * asked and the ops manager, so a held delivery never sits silent. Filed by
 * a Verify, a fix todo has no filer to wake (`answersAsFiler`, AFK-1892):
 * its Do's questions go to the product manager, then the user.
 */
export async function recordRangeReview(sessionId: string, verdict: RangeVerdict): Promise<{ review: RangeReview; outcome: "passed" | "failed" } | string> {
  const r = await rangeReviewOfSession(sessionId);
  if (!r) return "this session is not a release Verify";
  if (r.state !== "running") return `this release Verify already ended (${r.state}): it records nothing more`;
  const refused = verdictRefusal(verdict, { sendBack: "fail the range", aSendBack: "a fail" });
  if (refused) return refused;
  const citing = verdict.findings.filter((f) => f.cites);
  if (citing.length) {
    const listed = new Set((await earlierFixes(r)).map((e) => e.ref));
    const stray = citing.find((f) => !listed.has(f.cites!));
    if (stray) return `${stray.id} cites ${stray.cites}, which your brief doesn't list as an earlier fix over this range's commits: cite one it lists, or leave \`cites\` out and the finding files a todo of its own`;
  }
  const outcome = verdict.verdict === "pass" ? "passed" : "failed";
  if (!(await endRangeReview(r.id, outcome, verdict.findings, verdict.note ?? null))) return "this release Verify already ended: it records nothing more";
  let ended: RangeReview = { ...r, state: outcome, findings: verdict.findings, note: verdict.note ?? null };
  if (outcome === "failed") {
    const product = await getProduct(r.productId);
    if (product) {
      const refs: string[] = [];
      for (const f of verdict.findings) {
        // A finding an earlier review already filed cites its todo, in its own place (AFK-2246).
        if (f.cites) {
          refs.push(f.cites);
          continue;
        }
        const todo = await createTodo(product.id, fixTitle(f), { creator: "agent", sessionId }, fixBody(r, f));
        refs.push(todo.ref);
      }
      await setRangeReviewFixes(r.id, refs);
      ended = { ...ended, fixTodos: refs };
      await tellOfFail(product, ended).catch((e) => log.error("range-review", `telling of ${r.target}'s failed release Verify`, e));
      // Every finding cited a fix already closed as done: told so at once (AFK-2237's answer).
      await tellFixedReviews(product.id).catch((e) => log.error("range-review", `telling that ${r.target}'s release Verify's fixes have closed`, e));
    }
  }
  // Once its fix todos are on it, so a fail's line names them.
  await followRangeLines({ review: ended, lapsed: false, byPerson: false });
  return { review: ended, outcome };
}

function rangeWords(r: Pick<RangeReview, "ranges">): string {
  return r.ranges.map((x) => `${x.repo} ${short(x.from)}..${short(x.to)} (${x.commits} commit${x.commits === 1 ? "" : "s"})`).join(" and ");
}

/** The fix todo's title: the finding's own headline, or else its first sentence cut at a word (AFK-2059). */
export function fixTitle(f: Pick<VerifyFinding, "title" | "why">): string {
  if (f.title?.trim()) return f.title.trim();
  const line = f.why.split(/(?<=[.!?])\s/)[0].trim();
  if (line.length <= FIX_TITLE_MAX) return line;
  const cut = line.slice(0, FIX_TITLE_MAX).replace(/\s+\S*$/, "").replace(/[\s,;:—–-]+$/, "");
  return `${cut || line.slice(0, FIX_TITLE_MAX - 1)}…`;
}

/** How long a fallback title runs before it is cut: the fallback is the rare path, and a cut title is never a headline. */
const FIX_TITLE_MAX = 80;

function fixBody(r: RangeReview, f: VerifyFinding): string {
  return [
    `Filed by the release Verify of the range to ${r.target} (${rangeWords(r)}), which failed it (AFK-1749). The delivery to ${r.target} is held on this until a version carrying the fix gets a release Verify of its own, or a Production approver overrides the line.`,
    "",
    `**${f.id}** · ${f.severity} · ${f.kind}`,
    `- **Rule:** ${f.rule}`,
    `- **Where:** ${f.where}`,
    `- **Why it matters:** ${f.why}`,
    `- **The fix:** ${f.fix}`,
  ].join("\n");
}

/**
 * How many reviews of an evaluated delivery's ranges may lapse after its
 * evaluation before a review's end asks it no more (AFK-4518): the one it
 * asked, and the one asked again after it.
 */
export const LAPSES_BEFORE_TELLING = 2;

/** How a review ended, as `refreshRangeLines` reads it: a lapse a person's End caused asks for nothing. */
export interface EndedReview {
  review: RangeReview;
  lapsed: boolean;
  byPerson: boolean;
}

/**
 * A review's end asking for a review of a still evaluated delivery's
 * `range`, which nothing covers (AFK-4518), as its evaluation asked: null
 * where it asks nothing, since a person ended the lapse or
 * `LAPSES_BEFORE_TELLING` reviews of these ranges have lapsed since the
 * delivery was evaluated. Reaching that count with this lapse tells the
 * delivery's asker and the ops manager, once.
 */
export async function askAfterEnd(product: Product, d: Delivery, ask: { chain: string; ranges: ReviewedRange[]; counted: string }, gits: Map<string, string>, ended: EndedReview): Promise<RangeReview | null> {
  if (ended.lapsed && ended.byPerson) return null;
  const same = (r: RangeReview) => r.ranges.length === ask.ranges.length && ask.ranges.every((x) => r.ranges.some((y) => y.repo === x.repo && y.to === x.to));
  const lapsed = (await rangeReviewsTo(product.id, ask.ranges[0].repo, ask.ranges[0].to, ask.chain)).filter((r) => r.state === "lapsed" && same(r) && (r.endedAt ?? "") > d.createdAt);
  if (lapsed.length >= LAPSES_BEFORE_TELLING) {
    if (ended.lapsed && lapsed.length === LAPSES_BEFORE_TELLING && lapsed.some((r) => r.id === ended.review.id)) {
      await tellLapsedAgain(product, d, ask.counted).catch((e) => log.error("range-review", `telling that ${d.target}'s release Verify lapsed again`, e));
    }
    return null;
  }
  return await askRangeReview(product, d.target, ask, gits, d.sessionId);
}

/** Tell the session whose evaluation asked, and the ops manager, that its range's reviews lapsed twice and none is asked again. */
async function tellLapsedAgain(product: Product, d: Delivery, counted: string): Promise<void> {
  const said = rangeReviewLapsedAgainMessage(d.target, counted, LAPSES_BEFORE_TELLING);
  const event = { type: "range_review_lapsed_again" as const, payload: { delivery: d.id, target: d.target } };
  await tellAskerAndOps(product, { askedBy: d.sessionId }, { said, event, key: `range_review_lapsed_again:${d.id}`, wakeLabel: `Release Verify lapsed again: ${d.target}` });
}

/** Tell the session whose delivery asked, and the ops manager, that a release Verify failed its range. */
async function tellOfFail(product: Product, r: RangeReview): Promise<void> {
  const said = rangeReviewFailedMessage(r, rangeWords(r));
  const event = { type: "range_review_failed" as const, payload: { review: r.id, target: r.target, fixes: r.fixTodos } };
  await tellAskerAndOps(product, r, { said, event, key: `range_review_failed:${r.id}`, wakeLabel: `Release Verify failed: ${r.target}` });
}

/**
 * Tell the session whose delivery asked, where it can still hear it (its
 * todo open), and the ops manager, whose words are kept until told or woken
 * (AFK-2070), a refused wake included.
 */
async function tellAskerAndOps(product: Product, r: Pick<RangeReview, "askedBy">, tell: { said: PlatformText; event: { type: RoleWordsEvent; payload: unknown }; key: string; wakeLabel: string }): Promise<void> {
  if (r.askedBy) {
    const asker = await getSession(r.askedBy);
    if (asker) await sessionTells.tellAsker({ todoId: asker.altitude === "todo" ? asker.attachId : null, sessionId: asker.id }, () => tell.said, tell.event).catch(() => "gone");
  }
  if (!product.rolesOn.includes("ops_manager")) return;
  await sessionFactory("tellRole")({ productId: product.id, job: "ops_manager" }, tell.key, { message: tell.said, event: tell.event }, { wakeLabel: tell.wakeLabel });
}

/**
 * The fix todos other failed reviews filed over commits this review's
 * ranges share, open or closed, newest first and each ref once (AFK-2246).
 * Two ranges of one repo share a commit unless one ends at or before where
 * the other starts. Any other review counts, whatever its chain: each chain
 * re-reads the commits another read, and a later version on the same chain
 * re-reads its own.
 */
export async function earlierFixes(r: Pick<RangeReview, "id" | "productId" | "ranges">): Promise<EarlierFix[]> {
  const product = await getProduct(r.productId);
  if (!product) return [];
  const gits = new Map<string, string | null>();
  const gitOf = async (repo: string) => {
    if (!gits.has(repo)) gits.set(repo, await bareOf(product, repo).catch(() => null));
    return gits.get(repo)!;
  };
  const shares = async (other: RangeReview) => {
    for (const mine of r.ranges) {
      const theirs = other.ranges.find((x) => x.repo === mine.repo);
      const git = theirs ? await gitOf(mine.repo) : null;
      if (!theirs || !git) continue;
      if (!(await isAncestor(git, theirs.to, mine.from)) && !(await isAncestor(git, mine.to, theirs.from))) return true;
    }
    return false;
  };
  const out: EarlierFix[] = [];
  const seen = new Set<string>();
  // Only a review made after a range's start landed can share its commits, so the read starts there (AFK-8983).
  // An hour before the earliest start is the bound, past a committer's clock running ahead of the store's.
  const startOf = async (x: RangeReview["ranges"][number]) => {
    const git = x.from ? await gitOf(x.repo) : null;
    const [c] = git && x.from ? await commitsBetween(git, null, x.from, 1).catch(() => []) : [];
    return c ? Date.parse(c.at) - 3_600_000 : null;
  };
  const starts = await Promise.all(r.ranges.map(startOf));
  const since = starts.length && starts.every((s) => s !== null) ? new Date(Math.min(...(starts as number[]))).toISOString() : null;
  for (const other of await failedReviewsWithFixes(r.productId, { repos: r.ranges.map((x) => x.repo), since })) {
    if (other.id === r.id || !(await shares(other))) continue;
    for (const [i, ref] of other.fixTodos.entries()) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      const todo = await getTodo(ref);
      if (!todo || todo.productId !== r.productId) continue;
      out.push({ ref, title: todo.title, state: todo.state, outcome: todo.outcome, target: other.target, chain: other.chain, range: rangeWords(other), finding: other.findings[i] ?? null });
    }
  }
  return out;
}

/**
 * Each failed review whose every fix has now closed as done, with no later
 * pass of its target: its asker and the ops manager are told, once, stamped
 * before the telling so a second sweep never repeats it; the ops manager's
 * words are kept until told (AFK-2246). Every product's unless one is named.
 */
export async function tellFixedReviews(productId: string | null = null): Promise<string[]> {
  const told: string[] = [];
  for (const r of await rangeReviewsFixed(productId)) {
    if (!(await markRangeReviewFixedTold(r.id))) continue;
    told.push(r.id);
    const product = await getProduct(r.productId);
    if (!product) continue;
    // Whether afk prepares past it, read once at the tell (AFK-10653); a read that fails says the role's.
    const afkPrepares = await import("./proposed-deliveries-prepare").then((m) => m.afkPreparesPast(product, r)).catch(() => false);
    const said = rangeReviewFixedMessage(r, rangeWords(r), afkPrepares);
    const event = { type: "range_review_fixed" as const, payload: { review: r.id, target: r.target, fixes: r.fixTodos } };
    await tellAskerAndOps(product, r, { said, event, key: `range_review_fixed:${r.id}`, wakeLabel: `Release Verify's fixes closed: ${r.target}` }).catch((e) =>
      log.error("range-review", `telling that ${r.target}'s release Verify's fixes have closed`, e),
    );
  }
  return told;
}

/**
 * A review whose session ended without a verdict: it counts for nothing, and
 * each delivery still evaluated over its range asks for another, unless a
 * person ended the session (AFK-4518).
 */
export async function lapseRangeReview(r: RangeReview): Promise<boolean> {
  // One cut before its first turn says so (AFK-5298); it still lapses, so its delivery asks again as before.
  const missed = r.sessionId ? await firstTurnMissed(r.sessionId).catch(() => null) : null;
  // And one afk ended idle says that (AFK-11200).
  const note = missed ? unstartedNote(await missedWords(missed)) : await goneNote(r.sessionId);
  if (!(await endRangeReview(r.id, "lapsed", [], note))) return false;
  const byPerson = r.sessionId ? (await lastSessionEnd(r.sessionId).catch(() => null))?.by === "you" : false;
  await followRangeLines({ review: { ...r, state: "lapsed", endedAt: new Date().toISOString() }, lapsed: true, byPerson });
  return true;
}

/**
 * A review ended: each delivery still evaluated re-reads its `range` line
 * (AFK-2496), so one evaluated while this review was reading shows its
 * verdict without a second evaluation, and one whose range nothing covers
 * asks again (AFK-4518). Never fails the ending.
 */
async function followRangeLines(ended: EndedReview): Promise<void> {
  const r = ended.review;
  const follow = followers.__afkRangeLinesFollower;
  if (!follow) return;
  await follow(ended).catch((e) => log.error("range-review", `re-reading the range lines after ${r.target}'s release Verify ended`, e));
}
