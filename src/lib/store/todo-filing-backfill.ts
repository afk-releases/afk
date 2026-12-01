import type { PgDb } from "./connection";
import { prepareQuietly } from "./connection";

/** A todo filed by a session that its history holds no filing for yet (AFK-3143). */
export interface UnfiledTodo {
  id: string;
  ref: string;
  title: string;
}

/** One event of a filer's transcript, its payload only where it may hold a filing call or its result. */
export interface FilerEvent {
  seq: number;
  at: string;
  payload: string | null;
}

/** The todos with no filing entry whose filer was no session, by why (AFK-3143). */
export interface UnfiledElsewhere {
  person: number;
  part: number;
  unrecorded: number;
}

/** Whether `todo_history` holds a filing for the todo `t`, read by `idx_todo_history_todo`. */
const HAS_FILING = "EXISTS (SELECT 1 FROM todo_history h WHERE h.todo_id = t.id AND h.field = 'filed')";

/**
 * The backfill's reads and its one write (AFK-3143): what each todo filed
 * before the history began was filed with, recovered from its filer's
 * `add_todo` call. `todo-filing-backfill.ts` walks them.
 */
export function makeTodoFilingBackfill(db: PgDb) {
  /** The next session after `afterId`, by id, that filed a todo the history has no filing for. */
  async function nextUnfiledFiler(afterId: string): Promise<string | null> {
    const row = (await db
      .prepare(`SELECT min(t.creator_session_id) AS id FROM todos t WHERE t.creator_session_id > ? AND NOT ${HAS_FILING}`)
      .get(afterId)) as { id: string | null } | undefined;
    return row?.id ?? null;
  }

  /** The todos `sessionId` filed that the history has no filing for. */
  async function unfiledTodosOf(sessionId: string): Promise<UnfiledTodo[]> {
    return (await db
      .prepare(`SELECT t.id, t.ref, t.title FROM todos t WHERE t.creator_session_id = ? AND NOT ${HAS_FILING} ORDER BY t.id`)
      .all(sessionId)) as UnfiledTodo[];
  }

  /**
   * Up to `limit` of a session's events after `afterSeq`, in order, by a
   * seek on `(session_id, seq)` (ADR 0048): never by `type`, whose `sdk`
   * rows are nearly the whole table. Each row's payload comes back only
   * where its text matches `pattern`, so the rest cost the read alone.
   */
  async function filerEvents(sessionId: string, afterSeq: number, limit: number, pattern: string): Promise<FilerEvent[]> {
    const rows = (await db
      .prepare(
        `SELECT seq, created_at AS at, CASE WHEN payload::text ~ ? THEN payload::text END AS payload
           FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
      )
      .all(pattern, sessionId, afterSeq, limit)) as { seq: number | string; at: string | Date; payload: string | null }[];
    return rows.map((r) => ({ seq: Number(r.seq), at: new Date(r.at).toISOString(), payload: r.payload }));
  }

  /**
   * A todo's filing, recovered from the call that filed it: written only
   * where its history holds no filing yet, checked in the statement itself,
   * so a todo never holds two. Quiet, as nothing a page shows reads it.
   * Whether it was written.
   */
  async function recoverFiling(todoId: string, sessionId: string, at: string, after: Record<string, unknown>): Promise<boolean> {
    const done = await prepareQuietly(
      db,
      `INSERT INTO todo_history (todo_id, field, after, at, by_kind, by_session_id)
       SELECT t.id, 'filed', ?::jsonb, ?::timestamptz, 'session', ? FROM todos t WHERE t.id = ? AND NOT ${HAS_FILING}`,
    ).run(JSON.stringify(after), at, sessionId, todoId);
    return done.changes > 0;
  }

  /** How many todos with no filing entry no session filed: by a person, by a part of afk, or with no filer recorded. */
  async function unfiledElsewhere(): Promise<UnfiledElsewhere> {
    const row = (await db
      .prepare(
        `SELECT count(*) FILTER (WHERE t.creator_person_id IS NOT NULL OR t.creator = 'human') AS person,
                count(*) FILTER (WHERE t.creator_person_id IS NULL AND t.creator IS DISTINCT FROM 'human' AND t.creator_part IS NOT NULL) AS part,
                count(*) FILTER (WHERE t.creator_person_id IS NULL AND t.creator IS DISTINCT FROM 'human' AND t.creator_part IS NULL) AS unrecorded
           FROM todos t WHERE t.creator_session_id IS NULL AND NOT ${HAS_FILING}`,
      )
      .get()) as Record<keyof UnfiledElsewhere, number | string>;
    return { person: Number(row.person), part: Number(row.part), unrecorded: Number(row.unrecorded) };
  }

  /** How many filings the backfill has recovered, on any boot. */
  async function recoveredFilings(): Promise<number> {
    const row = (await db
      .prepare("SELECT count(*) AS n FROM todo_history WHERE field = 'filed' AND jsonb_exists(after, 'recovered')")
      .get()) as { n: number | string };
    return Number(row.n);
  }

  return { nextUnfiledFiler, unfiledTodosOf, filerEvents, recoverFiling, unfiledElsewhere, recoveredFilings };
}
