import type { PgDb } from "./connection";
import { prepareQuietly } from "./connection";

/**
 * query_history's record (AFK-652): a row per call, against the session that
 * made it, under AFK-856's Ops policy amendment ("every call is recorded").
 * What ran and how it ended, never what it returned. read_session's calls
 * are recorded here too (AFK-425), on the ops manager's word, with `sql`
 * saying `read_session <the session read>` and `rows` the items returned.
 *
 * Quiet and evicting nothing: no page reads this table, and an exploration
 * reading history makes a call a minute.
 */
export interface HistoryQueryEntry {
  sessionId: string;
  /** The client a scoped call was held to; null for the platform role. */
  clientId: string | null;
  sql: string;
  rows: number;
  ms: number;
  cut: "rows" | "bytes" | null;
  error: string | null;
}

/** Longest SQL kept; longer is cut, not refused. */
export const HISTORY_SQL_MAX = 20_000;

export function makeHistory(db: PgDb) {
  const insert = prepareQuietly(
    db,
    `
    INSERT INTO history_queries (at, session_id, client_id, sql, rows, ms, cut, error)
    VALUES (@at, @sessionId, @clientId, @sql, @rows, @ms, @cut, @error)
  `,
    { evicts: false },
  );

  async function recordHistoryQuery(entry: HistoryQueryEntry): Promise<void> {
    await insert.run({
      ...entry,
      at: new Date().toISOString(),
      sql: entry.sql.slice(0, HISTORY_SQL_MAX),
      error: entry.error?.slice(0, 2000) ?? null,
    });
  }

  return { recordHistoryQuery };
}
