import type { PgDb } from "./connection";
import type { BoardFlag } from "../domain/delivery-chains";
import { ROLE_JOBS } from "../domain/jobs";
import { findingStatements, spellSetSql } from "./findings";
import { spendTodos } from "./session-todo";

interface FlagRow {
  count: string;
  real: number | string;
  held: number | string;
  since: string;
  seen_at: string;
  cleared_at: string | null;
  woken_role: string | null;
  woken_at: string | null;
}

const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);

const toFlag = (r: FlagRow): BoardFlag => ({
  count: r.count,
  real: Number(r.real),
  held: Number(r.held),
  since: iso(r.since)!,
  seenAt: iso(r.seen_at)!,
  clearedAt: iso(r.cleared_at),
  wokenRole: r.woken_role,
  wokenAt: iso(r.woken_at),
});

interface CountsRow {
  open_todos: number | string;
  product_open_todos: number | string;
  product_closed_todos: number | string;
  cards: number | string;
  epic_members: number | string;
  roadmap_rows: number | string;
  needed_by: number | string;
  mentions: number | string;
  stored_sessions: number | string;
  mac_jobs: number | string;
  products: number | string;
  clients: number | string;
  accounts: number | string;
  live_epics: number | string;
  product_open_findings: number | string;
  spent_todos: number | string;
  role_sessions: number | string;
  session_touches: number | string;
}

/**
 * The board-size reading's store (AFK-2105): what the real board holds of each
 * of `REAL`'s counts, read in one statement, and the counts it has outgrown,
 * kept one row per count and `REAL`'s value for it. Keyed so, a count stays
 * outgrown across installs and wakes its owner once, and a landing that raises
 * `REAL` makes the next outgrowing a new row. A count back a week after it
 * cleared is new again, and told again (`READINGS.board`, AFK-2562).
 */
export function makeBoardFlags(db: PgDb) {
  const max = (inner: string) => `(SELECT COALESCE(MAX(c), 0) FROM (${inner}) AS x)`;
  const counts = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM todos t JOIN products p ON p.id = t.product_id AND p.status = 'active' WHERE t.state = 'open') AS open_todos,
       ${max("SELECT COUNT(*) AS c FROM todos WHERE state = 'open' GROUP BY product_id")} AS product_open_todos,
       ${max("SELECT COUNT(*) AS c FROM todos WHERE state = 'closed' GROUP BY product_id")} AS product_closed_todos,
       (SELECT COUNT(*) FROM todos WHERE on_activity_at IS NOT NULL) AS cards,
       ${max("SELECT COUNT(*) AS c FROM todos WHERE epic_id IS NOT NULL GROUP BY epic_id")} AS epic_members,
       ${max("SELECT COUNT(*) AS c FROM roadmap_rows GROUP BY product_id")} AS roadmap_rows,
       ${max("SELECT COUNT(*) AS c FROM todo_needs GROUP BY needs_todo_id")} AS needed_by,
       ${max(
         `SELECT COUNT(*) AS c FROM (
            SELECT DISTINCT s.source, m[1] AS ref
              FROM (SELECT 't' || id AS source, body AS text FROM todos UNION ALL SELECT 'd' || id, content FROM documents) AS s,
                   regexp_matches(s.text, '\\m([A-Z][A-Z0-9]*-[0-9]+)\\M', 'g') AS m
          ) AS named JOIN todos t ON t.ref = named.ref GROUP BY named.ref`,
       )} AS mentions,
       (SELECT COUNT(DISTINCT q.session_id) FROM deferred_questions q LEFT JOIN todos t ON t.id = q.todo_id
         WHERE q.answered_at IS NULL AND q.withdrawn_at IS NULL AND (q.todo_id IS NULL OR t.state = 'open')) AS stored_sessions,
       (SELECT COUNT(*) FROM mac_jobs WHERE state NOT IN ('done', 'failed', 'cancelled', 'released')) AS mac_jobs,
       (SELECT COUNT(*) FROM products WHERE status = 'active') AS products,
       (SELECT COUNT(*) FROM clients) AS clients,
       (SELECT COUNT(*) FROM accounts) AS accounts,
       (SELECT COUNT(DISTINCT epic_id) FROM todos WHERE state = 'open' AND epic_id IS NOT NULL) AS live_epics,
       ${max("SELECT COUNT(*) AS c FROM vulnerability_findings WHERE resolved_at IS NULL GROUP BY product_id")} AS product_open_findings,
       ${max(
         `SELECT COUNT(DISTINCT x.todo_id) AS c FROM spend sp LEFT JOIN sessions se ON se.id = sp.session_id
            CROSS JOIN LATERAL ${spendTodos("sp", "se")} x
           WHERE sp.at >= statement_timestamp() - interval '7 days' AND x.todo_id IS NOT NULL GROUP BY sp.account_id`,
       )} AS spent_todos,
       ${max(`SELECT COUNT(*) AS c FROM sessions WHERE altitude = 'product' AND mode IN (${ROLE_JOBS.map((j) => `'${j}'`).join(", ")}) GROUP BY attach_id, mode`)} AS role_sessions,
       ${max(
         `SELECT COUNT(*) AS c FROM (
            SELECT creator_session_id AS s, 'd' || id AS touched FROM documents WHERE creator_session_id IS NOT NULL
            UNION SELECT session_id, 'd' || document_id FROM document_edits WHERE session_id IS NOT NULL
            UNION SELECT session_id, 'g' || id FROM designs WHERE session_id IS NOT NULL
            UNION SELECT session_id, 'g' || design_id FROM design_versions WHERE session_id IS NOT NULL
          ) AS touches GROUP BY s`,
       )} AS session_touches`,
  );
  const upsert = db.prepare(
    `INSERT INTO board_flags (count, real, held, since, seen_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (count, real) DO UPDATE SET
       held = excluded.held, seen_at = excluded.seen_at, cleared_at = NULL,
       ${spellSetSql("board")}`,
  );
  const open = db.prepare("SELECT * FROM board_flags WHERE cleared_at IS NULL ORDER BY since, count");
  const found = findingStatements(db, "board");

  return {
    /**
     * What the board holds of each count the store can read: the Inbox's
     * items, open explorations and live processes are the platform's, and
     * range commits are no board's.
     */
    async boardCounts(): Promise<{
      openTodos: number;
      productOpenTodos: number;
      productClosedTodos: number;
      cards: number;
      epicMembers: number;
      roadmapRows: number;
      neededBy: number;
      mentions: number;
      storedSessions: number;
      macJobs: number;
      products: number;
      clients: number;
      accounts: number;
      liveEpics: number;
      productOpenFindings: number;
      spentTodos: number;
      roleSessions: number;
      sessionTouches: number;
    }> {
      const r = (await counts.get()) as CountsRow;
      return {
        openTodos: Number(r.open_todos),
        productOpenTodos: Number(r.product_open_todos),
        productClosedTodos: Number(r.product_closed_todos),
        cards: Number(r.cards),
        epicMembers: Number(r.epic_members),
        roadmapRows: Number(r.roadmap_rows),
        neededBy: Number(r.needed_by),
        mentions: Number(r.mentions),
        storedSessions: Number(r.stored_sessions),
        macJobs: Number(r.mac_jobs),
        products: Number(r.products),
        clients: Number(r.clients),
        accounts: Number(r.accounts),
        liveEpics: Number(r.live_epics),
        productOpenFindings: Number(r.product_open_findings),
        spentTodos: Number(r.spent_todos),
        roleSessions: Number(r.role_sessions),
        sessionTouches: Number(r.session_touches),
      };
    },

    /** A count the board holds more of than `REAL` says: new, or seen again with what it holds now. */
    async noteBoardFlag(f: Pick<BoardFlag, "count" | "real" | "held">, at: string): Promise<void> {
      await upsert.run(f.count, f.real, f.held, at, at);
    },

    /** The counts outgrown now. */
    async openBoardFlags(): Promise<BoardFlag[]> {
      return ((await open.all()) as FlagRow[]).map(toFlag);
    },

    /** Counts the board no longer outgrows. */
    async clearBoardFlags(fs: Pick<BoardFlag, "count" | "real">[], at: string): Promise<void> {
      await found.clear(fs.map(({ count, real }) => ({ count, real })), at);
    },

    /** Stamp outgrown counts told to `role` at `at`, where standing and never told: those claimed. */
    async claimBoardFlags(fs: Pick<BoardFlag, "count" | "real">[], role: string, at: string): Promise<BoardFlag[]> {
      return ((await found.claim(fs.map(({ count, real }) => ({ count, real })), role, at)) as FlagRow[]).map(toFlag).sort((a, b) => a.since.localeCompare(b.since) || a.count.localeCompare(b.count));
    },

    /** Undo `claimBoardFlags` for words that never arrived, where the stamp is still that claim's. */
    async unclaimBoardFlags(fs: Pick<BoardFlag, "count" | "real">[], role: string, at: string): Promise<void> {
      await found.unclaim(fs.map(({ count, real }) => ({ count, real })), role, at);
    },

    /** Drop counts cleared before `beforeIso`. */
    async pruneBoardFlags(beforeIso: string): Promise<void> {
      await found.prune(beforeIso);
    },
  };
}

export type BoardFlags = ReturnType<typeof makeBoardFlags>;
