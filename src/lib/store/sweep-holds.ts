import { randomUUID } from "node:crypto";
import { prepareQuietly, type PgDb } from "./connection";
import type { SweepHold } from "../domain/sweep-holds";

interface Row {
  product_id: string;
  at: string;
  release: string | null;
  hold: string | null;
  line: string | null;
  ref: string | null;
  waiting: number;
  ended: SweepHold["ended"];
}

const toHold = (r: Row): SweepHold => ({
  productId: r.product_id,
  at: new Date(r.at).toISOString(),
  release: r.release,
  hold: r.hold,
  line: r.line,
  ref: r.ref,
  waiting: Number(r.waiting),
  ended: r.ended,
});

const COLUMNS = "product_id, at, release, hold, line, ref, waiting, ended";

/**
 * The record of the ready sweep's held stretches (AFK-5364): a row each
 * time a product's hold changes, never changed after, and read over a
 * window by whoever splits held hours by cause. Quiet, since no screen
 * reads it as it arrives.
 */
export function makeSweepHolds(db: PgDb) {
  const insert = prepareQuietly(
    db,
    // Nothing where the product has gone: its rows went with it (ON DELETE CASCADE).
    `INSERT INTO sweep_holds (id, ${COLUMNS})
     SELECT ?, ?::text, ?::timestamptz, ?::text, ?::text, ?::text, ?::text, ?::integer, ?::text
      WHERE EXISTS (SELECT 1 FROM products WHERE id = ?)`,
  );
  return {
    /** Record one change of a product's hold. */
    async recordSweepHold(h: SweepHold): Promise<void> {
      await insert.run(randomUUID(), h.productId, h.at, h.release, h.hold, h.line, h.ref, h.waiting, h.ended, h.productId);
    },
    /** Each product's latest row: where the record stands, read once after a boot. */
    async latestSweepHolds(): Promise<SweepHold[]> {
      const rows = (await db
        .prepare(`SELECT DISTINCT ON (product_id) ${COLUMNS} FROM sweep_holds ORDER BY product_id, at DESC, seq DESC`)
        .all()) as Row[];
      return rows.map(toHold);
    },
    /** One product's latest row, or null (AFK-14642): `read_queue`'s since, which `idx_sweep_holds_product_at` serves. */
    async latestSweepHoldOf(productId: string): Promise<SweepHold | null> {
      const row = (await db
        .prepare(`SELECT ${COLUMNS} FROM sweep_holds WHERE product_id = ? ORDER BY at DESC, seq DESC LIMIT 1`)
        .get(productId)) as Row | undefined;
      return row ? toHold(row) : null;
    },
    /**
     * The rows at or after `from` and before `to`, oldest first (then by
 * `seq`), on one
     * product or every one, with each product's last row before `from`, so
     * a stretch open as the window starts is read from its start.
     */
    async sweepHoldsBetween(from: string, to: string, productId?: string): Promise<SweepHold[]> {
      const rows = (await db
        .prepare(
          `SELECT ${COLUMNS} FROM (
             SELECT ${COLUMNS}, seq FROM (
               SELECT DISTINCT ON (product_id) ${COLUMNS}, seq FROM sweep_holds
                WHERE at < ? AND (?::text IS NULL OR product_id = ?)
                ORDER BY product_id, at DESC, seq DESC
             ) last
             UNION ALL
             SELECT ${COLUMNS}, seq FROM sweep_holds WHERE at >= ? AND at < ? AND (?::text IS NULL OR product_id = ?)
           ) rows
           ORDER BY at, seq`,
        )
        .all(from, productId ?? null, productId ?? null, from, to, productId ?? null, productId ?? null)) as Row[];
      return rows.map(toHold);
    },
  };
}
