import { rangeReviewsTo } from "../store/bound/range-cover";
import type { RangeReview, ReviewedRange } from "../domain/chrome-status";
import type { ChainReads } from "./chain-reads";
import { isAncestor } from "./verdicts";
import { utcWords } from "../moment-words";

/**
 * The `range` gate (AFK-1749, AFK-2006): whether a release Verify's review
 * covers a delivered range, and the line the gate reads from it. Guardrail
 * code, listed in `.afk/guardrails.yaml` with the store read it makes
 * (`store/range-cover.ts`), so a change that let a review cover a range it
 * never read waits for an approver. Asking for a review, and recording one,
 * are `range-review.ts`'s.
 */

/**
 * The review that covers these ranges, lapsed ones aside: one asked for the
 * same chain (AFK-2348), since another chain's review read the range at its
 * own target, with the same repos and the same tips, each starting at or
 * after where it started, and each commit no Verify read at its Do among
 * those it was asked to read on their own (AFK-1751). A review asked before that read none on their own, so it
 * covers only a range that has none. A failed one covering it comes before
 * any other, since a pass is no answer to a finding over the same commits;
 * else the newest (AFK-2337).
 */
export async function coveringReview(productId: string, chain: string | null, ranges: ReviewedRange[], gits: Map<string, string>, reads: Pick<ChainReads, "rangeReviewsTo"> = { rangeReviewsTo }): Promise<RangeReview | null> {
  return (await coverOf(productId, chain, ranges, gits, reads)).review;
}

/**
 * `coveringReview`'s judgement, with the id of every review it read: an
 * ask's claim, which passes its own chain, refuses where one of that chain
 * it didn't read has appeared since (AFK-2337, `createRangeReviewUnlessAsked`).
 */
export async function coverOf(
  productId: string,
  chain: string | null,
  ranges: ReviewedRange[],
  gits: Map<string, string>,
  reads: Pick<ChainReads, "rangeReviewsTo"> = { rangeReviewsTo },
): Promise<{ review: RangeReview | null; read: string[] }> {
  if (ranges.length === 0) return { review: null, read: [] };
  // Null, any chain's: only for a line that gates nothing, the release pull request's.
  const candidates = await reads.rangeReviewsTo(productId, ranges[0].repo, ranges[0].to, chain);
  const read = candidates.map((r) => r.id);
  // Failed first, then newest, keeping the early return: no more git per look than before.
  for (const r of [...candidates.filter((x) => x.state === "failed"), ...candidates.filter((x) => x.state !== "failed")]) {
    if (r.state === "lapsed" || r.ranges.length !== ranges.length) continue;
    let covers = true;
    for (const want of ranges) {
      const had = r.ranges.find((x) => x.repo === want.repo);
      const git = gits.get(want.repo);
      const named = new Set((had?.unverified ?? []).map((c) => c.sha));
      if (!had || !git || had.to !== want.to || !(want.unverified ?? []).every((c) => named.has(c.sha)) || !(await isAncestor(git, had.from, want.from))) {
        covers = false;
        break;
      }
    }
    if (covers) return { review: r, read };
  }
  return { review: null, read };
}

/**
 * The `range` gate's line, from the review that covers its ranges or none.
 * A review's line names the target and chain it was asked for (AFK-2348),
 * unless `named` is false, where they are always the reader's own.
 */
export function rangeLine(review: RangeReview | null, counted: string, named = true): { label: string; met: boolean; detail?: string[]; untilReevaluated: boolean } {
  // No covering review, read without asking, is one never asked or one that lapsed: the next evaluation asks again (AFK-4489), and so does a lapse's own re-read of an evaluated delivery, within its bound (AFK-4518).
  if (!review) return { label: `range review: no release Verify has read ${counted} yet; evaluating the delivery asks for one`, met: false, untilReevaluated: true };
  const verify = named ? `a release Verify for ${review.target} (chain ${review.chain})` : "a release Verify";
  if (review.state === "queued" || review.state === "running") {
    return { label: `range review: ${verify} is reading ${counted}, ${review.state === "queued" ? "starting" : `since ${review.startedAt ? utcWords(review.startedAt) : "now"}`}`, met: false, untilReevaluated: false };
  }
  if (review.state === "passed") return { label: `range review: ${verify} passed ${counted}`, met: true, untilReevaluated: false, ...(review.note ? { detail: [review.note.slice(0, 500)] } : {}) };
  const n = review.findings.length;
  return {
    label: `range review: ${verify} failed ${counted} with ${n} finding${n === 1 ? "" : "s"}${review.fixTodos.length ? `, filed as ${review.fixTodos.join(", ")}` : ""}`,
    met: false,
    untilReevaluated: true,
    detail: review.findings.map((f, i) => `${f.id} (${f.severity}, ${f.kind})${review.fixTodos[i] ? ` ${review.fixTodos[i]}` : ""}: ${f.why.slice(0, 200)} — ${f.where.slice(0, 120)}`),
  };
}
