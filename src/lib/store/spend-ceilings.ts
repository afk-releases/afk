import type { PgDb } from "./connection";

/**
 * Each product's weekly spend ceiling (AFK-342), in a table of its own since
 * AFK-1139 took it out of the limits register: the cap the user sets on the
 * product's Settings, the rolling-week reading the ready sweep refreshes,
 * how many ticks it actually held a start back (`firedCount`) and the
 * reading when it was first set (the baseline), and whether the
 * ceiling-reached wake (AFK-343) already went out for the crossing now
 * holding (`over`).
 */
export interface SpendCeilingRow {
  productId: string;
  /** Null: no ceiling, which never holds anything. */
  capUsd: number | null;
  readingUsd: number | null;
  readAt: string | null;
  firedCount: number;
  /** The reading when the ceiling was first set — the "before" `firedCount` is measured against. Never moves once set. */
  baselineReading: number | null;
  baselineAt: string | null;
  createdAt: string;
  updatedAt: string;
}

type Raw = {
  product_id: string;
  cap_usd: number | null;
  reading_usd: number | null;
  read_at: string | null;
  fired_count: number;
  baseline_reading: number | null;
  baseline_at: string | null;
  created_at: string;
  updated_at: string;
};

function toRow(r: Raw): SpendCeilingRow {
  return {
    productId: r.product_id,
    capUsd: r.cap_usd,
    readingUsd: r.reading_usd,
    readAt: r.read_at,
    firedCount: r.fired_count,
    baselineReading: r.baseline_reading,
    baselineAt: r.baseline_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** A ceiling holds once it has a cap and its reading has reached it. */
export function ceilingReached(c: Pick<SpendCeilingRow, "capUsd" | "readingUsd">): boolean {
  return c.capUsd !== null && c.readingUsd !== null && c.readingUsd >= c.capUsd;
}

export function makeSpendCeilings(db: PgDb) {
  const getStmt = db.prepare(`SELECT * FROM spend_ceilings WHERE product_id = ?`);

  /** This product's ceiling, if anyone has ever set one. */
  async function getSpendCeiling(productId: string): Promise<SpendCeilingRow | null> {
    const row = (await getStmt.get(productId)) as Raw | undefined;
    return row ? toRow(row) : null;
  }

  async function listSpendCeilings(): Promise<SpendCeilingRow[]> {
    return ((await db.prepare(`SELECT * FROM spend_ceilings ORDER BY product_id`).all()) as Raw[]).map(toRow);
  }

  /** Every ceiling at or past its cap — what the ready sweep refuses to start work under. */
  async function spendCeilingsReached(): Promise<SpendCeilingRow[]> {
    return (await listSpendCeilings()).filter(ceilingReached);
  }

  /** Set, or clear with `null`, this product's cap. The reading and the counters stand. */
  async function setSpendCeilingCap(productId: string, capUsd: number | null): Promise<SpendCeilingRow> {
    const row = (await db
      .prepare(
        `INSERT INTO spend_ceilings (product_id, cap_usd, baseline_at) VALUES (@productId, @capUsd, statement_timestamp())
         ON CONFLICT (product_id) DO UPDATE SET cap_usd = @capUsd, updated_at = statement_timestamp()
         RETURNING *`,
      )
      .get({ productId, capUsd })) as Raw;
    return toRow(row);
  }

  /** Write this product's rolling-week reading. A no-op where it has no ceiling. */
  async function setSpendCeilingReading(productId: string, readingUsd: number, readAt: string): Promise<SpendCeilingRow | null> {
    const row = (await db
      .prepare(
        `UPDATE spend_ceilings SET reading_usd = @readingUsd, read_at = @readAt, updated_at = statement_timestamp()
         WHERE product_id = @productId RETURNING *`,
      )
      .get({ productId, readingUsd, readAt })) as Raw | undefined;
    return row ? toRow(row) : null;
  }

  /** One more tick this ceiling actually stopped the sweep starting something (AFK-342), at most once per tick. */
  async function recordCeilingFired(productId: string): Promise<void> {
    await db
      .prepare(
        `UPDATE spend_ceilings SET fired_count = fired_count + 1, updated_at = statement_timestamp()
         WHERE product_id = @productId`,
      )
      .run({ productId });
  }

  /** Whether the ceiling-reached wake went out for the crossing now holding — false for a ceiling never looked at. */
  async function ceilingWasOver(productId: string): Promise<boolean> {
    const row = (await db.prepare(`SELECT over FROM spend_ceilings WHERE product_id = ?`).get(productId)) as
      | { over: number }
      | undefined;
    return row?.over === 1;
  }

  /**
   * Record what this tick found, so the next can tell a crossing from a
   * level that stayed. Writes only a change, in one statement, and says
   * whether it made one: the sweep claims a crossing with it before it
   * wakes anyone, so two ticks that both read "not over" wake once (AFK-654).
   */
  async function setCeilingOver(productId: string, over: boolean): Promise<boolean> {
    const changed = await db
      .prepare(
        `UPDATE spend_ceilings SET over = @over,
           notified_at = CASE WHEN @over = 1 THEN statement_timestamp() ELSE notified_at END
         WHERE product_id = @productId AND over <> @over`,
      )
      .run({ productId, over: over ? 1 : 0 });
    return changed.changes > 0;
  }

  return {
    getSpendCeiling,
    listSpendCeilings,
    spendCeilingsReached,
    setSpendCeilingCap,
    setSpendCeilingReading,
    recordCeilingFired,
    ceilingWasOver,
    setCeilingOver,
  };
}
