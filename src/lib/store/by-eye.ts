import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { ByEyeCheck, ByEyeOutcome, ByEyeSetUp } from "../domain/activity";
import type { Actor } from "../domain/jobs";

/**
 * By-eye checks (AFK-1953): what the UX manager puts to the Inbox from its
 * list of what is not yet verified by eye, one row per check. At most one
 * waits per product and item (a partial unique index), so the sweep's wake
 * never puts one twice. Rows are never deleted: a settled check is the
 * record of what its answer found, read back as *Before* on the next check
 * of the same item, and History's row says how it was settled.
 *
 * `by_eye_sweeps` keeps the daily sweep's last run on each product.
 */

interface CheckRow {
  id: string;
  product_id: string;
  item: string;
  title: string;
  question: string;
  bring: string[] | string;
  steps: string[] | string;
  picture: string | null;
  surface_ref: string | null;
  line: string | null;
  environment: string;
  set_up: ByEyeSetUp;
  set_up_asked_at: string | null;
  set_up_at: string | null;
  set_up_note: string | null;
  outcome: ByEyeOutcome | null;
  note: string | null;
  settled_at: string | null;
  settled_by_person_id: string | null;
  settled_by_person_name: string | null;
  session_id: string | null;
  created_at: string;
}

const list = (v: string[] | string): string[] => (typeof v === "string" ? (JSON.parse(v) as string[]) : v);

const checkOf = (r: CheckRow): ByEyeCheck => ({
  id: r.id,
  productId: r.product_id,
  item: r.item,
  title: r.title,
  question: r.question,
  bring: list(r.bring),
  steps: list(r.steps),
  picture: r.picture,
  surfaceRef: r.surface_ref,
  line: r.line,
  environment: r.environment,
  setUp: r.set_up,
  setUpAskedAt: r.set_up_asked_at,
  setUpAt: r.set_up_at,
  setUpNote: r.set_up_note,
  outcome: r.outcome,
  note: r.note,
  settledAt: r.settled_at,
  settledBy: r.settled_by_person_id ? { id: r.settled_by_person_id, name: r.settled_by_person_name ?? "" } : null,
  sessionId: r.session_id,
  createdAt: r.created_at,
});

const NOW = "statement_timestamp()";
/**
 * How many earlier answers on an item its pane lists under Before, newest
 * first (AFK-8983): a reading for the person, which judges nothing, and the
 * newest of them is always among them.
 */
export const BY_EYE_BEFORE_SHOWN = 10;

/**
 * An item's name as it is kept and matched: trimmed, its spaces single, and
 * a closing stop dropped, so "The line reads." and "the line reads" are the
 * one item (the store matches it ignoring case).
 */
export function byEyeItemName(item: string): string {
  return item.trim().replace(/\s+/g, " ").replace(/[.;:!]+$/, "").trim();
}

export interface NewByEyeCheck {
  productId: string;
  item: string;
  title: string;
  question: string;
  bring: string[];
  steps: string[];
  picture: string | null;
  surfaceRef: string | null;
  line: string | null;
  environment: string;
  /** Who sets it up: the UX manager, unless named (AFK-11897). */
  setUp?: ByEyeSetUp;
  sessionId: string | null;
}

export function makeByEye(db: PgDb) {
  const one = db.prepare("SELECT * FROM by_eye_checks WHERE id = ?");
  // The press's words as the role's session recorded them (`tellRole`'s event), and that session's next turn end after them:
  // the first status it records at rest or past one (idle, ended or error), a small row on idx_events_session_type, where
  // the turn's `result` would mean reading every message of the turn on the way.
  const pressHeard = db.prepare(
    "SELECT session_id, seq FROM session_events WHERE type = 'by_eye_set_up' AND created_at >= ? AND payload->>'check' = ? ORDER BY created_at, seq LIMIT 1",
  );
  const turnEnd = db.prepare(
    "SELECT created_at FROM session_events WHERE session_id = ? AND type = 'status' AND seq > ? AND payload->>'status' IN ('idle', 'ended', 'error') ORDER BY seq LIMIT 1",
  );
  const waitingOf = db.prepare("SELECT * FROM by_eye_checks WHERE product_id = ? AND lower(item) = lower(?) AND outcome IS NULL");
  return {
    /**
     * Put a check to the Inbox. Null where one for the same item already
     * waits, whoever put it: the caller says so rather than putting it twice.
     */
    async putByEyeCheck(input: NewByEyeCheck): Promise<ByEyeCheck | null> {
      const id = randomUUID();
      const res = await db
        .prepare(
          `INSERT INTO by_eye_checks (id, product_id, item, title, question, bring, steps, picture, surface_ref, line, environment, set_up, session_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?, ?, ?, ?, ${NOW})
           ON CONFLICT (product_id, lower(item)) WHERE outcome IS NULL DO NOTHING`,
        )
        .run(
          id,
          input.productId,
          byEyeItemName(input.item),
          input.title,
          input.question,
          JSON.stringify(input.bring),
          JSON.stringify(input.steps),
          input.picture,
          input.surfaceRef,
          input.line,
          input.environment,
          input.setUp ?? "ux_manager",
          input.sessionId,
        );
      if (res.changes === 0) return null;
      return checkOf((await one.get(id)) as CheckRow);
    },

    async getByEyeCheck(id: string): Promise<ByEyeCheck | null> {
      const r = (await one.get(id)) as CheckRow | undefined;
      return r ? checkOf(r) : null;
    },

    /** The check waiting on an item, if one is. */
    async waitingByEyeCheck(productId: string, item: string): Promise<ByEyeCheck | null> {
      const r = (await waitingOf.get(productId, byEyeItemName(item))) as CheckRow | undefined;
      return r ? checkOf(r) : null;
    },

    /** Every check still waiting, on every product, oldest first: the Inbox's one read for them. */
    async waitingByEyeChecks(): Promise<ByEyeCheck[]> {
      const rows = (await db.prepare("SELECT * FROM by_eye_checks WHERE outcome IS NULL ORDER BY created_at, id").all()) as CheckRow[];
      return rows.map(checkOf);
    },

    /** A product's checks, waiting and settled, newest first: the UX manager's read. */
    async byEyeChecksOf(productId: string, limit = 50): Promise<ByEyeCheck[]> {
      const rows = (await db
        .prepare("SELECT * FROM by_eye_checks WHERE product_id = ? ORDER BY created_at DESC, id LIMIT ?")
        .all(productId, limit)) as CheckRow[];
      return rows.map(checkOf);
    },

    /** The settled checks of an item before this one, newest first: what earlier answers found. */
    async byEyeBefore(check: Pick<ByEyeCheck, "id" | "productId" | "item">): Promise<ByEyeCheck[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM by_eye_checks WHERE product_id = ? AND lower(item) = lower(?) AND id <> ? AND outcome IN ('accepted', 'redirected')
           ORDER BY settled_at DESC LIMIT ?`,
        )
        .all(check.productId, check.item, check.id, BY_EYE_BEFORE_SHOWN)) as CheckRow[];
      return rows.map(checkOf);
    },

    /** A person pressed *Set it up*: stamped, and what it was set up at before is cleared. */
    async askByEyeSetUp(id: string): Promise<ByEyeCheck | null> {
      const res = await db
        .prepare(`UPDATE by_eye_checks SET set_up_asked_at = ${NOW}, set_up_at = NULL, set_up_note = NULL WHERE id = ? AND outcome IS NULL`)
        .run(id);
      if (res.changes === 0) return null;
      return checkOf((await one.get(id)) as CheckRow);
    },

    /** The UX manager set the check's state up, with what it says of it. */
    async markByEyeSetUp(id: string, note: string | null): Promise<ByEyeCheck | null> {
      const res = await db
        .prepare(`UPDATE by_eye_checks SET set_up_at = ${NOW}, set_up_note = ? WHERE id = ? AND outcome IS NULL`)
        .run(note, id);
      if (res.changes === 0) return null;
      return checkOf((await one.get(id)) as CheckRow);
    },

    /** Settle a waiting check: a person's Accept or Redirect, or the UX manager's withdrawal. Null where it was already settled. */
    async settleByEyeCheck(id: string, outcome: ByEyeOutcome, note: string | null, by: Actor | null): Promise<ByEyeCheck | null> {
      const res = await db
        .prepare(
          `UPDATE by_eye_checks SET outcome = ?, note = ?, settled_at = ${NOW}, settled_by_person_id = ?, settled_by_person_name = ?
           WHERE id = ? AND outcome IS NULL`,
        )
        .run(outcome, note, by?.id ?? null, by?.name ?? null, id);
      if (res.changes === 0) return null;
      return checkOf((await one.get(id)) as CheckRow);
    },

    /**
     * When the UX manager's turn on a press ended (AFK-11897): the first turn
     * end its session records after the press's words reached it, the press
     * being the newest since `askedAt`. Null while that turn runs, or where
     * the words have reached no session yet.
     */
    async byEyeSetUpTurnEnd(id: string, askedAt: string): Promise<string | null> {
      const heard = (await pressHeard.get(askedAt, id)) as { session_id: string; seq: number } | undefined;
      if (!heard) return null;
      const r = (await turnEnd.get(heard.session_id, heard.seq)) as { created_at: string } | undefined;
      return r?.created_at ?? null;
    },

    /** When the sweep last ran on each product. */
    async byEyeSweeps(): Promise<Map<string, string>> {
      const rows = (await db.prepare("SELECT product_id, swept_at FROM by_eye_sweeps").all()) as { product_id: string; swept_at: string }[];
      return new Map(rows.map((r) => [r.product_id, r.swept_at]));
    },

    async markByEyeSwept(productId: string, at: string): Promise<void> {
      await db
        .prepare("INSERT INTO by_eye_sweeps (product_id, swept_at) VALUES (?, ?) ON CONFLICT (product_id) DO UPDATE SET swept_at = excluded.swept_at")
        .run(productId, at);
    },
  };
}

export type ByEye = ReturnType<typeof makeByEye>;
