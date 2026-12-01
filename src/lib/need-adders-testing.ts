/**
 * The suite's read of who added each of a todo's needs (AFK-2904), off the
 * platform's store: the need's title, the adder's session or person, and
 * `added_at`, oldest edge first. No reader of the app's needs it yet, so the
 * suite reads the columns themselves.
 */
export interface NeedAdded {
  need: string;
  session: string | null;
  person: string | null;
  addedAt: string;
}

type Conn = { db: { prepare(sql: string): { all(...a: unknown[]): Promise<unknown[]> } } };

export async function addersOf(todoId: string): Promise<NeedAdded[]> {
  const conn = (globalThis as unknown as { __afkConnection: Conn }).__afkConnection;
  return (await conn.db
    .prepare(
      `SELECT t.title AS need, n.added_by_session_id AS "session", n.added_by_person_name AS "person", n.added_at::text AS "addedAt"
         FROM todo_needs n JOIN todos t ON t.id = n.needs_todo_id
        WHERE n.todo_id = ? ORDER BY n.rowid`,
    )
    .all(todoId)) as NeedAdded[];
}

/** Each edge as `[need, session, person]`. */
export const whoAdded = (rows: NeedAdded[]) => rows.map((r) => [r.need, r.session, r.person]);
