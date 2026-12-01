import type { PgDb } from "./connection";

/**
 * The counts the health metrics read from the store (AFK-2223,
 * `../health-metrics.ts`): what ended in a window, by outcome, and whether
 * the store answers. Each read names no client, product, todo, session or
 * person: only an outcome, a cell, and how long a landing took.
 *
 * A window is `[from, to)`, so the leader reads each minute once.
 */

const iso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

/** A landing that ended in a window: its outcome, and how long it ran in seconds where it started. */
export interface EndedLanding {
  state: string;
  seconds: number | null;
}

export function makeHealthCounts(db: PgDb) {
  return {
    /** The landings that ended in `[from, to)`, by outcome, with how long each ran. */
    async landingsEndedIn(from: string, to: string): Promise<EndedLanding[]> {
      const rows = (await db
        .prepare("SELECT state, started_at, ended_at FROM landings WHERE ended_at >= ? AND ended_at < ?")
        .all(from, to)) as { state: string; started_at: string | Date | null; ended_at: string | Date }[];
      return rows.map((r) => ({
        state: r.state,
        seconds: r.started_at ? Math.max(0, (Date.parse(iso(r.ended_at)) - Date.parse(iso(r.started_at))) / 1000) : null,
      }));
    },

    /** How many deliveries finished in `[from, to)`, by state. */
    async deliveriesFinishedIn(from: string, to: string): Promise<{ state: string; count: number }[]> {
      const rows = (await db
        .prepare("SELECT state, count(*)::int AS n FROM deliveries WHERE finished_at >= ? AND finished_at < ? GROUP BY state")
        .all(from, to)) as { state: string; n: number }[];
      return rows.map((r) => ({ state: r.state, count: Number(r.n) }));
    },

    /** How many requests each cell's gateway refused in `[from, to)` (refused, or no token), by the request's own time. */
    async gatewayRefusedIn(from: string, to: string): Promise<{ cellId: string; count: number }[]> {
      const rows = (await db
        .prepare("SELECT cell_id, count(*)::int AS n FROM gateway_requests WHERE at >= ? AND at < ? AND verdict IN ('refused', 'no-token') GROUP BY cell_id")
        .all(from, to)) as { cell_id: string | null; n: number }[];
      return rows.map((r) => ({ cellId: r.cell_id ?? "", count: Number(r.n) }));
    },

    /** Whether the store answers a statement at all. */
    async storeAnswers(): Promise<boolean> {
      try {
        await db.prepare("SELECT 1 AS one").get();
        return true;
      } catch {
        return false;
      }
    },
  };
}
