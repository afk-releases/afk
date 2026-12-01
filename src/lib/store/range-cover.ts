import type { PgDb } from "./connection";
import type { RangeReview, RangeReviewState, ReviewedRange, VerifyFinding } from "../domain/chrome-status";

/*
 * The range gate's reads of the store (AFK-2006): a release Verify's record as
 * the gate judges it, and the reviews that could cover a range. Guardrail
 * code, listed in `.afk/guardrails.yaml`, so a change to what a review is
 * read as waits for an approver; its writes are `range-reviews.ts`'s.
 */

export interface Row {
  id: string;
  product_id: string;
  chain: string;
  target: string;
  ranges: string | unknown[];
  state: RangeReviewState;
  session_id: string | null;
  asked_by: string | null;
  findings: string | unknown[];
  fix_todos: string | unknown[];
  note: string | null;
  created_at: string | Date;
  started_at: string | Date | null;
  ended_at: string | Date | null;
  start_failed_at: string | Date | null;
  start_failed_why: string | null;
  start_failures: number;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);
const list = <T>(v: string | unknown[]): T[] => (typeof v === "string" ? (JSON.parse(v) as T[]) : (v as T[]));

export const toReview = (r: Row): RangeReview => ({
  id: r.id,
  productId: r.product_id,
  chain: r.chain,
  target: r.target,
  ranges: list<ReviewedRange>(r.ranges),
  state: r.state,
  sessionId: r.session_id,
  askedBy: r.asked_by,
  findings: list<VerifyFinding>(r.findings),
  fixTodos: list<string>(r.fix_todos),
  note: r.note,
  createdAt: iso(r.created_at)!,
  startedAt: iso(r.started_at),
  endedAt: iso(r.ended_at),
  startFailedAt: iso(r.start_failed_at),
  startFailedWhy: r.start_failed_why,
  startFailures: Number(r.start_failures ?? 0),
});

/** How many of a tip's reviews the gate reads, newest first: the window an ask's claim re-reads (AFK-2337). */
export const COVER_WINDOW = 50;

export function makeRangeCover(db: PgDb) {
  return {
    /**
     * A product's range reviews whose first range ends at `to`, newest first:
     * those that could cover a range to there. With a chain, only that
     * chain's, since a review covers only steps of its own chain (AFK-2348);
     * null reads every chain's, for a line that gates nothing.
     */
    async rangeReviewsTo(productId: string, repo: string, to: string, chain: string | null): Promise<RangeReview[]> {
      const rows =
        chain === null
          ? await db
              .prepare("SELECT * FROM range_reviews WHERE product_id = ? AND ranges->0->>'repo' = ? AND ranges->0->>'to' = ? ORDER BY created_at DESC LIMIT ?")
              .all(productId, repo, to, COVER_WINDOW)
          : await db
              .prepare("SELECT * FROM range_reviews WHERE product_id = ? AND chain = ? AND ranges->0->>'repo' = ? AND ranges->0->>'to' = ? ORDER BY created_at DESC LIMIT ?")
              .all(productId, chain, repo, to, COVER_WINDOW);
      return (rows as Row[]).map(toReview);
    },

    /**
     * `rangeReviewsTo` for every chain at once, to any of `tos` (AFK-10890):
     * each chain's newest `COVER_WINDOW` to each tip, newest first, in one
     * statement, for a read that judges many chains' moves.
     */
    async rangeReviewsToAny(productId: string, repo: string, tos: string[]): Promise<RangeReview[]> {
      if (tos.length === 0) return [];
      const rows = await db
        .prepare(
          `SELECT * FROM (SELECT r.*, ROW_NUMBER() OVER (PARTITION BY chain, ranges->0->>'to' ORDER BY created_at DESC) AS n FROM range_reviews r
              WHERE product_id = ? AND ranges->0->>'repo' = ? AND ranges->0->>'to' = ANY(ARRAY(SELECT json_array_elements_text(?::json)))) x
            WHERE n <= ? ORDER BY created_at DESC`,
        )
        .all(productId, repo, JSON.stringify(tos), COVER_WINDOW);
      return (rows as Row[]).map(toReview);
    },

    /**
     * A product's passed reviews whose first range is `repo` up to one of
     * `tos`, newest first, every chain's (AFK-8983): what a release's range
     * line reads for how far a passed review reached, in one statement
     * however many commits the range holds.
     */
    async passedReviewsEndingIn(productId: string, repo: string, tos: string[]): Promise<RangeReview[]> {
      if (tos.length === 0) return [];
      const rows = await db
        .prepare(
          `SELECT * FROM range_reviews WHERE product_id = ? AND state = 'passed' AND ranges->0->>'repo' = ?
              AND ranges->0->>'to' = ANY(ARRAY(SELECT json_array_elements_text(?::json))) ORDER BY created_at DESC`,
        )
        .all(productId, repo, JSON.stringify(tos));
      return (rows as Row[]).map(toReview);
    },
  };
}
