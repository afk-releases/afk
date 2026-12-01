import { randomUUID } from "node:crypto";
import { prepareQuietly, type PgDb } from "./connection";
import type { SweepStart } from "../domain/sweep-starts";

interface Row {
  todo_id: string;
  ref: string;
  product_id: string;
  session_id: string | null;
  at: string;
  release: string | null;
  lane: SweepStart["lane"];
  item: SweepStart["item"] | string;
  pulled_by: SweepStart["pulledBy"] | string;
  place: number;
  product_place: number;
  ahead: SweepStart["ahead"] | string;
  passed: SweepStart["passed"] | string;
  upkeep: SweepStart["upkeep"] | string;
  first: boolean | number;
  why: string | null;
}

/** A `jsonb` as PGlite and node-postgres each hand it back. */
const json = <T>(v: T | string): T => (typeof v === "string" ? (JSON.parse(v) as T) : v);

const toStart = (r: Row): SweepStart => ({
  todoId: r.todo_id,
  ref: r.ref,
  productId: r.product_id,
  sessionId: r.session_id,
  at: new Date(r.at).toISOString(),
  release: r.release,
  lane: r.lane,
  item: json(r.item),
  pulledBy: r.pulled_by === null ? null : json(r.pulled_by),
  place: Number(r.place),
  productPlace: Number(r.product_place),
  ahead: json(r.ahead),
  passed: json(r.passed),
  upkeep: json(r.upkeep),
  first: r.first === true || r.first === 1,
  why: r.why,
});

/**
 * The record of the ready sweep's starts (AFK-4458): written once per fresh
 * Do the sweep starts, never changed, and read over a window by whoever
 * holds a day of starts against Plan's order. Quiet, since no screen reads
 * it as it arrives.
 */
export function makeSweepStarts(db: PgDb) {
  const insert = prepareQuietly(
    db,
    `INSERT INTO sweep_starts (id, todo_id, ref, product_id, session_id, at, release, lane, item, pulled_by, place, product_place, ahead, passed, upkeep, first, why)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?)`,
  );
  const since = db.prepare(`SELECT todo_id, product_id, at FROM sweep_starts WHERE at > ? ORDER BY at`);
  return {
    /** Record one sweep start. */
    async recordSweepStart(s: SweepStart): Promise<void> {
      await insert.run(
        randomUUID(),
        s.todoId,
        s.ref,
        s.productId,
        s.sessionId,
        s.at,
        s.release,
        s.lane,
        JSON.stringify(s.item),
        s.pulledBy === null ? null : JSON.stringify(s.pulledBy),
        s.place,
        s.productPlace,
        JSON.stringify(s.ahead),
        JSON.stringify(s.passed),
        JSON.stringify(s.upkeep),
        s.first,
        s.why,
      );
    },
    /**
     * Each start after `from`, narrow: its todo, product and moment, for the
     * meter guard's count of what lately started Dos will spend (AFK-11620).
     * A seek on `idx_sweep_starts_at`, cached by `from` while nothing is written.
     */
    async sweepStartsSince(from: string): Promise<{ todoId: string; productId: string; at: string }[]> {
      return db.cached(["sweep_starts"], `sweep-starts:since:${from}`, async () =>
        ((await since.all(from)) as { todo_id: string; product_id: string; at: string | Date }[]).map((r) => ({
          todoId: r.todo_id,
          productId: r.product_id,
          at: new Date(r.at).toISOString(),
        })),
      );
    },
    /** The sweep's starts at or after `from` and before `to`, oldest first, on one product or every one. */
    async sweepStartsBetween(from: string, to: string, productId?: string): Promise<SweepStart[]> {
      const rows = (await db
        .prepare(
          `SELECT todo_id, ref, product_id, session_id, at, release, lane, item, pulled_by, place, product_place, ahead, passed, upkeep, first, why
             FROM sweep_starts WHERE at >= ? AND at < ? AND (?::text IS NULL OR product_id = ?)
            ORDER BY at, ref`,
        )
        .all(from, to, productId ?? null, productId ?? null)) as Row[];
      return rows.map(toStart);
    },
  };
}
