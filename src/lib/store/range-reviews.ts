import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { RangeReview, ReviewedRange, VerifyFinding } from "../domain/chrome-status";
import { COVER_WINDOW, toReview, type Row } from "./range-cover";
import { liveConditionSql } from "../live-condition";

/**
 * Release Verifies of delivered ranges (AFK-1749): each one a chain step's
 * `range` gate asked for, queued until its session starts, then passed,
 * failed, or lapsed where its session ended without recording a verdict.
 */
/** One open fix of a held target (AFK-2246), in its finding's order. */
export interface RangeHoldRow {
  product_id: string;
  target: string;
  review_id: string;
  todo_id: string;
  ref: string;
  title: string;
  i: number;
}

/** A fix's hold, and one open todo waiting on its target, or null where none does. */
export interface FixHoldRow {
  fix_id: string;
  product_id: string;
  target: string;
  review_id: string;
  waiting_id: string | null;
}

/**
 * The hold as one CTE (AFK-2246), `held_fix`: each target's newest failed
 * review with no later pass, and its fix refs still open, in order. Its one
 * parameter, given twice (`products`), is a JSON array of product ids, or
 * null for every product's. Without its `WITH`, so a statement that needs
 * `WITH RECURSIVE` can lead with it (the loop walk, `loops.ts`).
 */
export const HELD_CTES = `held AS (
    SELECT DISTINCT ON (r.product_id, r.target) r.id, r.product_id, r.target, r.fix_todos, r.created_at
      FROM range_reviews r
     WHERE r.state = 'failed'
       AND (?::json IS NULL OR r.product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value))
     ORDER BY r.product_id, r.target, r.created_at DESC
  ), held_fix AS (
    SELECT h.product_id, h.target, h.id AS review_id, t.id AS todo_id, t.ref, t.title, x.i::int AS i
      FROM held h
      CROSS JOIN LATERAL jsonb_array_elements_text(h.fix_todos) WITH ORDINALITY AS x(ref, i)
      JOIN todos t ON t.product_id = h.product_id AND t.ref = x.ref AND t.state = 'open'
     WHERE NOT EXISTS (
       SELECT 1 FROM range_reviews p
        WHERE p.product_id = h.product_id AND p.target = h.target AND p.state = 'passed' AND p.created_at > h.created_at
     )
  )`;

const HELD = `WITH ${HELD_CTES}`;
/** The live condition of the todo a hold's pane reads, aliased `w` (AFK-2611). */
const LIVE = liveConditionSql("w");

const products = (ids: string[] | null): [string | null, string | null] => {
  const v = ids === null ? null : JSON.stringify([...new Set(ids)]);
  return [v, v];
};

/** How many of a target's reviews `rangeReviewsFor` reads by default, newest first: Install now's under-way window. */
export const TARGET_WINDOW = 20;

const INSERT = `INSERT INTO range_reviews (id, product_id, chain, target, ranges, state, asked_by) VALUES (?, ?, ?, ?, ?::jsonb, 'queued', ?)`;

type NewRangeReview = { productId: string; chain: string; target: string; ranges: ReviewedRange[]; askedBy: string | null };

export function makeRangeReviews(db: PgDb) {
  const one = async (id: string) => {
    const r = (await db.prepare("SELECT * FROM range_reviews WHERE id = ?").get(id)) as Row | undefined;
    return r ? toReview(r) : null;
  };
  return {
    async createRangeReview(input: NewRangeReview): Promise<RangeReview> {
      const id = randomUUID();
      await db.prepare(INSERT).run(id, input.productId, input.chain, input.target, JSON.stringify(input.ranges), input.askedBy);
      return (await one(id))!;
    },

    /**
     * Ask for a review unless another ask got in since the caller's check
     * (AFK-2337): queued only where, among its chain's newest reviews to its
     * first tip (`rangeReviewsTo`'s window, AFK-2348), none that isn't lapsed
     * is one the check didn't read, and, with `oneUnderWay`, none of the target's newest
     * (`rangeReviewsFor`'s) it didn't read is queued or running. Re-read with
     * plain statements in a store transaction, which runs one at a time
     * across the board, so two asks never both insert, and a refusal always
     * means a row arrived since the check. Null where refused: the caller
     * checks again. Nothing slow runs inside it, since every transaction
     * waits behind it.
     */
    async createRangeReviewUnlessAsked(input: NewRangeReview, check: { read: string[]; oneUnderWay: boolean }): Promise<RangeReview | null> {
      const id = randomUUID();
      const read = new Set(check.read);
      const unread = (rows: { id: string; state: string }[], counts: (state: string) => boolean) => rows.some((r) => !read.has(r.id) && counts(r.state));
      const head = input.ranges[0];
      const asked = await db.transaction(async () => {
        if (head) {
          const tip = (await db
            .prepare("SELECT id, state FROM range_reviews WHERE product_id = ? AND chain = ? AND ranges->0->>'repo' = ? AND ranges->0->>'to' = ? ORDER BY created_at DESC LIMIT ?")
            .all(input.productId, input.chain, head.repo, head.to, COVER_WINDOW)) as { id: string; state: string }[];
          if (unread(tip, (s) => s !== "lapsed")) return false;
        }
        if (check.oneUnderWay) {
          const target = (await db
            .prepare("SELECT id, state FROM range_reviews WHERE product_id = ? AND target = ? ORDER BY created_at DESC LIMIT ?")
            .all(input.productId, input.target, TARGET_WINDOW)) as { id: string; state: string }[];
          if (unread(target, (s) => s === "queued" || s === "running")) return false;
        }
        await db.prepare(INSERT).run(id, input.productId, input.chain, input.target, JSON.stringify(input.ranges), input.askedBy);
        return true;
      })();
      return asked ? (await one(id))! : null;
    },

    getRangeReview: one,

    /** The range review a session is running, by its session. */
    async rangeReviewOfSession(sessionId: string): Promise<RangeReview | null> {
      const r = (await db.prepare("SELECT * FROM range_reviews WHERE session_id = ?").get(sessionId)) as Row | undefined;
      return r ? toReview(r) : null;
    },

    /** A product's range reviews one target asked for, newest first: Install now's daily review reads its own (AFK-1751). */
    async rangeReviewsFor(productId: string, target: string, limit = TARGET_WINDOW): Promise<RangeReview[]> {
      return ((await db.prepare("SELECT * FROM range_reviews WHERE product_id = ? AND target = ? ORDER BY created_at DESC LIMIT ?").all(productId, target, limit)) as Row[]).map(toReview);
    },

    /**
     * The review a delivery of `to` on `target` names in the change record
     * (AFK-8983): of its reviews whose first range is `repo` up to `to`, bar
     * a lapsed one, the newest that passed, else the newest. Asked for alone,
     * however many reviews the target has had since.
     */
    async reviewEnding(productId: string, target: string, repo: string, to: string): Promise<RangeReview | null> {
      const r = (await db
        .prepare(
          `SELECT * FROM range_reviews WHERE product_id = ? AND target = ? AND ranges->0->>'repo' = ? AND ranges->0->>'to' = ? AND state <> 'lapsed'
            ORDER BY (state = 'passed') DESC, created_at DESC LIMIT 1`,
        )
        .get(productId, target, repo, to)) as Row | undefined;
      return r ? toReview(r) : null;
    },

    /** Range reviews in a state, oldest first, every product's: what the clock starts or lapses. */
    async rangeReviewsIn(state: "queued" | "running"): Promise<RangeReview[]> {
      return ((await db.prepare("SELECT * FROM range_reviews WHERE state = ? ORDER BY created_at").all(state)) as Row[]).map(toReview);
    },

    /** Its session has started: queued → running. False where it wasn't queued. */
    async startRangeReviewRow(id: string, sessionId: string): Promise<boolean> {
      const r = await db
        .prepare("UPDATE range_reviews SET state = 'running', session_id = ?, started_at = statement_timestamp() WHERE id = ? AND state = 'queued'")
        .run(sessionId, id);
      return r.changes > 0;
    },

    /**
     * Put one whose session never came up back in the queue, counting the
     * failure (AFK-4781) as a change round's is. False where it wasn't running.
     */
    async requeueRangeReview(id: string, why: string): Promise<boolean> {
      const r = await db
        .prepare(
          `UPDATE range_reviews SET state = 'queued', session_id = NULL, started_at = NULL,
                  start_failed_at = statement_timestamp(), start_failed_why = ?, start_failures = start_failures + 1
            WHERE id = ? AND state = 'running'`,
        )
        .run(why, id);
      return r.changes > 0;
    },

    /** A queued review's start that failed before it claimed the review (AFK-4781): counted as one that never came up is. */
    async noteRangeReviewStartFailure(id: string, why: string): Promise<void> {
      await db
        .prepare(
          `UPDATE range_reviews SET start_failed_at = statement_timestamp(), start_failed_why = ?, start_failures = start_failures + 1
            WHERE id = ? AND state = 'queued'`,
        )
        .run(why, id);
    },

    /** Its verdict, once: false where it had already ended. */
    async endRangeReview(id: string, outcome: "passed" | "failed" | "lapsed", findings: VerifyFinding[], note: string | null): Promise<boolean> {
      const r = await db
        .prepare(
          `UPDATE range_reviews SET state = ?, findings = ?::jsonb, note = ?, ended_at = statement_timestamp()
           WHERE id = ? AND state IN ('queued','running')`,
        )
        .run(outcome, JSON.stringify(findings), note, id);
      return r.changes > 0;
    },

    /**
     * What holds each target (AFK-2246): the open fix todos of its newest
     * failed review, where no later review of it passed. Queued, running and
     * lapsed reviews are set aside, so a new evaluation's queued review never
     * ends the hold, and nothing is stored: a pass ends it by itself. Every
     * product's where `productIds` is null, in one statement.
     */
    async rangeHolds(productIds: string[] | null): Promise<RangeHoldRow[]> {
      if (productIds && productIds.length === 0) return [];
      return (await db.prepare(`${HELD} SELECT * FROM held_fix ORDER BY product_id, target, i`).all(...products(productIds))) as RangeHoldRow[];
    },

    /**
     * The holds these fix todos make (AFK-2246), each with the open todos
     * whose live condition (`liveConditionSql`, AFK-2611) is a delivery wait
     * on the held target, a parked Do's or the Backlog's: a fix todo's pane,
     * in one statement. A todo holding nothing is absent.
     */
    async holdsOfFixes(todoIds: string[]): Promise<FixHoldRow[]> {
      if (todoIds.length === 0) return [];
      const ids = JSON.stringify([...new Set(todoIds)]);
      return (await db
        .prepare(
          `${HELD}
           SELECT f.todo_id AS fix_id, f.product_id, f.target, f.review_id, w.id AS waiting_id
             FROM held_fix f
             LEFT JOIN todos w ON w.product_id = f.product_id AND w.state = 'open' AND w.id <> f.todo_id
                  AND ${LIVE.wait} ->> 'kind' = 'delivery' AND ${LIVE.wait} ->> 'target' = f.target
            WHERE f.todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            ORDER BY f.target, w.created_at`,
        )
        .all(...products(null), ids)) as FixHoldRow[];
    },

    /**
     * A product's failed reviews that filed or cited fixes, newest first: what
     * a release Verify's brief reads for earlier findings (AFK-2246). Only
     * those with a range of one of `repos`, made at or after `since` where it
     * is given (AFK-8983): a review made before a range's start was landed
     * read only commits that range doesn't hold.
     */
    async failedReviewsWithFixes(productId: string, opts: { repos: string[]; since: string | null }): Promise<RangeReview[]> {
      return ((await db
        .prepare(
          `SELECT * FROM range_reviews WHERE product_id = ? AND state = 'failed' AND jsonb_array_length(fix_todos) > 0
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(ranges) x WHERE x->>'repo' = ANY(ARRAY(SELECT json_array_elements_text(?::json))))
              AND (?::timestamptz IS NULL OR created_at >= ?::timestamptz)
            ORDER BY created_at DESC`,
        )
        .all(productId, JSON.stringify(opts.repos), opts.since, opts.since)) as Row[]).map(toReview);
    },

    /**
     * Failed reviews not yet told fixed whose every fix has closed as done,
     * each its target's newest that passed or failed (AFK-2246): what the range
     * review sweep tells their asker and the ops manager of. One product's
     * where `productId` names one.
     */
    async rangeReviewsFixed(productId: string | null = null): Promise<RangeReview[]> {
      return ((await db
        .prepare(
          `SELECT r.* FROM range_reviews r
            WHERE r.state = 'failed' AND r.fixed_told_at IS NULL AND jsonb_array_length(r.fix_todos) > 0
              AND (?::text IS NULL OR r.product_id = ?::text)
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(r.fix_todos) AS x(ref)
                 WHERE NOT EXISTS (SELECT 1 FROM todos t WHERE t.product_id = r.product_id AND t.ref = x.ref AND t.state = 'closed' AND t.outcome = 'done')
              )
              AND NOT EXISTS (
                SELECT 1 FROM range_reviews p
                 WHERE p.product_id = r.product_id AND p.target = r.target AND p.state IN ('passed','failed') AND p.created_at > r.created_at
              )
            ORDER BY r.created_at`,
        )
        .all(productId, productId)) as Row[]).map(toReview);
    },

    /** Stamp a failed review told fixed, once: false where it already was. */
    async markRangeReviewFixedTold(id: string): Promise<boolean> {
      const r = await db.prepare("UPDATE range_reviews SET fixed_told_at = statement_timestamp() WHERE id = ? AND fixed_told_at IS NULL").run(id);
      return r.changes > 0;
    },

    /** The fix todos a fail filed, by ref. */
    async setRangeReviewFixes(id: string, refs: string[]): Promise<void> {
      await db.prepare("UPDATE range_reviews SET fix_todos = ?::jsonb WHERE id = ?").run(JSON.stringify(refs), id);
    },
  };
}
