import type { PgDb } from "./connection";
import type { ArchitectState, LaneVerdict, PairReading } from "../domain/sessions";

type StateRow = {
  product_id: string;
  check_interval_days: number;
  checked_at: string | Date | null;
  drift: string | null;
  drift_woke_at: string | Date | null;
  kicked_off_at: string | Date | null;
  lane: string | null;
  lane_read_at: string | Date | null;
  lane_told_key: string | null;
  lane_told_at: string | Date | null;
  pairs: string | null;
  pairs_told: string | null;
  redraw_told_at: string | Date | null;
};

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);

/** The weekly check's interval where nobody has set one (AFK-2427). */
export const ARCHITECT_CHECK_DAYS = 7;

function toState(r: StateRow): ArchitectState {
  return {
    productId: r.product_id,
    checkIntervalDays: r.check_interval_days,
    checkedAt: iso(r.checked_at),
    drift: r.drift ? (JSON.parse(r.drift) as ViewsDrift) : null,
    driftWokeAt: iso(r.drift_woke_at),
    kickedOffAt: iso(r.kicked_off_at),
    lane: r.lane ? (JSON.parse(r.lane) as LaneVerdict) : null,
    laneReadAt: iso(r.lane_read_at),
    laneToldKey: r.lane_told_key,
    laneToldAt: iso(r.lane_told_at),
    pairs: r.pairs ? (JSON.parse(r.pairs) as PairReading[]) : [],
    pairsTold: r.pairs_told ? (JSON.parse(r.pairs_told) as string[]) : [],
    redrawToldAt: iso(r.redraw_told_at),
  };
}

/**
 * The architect's record (AFK-2427): one row a product, `architect_state`.
 * Dumb CRUD: when the role is woken is `architect-sweep.ts`'s.
 */
export function makeArchitect(db: PgDb) {
  const ensure = async (productId: string) =>
    await db.prepare(`INSERT INTO architect_state (product_id) VALUES (?) ON CONFLICT (product_id) DO NOTHING`).run(productId);

  async function getArchitectState(productId: string): Promise<ArchitectState | null> {
    const row = (await db.prepare(`SELECT * FROM architect_state WHERE product_id = ?`).get(productId)) as StateRow | undefined;
    return row ? toState(row) : null;
  }

  async function setArchitectInterval(productId: string, days: number): Promise<ArchitectState> {
    await ensure(productId);
    await db.prepare(`UPDATE architect_state SET check_interval_days = ? WHERE product_id = ?`).run(days, productId);
    return (await getArchitectState(productId))!;
  }

  /** Stamp a check that ran at `at`, with its drift, or null where it found none. */
  async function stampArchitectCheck(productId: string, at: string, drift: ViewsDrift | null): Promise<void> {
    await ensure(productId);
    await db
      .prepare(`UPDATE architect_state SET checked_at = ?::timestamptz, drift = ? WHERE product_id = ?`)
      .run(at, drift ? JSON.stringify(drift) : null, productId);
  }

  /** Stamp a wake: the kick-off's, the drift's, or the redraw's (AFK-5354). */
  async function stampArchitectWake(productId: string, wake: "kickoff" | "drift" | "redraw", at: string): Promise<void> {
    await ensure(productId);
    const column = wake === "kickoff" ? "kicked_off_at" : wake === "drift" ? "drift_woke_at" : "redraw_told_at";
    await db.prepare(`UPDATE architect_state SET ${column} = ?::timestamptz WHERE product_id = ?`).run(at, productId);
  }

  /**
   * The lane check's verdict at `at` (AFK-2434), and, where it was told or
   * found again under the key it was told, that key, stamped `lane_told_at`:
   * when a read last found it, which the tell's hold runs from.
   */
  async function stampArchitectLane(productId: string, at: string, lane: LaneVerdict, told: string | null): Promise<void> {
    await ensure(productId);
    await db.prepare(`UPDATE architect_state SET lane = ?, lane_read_at = ?::timestamptz WHERE product_id = ?`).run(JSON.stringify(lane), at, productId);
    if (told !== null) {
      await db.prepare(`UPDATE architect_state SET lane_told_key = ?, lane_told_at = ?::timestamptz WHERE product_id = ?`).run(told, at, productId);
    }
  }

  /** The repo pairs the check found changing together (AFK-2434), and the keys told of them. */
  async function stampArchitectPairs(productId: string, pairs: readonly PairReading[], told: readonly string[]): Promise<void> {
    await ensure(productId);
    await db.prepare(`UPDATE architect_state SET pairs = ?, pairs_told = ? WHERE product_id = ?`).run(JSON.stringify(pairs), JSON.stringify(told), productId);
  }

  return { getArchitectState, setArchitectInterval, stampArchitectCheck, stampArchitectWake, stampArchitectLane, stampArchitectPairs };
}

/**
 * What the weekly check found: keys cited that the reading lacks, items the
 * reading has that nothing cites, and the products a recorded relationship
 * joins this one to that its context view doesn't draw (AFK-2428), by name.
 * `relationships` is absent on a finding stamped before it was read.
 */
export interface ViewsDrift {
  gone: string[];
  undrawn: string[];
  relationships?: string[];
  /** Other products of the client the context view draws, with no relationship recorded either way (AFK-4501). Absent where none. */
  unrecorded?: string[];
  /** The document's tables have no Edge column, so its edges are unmarked (AFK-3331). Absent where they have one. */
  unmarked?: true;
}
