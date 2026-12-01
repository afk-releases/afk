import type { Driver } from "./driver-types";
import { sessionTodo } from "./session-todo";
import { SUBJECT_EVENTS, turnSubject, turnTodos, type SubjectTodo, type TurnEvent } from "../turn-subject";

/** How many rows one statement of the stamp writes. */
const STAMP_CHUNK = 500;

/** An unstamped turn of a session with no todo of its own. */
interface UnstampedTurn {
  id: number;
  session_id: string;
  event_seq: number;
  after: number;
  client_id: string | null;
  origin: unknown;
}

/** An event a turn's subject is read from, with where it was logged. */
interface LoggedEvent extends TurnEvent {
  session_id: string;
  seq: number;
}

/**
 * Stamp the ledger's rows already written with the todos their turns served
 * (AFK-1945), and return how many were stamped: what a store charged before
 * its writers stamped, and what `backfillSpend` inserts from the log.
 *
 * Product-neutral: every charged turn of every session with no todo of its
 * own that is not yet stamped, its subject read exactly as its writer reads
 * it, by `turnSubject` over the events since the session's turn charged
 * before it and its `result`'s `origin`, resolved on the session's client.
 * A turn that served nothing stays as it is, so a second run stamps only
 * what the first could not, and a row its writer stamped is never touched.
 *
 * Takes the bare driver, so the migration that made `spend_shares` runs it
 * as its seed, and a script can run it again. Three reads, each a seek: the
 * turns by `idx_spend_session`, their results by `(session_id, seq)`, the
 * events by type; then the writes, in chunks.
 */
export async function stampSpendHistory(driver: Driver): Promise<number> {
  const turns = (
    await driver.query(
      `WITH owners AS (
         SELECT s.id, CASE WHEN s.altitude = 'client' THEN s.attach_id ELSE p.client_id END AS client_id
           FROM sessions s LEFT JOIN products p ON s.altitude = 'product' AND p.id = s.attach_id
          WHERE s.altitude <> 'todo' AND ${sessionTodo("s")} IS NULL
       ), turns AS (
         SELECT sp.id, sp.session_id, sp.event_seq, sp.todo_id,
                lag(sp.event_seq) OVER (PARTITION BY sp.session_id ORDER BY sp.event_seq) AS after
           FROM spend sp
          WHERE sp.source = 'session' AND sp.event_seq IS NOT NULL AND sp.session_id IN (SELECT id FROM owners)
       )
       SELECT t.id, t.session_id, t.event_seq, coalesce(t.after, 0) AS after, o.client_id, e.payload -> 'origin' AS origin
         FROM turns t
         JOIN owners o ON o.id = t.session_id
         LEFT JOIN session_events e ON e.session_id = t.session_id AND e.seq = t.event_seq
        WHERE t.todo_id IS NULL AND NOT EXISTS (SELECT 1 FROM spend_shares sh WHERE sh.spend_id = t.id)
        ORDER BY t.session_id, t.event_seq`,
      [],
    )
  ).rows as unknown as UnstampedTurn[];
  if (turns.length === 0) return 0;
  const sessions = [...new Set(turns.map((t) => t.session_id))];
  const events = (
    await driver.query(
      `SELECT session_id, seq, type, payload FROM session_events
        WHERE type IN (SELECT json_array_elements_text($1::json))
          AND session_id IN (SELECT json_array_elements_text($2::json))
        ORDER BY session_id, seq`,
      [JSON.stringify(SUBJECT_EVENTS), JSON.stringify(sessions)],
    )
  ).rows as unknown as LoggedEvent[];
  const bySession = new Map<string, LoggedEvent[]>();
  for (const e of events) {
    const list = bySession.get(e.session_id);
    if (list) list.push(e);
    else bySession.set(e.session_id, [e]);
  }
  const subjects = turns.map((t) => {
    const after = Number(t.after);
    const seq = Number(t.event_seq);
    const logged = (bySession.get(t.session_id) ?? []).filter((e) => Number(e.seq) > after && Number(e.seq) < seq);
    return { turn: t, refs: turnSubject(logged, t.origin) };
  });
  const refs = [...new Set(subjects.flatMap((s) => s.refs))];
  if (refs.length === 0) return 0;
  const todos = new Map(
    (
      (
        await driver.query(
          `SELECT t.ref, t.id, p.client_id AS "clientId" FROM todos t JOIN products p ON p.id = t.product_id
            WHERE t.ref IN (SELECT json_array_elements_text($1::json))`,
          [JSON.stringify(refs)],
        )
      ).rows as unknown as ({ ref: string } & SubjectTodo)[]
    ).map((t) => [t.ref, t]),
  );
  const stamps = subjects
    .map((s) => ({ id: Number(s.turn.id), todos: turnTodos(s.refs, todos, s.turn.client_id) }))
    .filter((s) => s.todos.length > 0);
  for (let i = 0; i < stamps.length; i += STAMP_CHUNK) {
    const chunk = stamps.slice(i, i + STAMP_CHUNK);
    const one = chunk.filter((s) => s.todos.length === 1).map((s) => ({ id: s.id, todo: s.todos[0] }));
    const shares = chunk.filter((s) => s.todos.length > 1).flatMap((s) => s.todos.map((todo) => ({ id: s.id, todo, share: 1 / s.todos.length })));
    if (one.length)
      await driver.query(
        `UPDATE spend SET todo_id = x.todo FROM json_to_recordset($1::json) AS x(id bigint, todo text)
          WHERE spend.id = x.id AND spend.todo_id IS NULL`,
        [JSON.stringify(one)],
      );
    if (shares.length)
      await driver.query(
        `INSERT INTO spend_shares (spend_id, todo_id, share)
         SELECT x.id, x.todo, x.share FROM json_to_recordset($1::json) AS x(id bigint, todo text, share float8)
         ON CONFLICT DO NOTHING`,
        [JSON.stringify(shares)],
      );
  }
  return stamps.length;
}
