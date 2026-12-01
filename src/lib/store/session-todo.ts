import { ROUND_JOBS } from "../domain/sessions";

/** The `sessions.mode` values whose spend serves the round the session claimed (`spendsOnRound`), as a SQL list. */
export const ROUND_MODES = ROUND_JOBS.map((j) => `'${j}'`).join(", ");

/**
 * The todo a session spends on, as SQL over a `sessions` row aliased `s`
 * (AFK-1748): a todo's own session's todo, and a Do's Verify's, which sits
 * at product altitude and names its todo through the round it ran
 * (`verifications.session_id`, AFK-1746). Null for every other session.
 *
 * A session tied to no todo can still spend a turn on one: a manager's
 * answer, stamped on the row itself (AFK-1945). `spendTodos` reads the two
 * together, and it is what every reader of a todo's cost goes through.
 */
export function sessionTodo(s: string): string {
  return `(CASE WHEN ${s}.altitude = 'todo' THEN ${s}.attach_id
    WHEN ${sessionVerifyKind(s)} = 'change' THEN (SELECT v.todo_id FROM verifications v WHERE v.session_id = ${s}.id LIMIT 1) END)`;
}

/**
 * Which kind of Verify a session is (AFK-2008), as SQL over a `sessions`
 * row aliased `s`: `roundOfSession`'s twin. The kind its start wrote, or,
 * on a row written without one (a hub's old leader during a rolling update),
 * the table holding the round it claimed. Null for every session that isn't
 * a Verify.
 */
export function sessionVerifyKind(s: string): string {
  return `(CASE WHEN ${s}.mode IN (${ROUND_MODES}) THEN COALESCE(${s}.verify_kind,
    CASE WHEN EXISTS (SELECT 1 FROM range_reviews rr WHERE rr.session_id = ${s}.id) THEN 'range'
      WHEN EXISTS (SELECT 1 FROM plan_verifications pv WHERE pv.session_id = ${s}.id) THEN 'plan'
      WHEN EXISTS (SELECT 1 FROM verifications vv WHERE vv.session_id = ${s}.id) THEN 'change' END) END)`;
}

/** The ids of every session that spends on the todo `todo` names (a SQL expression: a bound `@param` or a column), as a subquery. */
export function sessionsOfTodo(todo: string): string {
  return `(SELECT id FROM sessions WHERE altitude = 'todo' AND attach_id = ${todo}
    UNION ALL SELECT session_id FROM verifications WHERE todo_id = ${todo} AND session_id IS NOT NULL)`;
}

/**
 * The todos one `spend` row aliased `sp` is spent on, with each one's share
 * of it, as a subquery for a `CROSS JOIN LATERAL` beside its `sessions` row
 * aliased `s` (AFK-1945): `(todo_id, share, own)`, always at least one row.
 *
 * The one seam between a row and the todos it serves, so pace, the
 * projection, the Roadmap, Spend and Metrics read a todo's cost alike:
 * - a turn that served several todos carries them in `spend_shares`, in
 *   equal shares;
 * - otherwise the row's own `todo_id`, which a turn that served one todo is
 *   stamped with, as an eval run is;
 * - otherwise the session's own todo (`sessionTodo`), share 1;
 * - otherwise one row with no todo, which is overhead.
 *
 * `own` says the todo is the session's own (a Do's, its Verify's), rather
 * than one a manager's turn served: the Roadmap and the projection show the
 * two apart.
 *
 * A row is unshared where its id is not among `spend_shares`' ids, asked as
 * an uncorrelated `NOT IN`, which Postgres hashes once a statement (AFK-2940).
 * As a correlated `NOT EXISTS` it was planned as a scan of `spend_shares`
 * for every row read: on the board's week of 21,000 rows, about five sixths
 * of the pace's spend read, which held the primary's core. `spend_id` is
 * never null, so the two say the same.
 */
export function spendTodos(sp: string, s: string): string {
  return `(SELECT sh.todo_id, sh.share, false AS own FROM spend_shares sh WHERE sh.spend_id = ${sp}.id
    UNION ALL
    SELECT COALESCE(${sp}.todo_id, o.todo_id), 1::double precision, (${sp}.todo_id IS NULL OR ${sp}.todo_id IS NOT DISTINCT FROM o.todo_id)
      FROM (SELECT ${sessionTodo(s)} AS todo_id) o
     WHERE ${sp}.id NOT IN (SELECT spend_id FROM spend_shares))`;
}

/**
 * The ids of every `spend` row that could be spent on the todo `todo` names
 * (a SQL expression: a bound `@param` or a column), by index, as a
 * subquery: its shares, its stamp, its sessions' rows. A superset, since a
 * session's row may be stamped elsewhere: read the share through
 * `spendTodos`, or use `spendOfTodo`.
 */
export function spendIdsOfTodo(todo: string): string {
  return `(SELECT spend_id FROM spend_shares WHERE todo_id = ${todo}
    UNION SELECT id FROM spend WHERE todo_id = ${todo}
    UNION SELECT id FROM spend WHERE session_id IN ${sessionsOfTodo(todo)})`;
}

/**
 * Every `spend` row spent on the todo `todo` names, with its share of it, as
 * a subquery of `(id, at, usd, own)`: `usd` is the row's cost times the
 * todo's share. What a reader of one todo's cost sums.
 */
export function spendOfTodo(todo: string): string {
  return `(SELECT q.id, q.at, q.cost_usd * x.share AS usd, x.own
    FROM spend q LEFT JOIN sessions qs ON qs.id = q.session_id
    CROSS JOIN LATERAL ${spendTodos("q", "qs")} x
    WHERE q.id IN ${spendIdsOfTodo(todo)} AND x.todo_id = ${todo})`;
}
