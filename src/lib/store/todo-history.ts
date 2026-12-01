import type { PgDb } from "./connection";
import type { TodoActor, TodoHistoryEntry, TodoHistoryField } from "../domain/todos";

/**
 * Who a write to a todo is by, told to the history's triggers (AFK-3142).
 *
 * A predicate a writer puts in the WHERE of the very statement that writes,
 * with `byParam` as its one parameter: it sets `afk.by` for the transaction,
 * stamped with this statement's `statement_timestamp()`, and the triggers
 * believe it only from the statement whose stamp it carries. So it reaches
 * nothing else, a later statement in the same transaction included. It
 * holds for every row the WHERE keeps, since a row is written only once
 * every one of its conjuncts has been read true.
 */
export const BY_SET = "set_config('afk.by', statement_timestamp()::text || chr(31) || ?::text, true) IS NOT NULL";

/**
 * The columns of `todos` whose every change the history's trigger logs
 * (AFK-3142). The catalog test checks the trigger watches each, and the
 * writers' guard (AFK-7519) that each write to one names its actor.
 */
export const TRACKED_TODO_COLUMNS = [
  "title", "body", "acceptance", "state", "outcome", "surfaces_on", "awaits", "wait_on", "iced_at",
  "epic_id", "incident", "milestone_at", "owner_person_id", "upkeep_position", "stopped_at",
] as const;

const US = String.fromCharCode(31);
const clean = (s: string | null | undefined) => (s ?? "").split(US).join("");

/**
 * `BY_SET`'s parameter: kind, session, person id and name, and, for a
 * renumbering, the todos it really moved, so the rest it shifts write
 * nothing to the log. Null is a writer that cannot say who: unattributed.
 */
export function byParam(by: TodoActor | null, moved?: readonly string[]): string {
  const parts =
    by === null ? ["", "", "", ""]
    : by.kind === "session" ? ["session", by.sessionId, "", ""]
    : by.kind === "person" ? ["person", "", by.person.id, by.person.name]
    : ["platform", "", "", ""];
  return [...parts, (moved ?? []).join(",")].map(clean).join(US);
}

interface EntryRow {
  id: number | string;
  field: string;
  before: unknown;
  after: unknown;
  at: string;
  by_kind: string | null;
  by_session_id: string | null;
  by_person_id: string | null;
  by_person_name: string | null;
}

const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

function toEntry(r: EntryRow): TodoHistoryEntry {
  return {
    id: Number(r.id),
    field: r.field as TodoHistoryField,
    before: json(r.before) ?? null,
    after: json(r.after) ?? null,
    at: r.at,
    by:
      r.by_kind === "session" && r.by_session_id ? { kind: "session", sessionId: r.by_session_id }
      : r.by_kind === "person" && r.by_person_id ? { kind: "person", id: r.by_person_id, name: r.by_person_name }
      : r.by_kind === "platform" ? { kind: "platform" }
      : null,
  };
}

/** The text fields kept whole, as `todoTextAt` gives them back. */
export interface TodoTextAt {
  title: string | null;
  body: string | null;
  acceptance: string | null;
}

/** The epic a filing names: by id where the log wrote it, by the filer's own ref where it was recovered. */
export type FiledEpic = { epicId: string } | { epicRef: string };

export function makeTodoHistory(db: PgDb) {
  /**
   * One page of a todo's history, newest first (AFK-3142), and whether an
   * older page follows: one statement however long the history is, read by
   * `idx_todo_history_todo`. Its filing comes last, whatever its id, since a
   * filing the backfill recovered (AFK-3143) was written after the rest.
   */
  async function todoHistoryPage(todoId: string, page = 1, size = 20): Promise<{ entries: TodoHistoryEntry[]; more: boolean }> {
    const rows = (await db
      .prepare(
        `SELECT id, field, before, after, at, by_kind, by_session_id, by_person_id, by_person_name
           FROM todo_history WHERE todo_id = ? ORDER BY field = 'filed', id DESC LIMIT ? OFFSET ?`,
      )
      .all(todoId, size + 1, (Math.max(1, page) - 1) * size)) as EntryRow[];
    return { entries: rows.slice(0, size).map(toEntry), more: rows.length > size };
  }

  /**
   * A todo's title, body and done-when as they stood once entry `entryId`
   * was written (AFK-3142), in one statement: each field's latest value at
   * or before it — a change's after, or the filing's — else what the first
   * change after it found there, else the row as it is now, since nothing
   * has changed it since. Null where the entry is no entry of this todo's.
   * The filing stands before every other entry, whatever its id, as the
   * page reads it. A change to or from nothing is a value too, `null`, so
   * a done-when first written after the filing reads as none at it.
   */
  async function todoTextAt(todoId: string, entryId: number): Promise<TodoTextAt | null> {
    const fields = ["title", "body", "acceptance"] as const;
    const place = (h: string) => `CASE WHEN ${h}.field = 'filed' THEN 0 ELSE ${h}.id END`;
    const pick = (f: string) => `COALESCE(
        (SELECT CASE WHEN h.field = 'filed' THEN h.after -> '${f}' ELSE coalesce(h.after, 'null'::jsonb) END FROM todo_history h
          WHERE h.todo_id = t.id AND ${place("h")} <= e.place AND (h.field = '${f}' OR (h.field = 'filed' AND jsonb_exists(h.after, '${f}')))
          ORDER BY ${place("h")} DESC LIMIT 1),
        (SELECT coalesce(h.before, 'null'::jsonb) FROM todo_history h WHERE h.todo_id = t.id AND ${place("h")} > e.place AND h.field = '${f}' ORDER BY ${place("h")} LIMIT 1),
        to_jsonb(t.${f})) AS ${f}`;
    const row = (await db
      .prepare(
        `SELECT ${fields.map(pick).join(", ")} FROM todos t
           JOIN (SELECT todo_id, ${place("x")} AS place FROM todo_history x WHERE x.id = ?) e ON e.todo_id = t.id
          WHERE t.id = ?`,
      )
      .get(entryId, todoId)) as Record<string, unknown> | undefined;
    if (!row) return null;
    const text = (v: unknown) => {
      const value = json(v);
      return typeof value === "string" ? value : null;
    };
    return { title: text(row.title), body: text(row.body), acceptance: text(row.acceptance) };
  }

  /**
   * The epic each of these todos was filed into, read off its filing entry
   * (AFK-10236), in one statement by `idx_todo_history_todo`: `{ epicId }`
   * from a filing the log wrote, `{ epicRef }` from one recovered from the
   * `add_todo` call, which kept that call's own `epic` (AFK-3143), and null
   * where the filing names none. A todo whose history holds no filing is
   * absent.
   */
  async function filedEpicsOf(todoIds: readonly string[]): Promise<Map<string, FiledEpic | null>> {
    const out = new Map<string, FiledEpic | null>();
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT todo_id, after ->> 'epic_id' AS epic_id,
                CASE WHEN jsonb_exists(after, 'recovered') THEN after ->> 'epic' END AS epic_ref
           FROM todo_history
          WHERE field = 'filed' AND todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as { todo_id: string; epic_id: string | null; epic_ref: string | null }[];
    for (const r of rows) out.set(r.todo_id, r.epic_id ? { epicId: r.epic_id } : r.epic_ref ? { epicRef: r.epic_ref } : null);
    return out;
  }

  /**
   * The title and body a todo's filing entry holds (AFK-9597): what the log
   * wrote at its filing, or what the backfill recovered from the `add_todo`
   * call (AFK-3143). Null where its history holds no filing, or the filing
   * holds no title. One statement, by `idx_todo_history_todo`.
   */
  async function filedTextOf(todoId: string): Promise<{ title: string; body: string } | null> {
    const row = (await db
      .prepare(`SELECT after ->> 'title' AS title, after ->> 'body' AS body FROM todo_history WHERE todo_id = ? AND field = 'filed' ORDER BY id LIMIT 1`)
      .get(todoId)) as { title: string | null; body: string | null } | undefined;
    return row?.title ? { title: row.title, body: row.body ?? "" } : null;
  }

  /**
   * A todo's title, body and done-when as one session last wrote them
   * (AFK-10918): at its newest change to any of the three, or else at its
   * filing, read as `todoTextAt` reads an entry. Null where that session
   * never filed the todo or wrote one of them. One statement to find the
   * entry, by `idx_todo_history_todo`, and `todoTextAt`'s one.
   */
  async function todoTextAsWrittenBy(todoId: string, sessionId: string): Promise<TodoTextAt | null> {
    const row = (await db
      .prepare(
        `SELECT id FROM todo_history
          WHERE todo_id = ? AND by_session_id = ? AND field IN ('filed', 'title', 'body', 'acceptance')
          ORDER BY field = 'filed', id DESC LIMIT 1`,
      )
      .get(todoId, sessionId)) as { id: number | string } | undefined;
    return row ? await todoTextAt(todoId, Number(row.id)) : null;
  }

  /**
   * A todo's done-when as it stood when it last closed (AFK-11905), read as
   * `todoTextAt` reads its newest close: what a replay's copy carries, since
   * a criterion written after the close never judged the work. Null where its
   * history holds no close, as on an open todo or one closed before the
   * history began. One statement to find the close, and `todoTextAt`'s one.
   */
  async function acceptanceAtClose(todoId: string): Promise<{ acceptance: string | null } | null> {
    const row = (await db
      .prepare(`SELECT id FROM todo_history WHERE todo_id = ? AND field = 'state' AND after ->> 'state' = 'closed' ORDER BY id DESC LIMIT 1`)
      .get(todoId)) as { id: number | string } | undefined;
    const text = row ? await todoTextAt(todoId, Number(row.id)) : null;
    return text ? { acceptance: text.acceptance } : null;
  }

  return { todoHistoryPage, todoTextAt, todoTextAsWrittenBy, filedEpicsOf, filedTextOf, acceptanceAtClose };
}
