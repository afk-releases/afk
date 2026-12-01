import { createHash } from "node:crypto";
import { countClocked, inCountedCall, type PgDb, type Statement } from "./connection";
import { CADENCE_TITLES, EXPLORATIONS_KIND } from "../domain/sessions";
import { toTodoKind, toTodoSize, type TodoFilingPart, type TodoKind, type TodoSize } from "../domain/todos";
import { RESTARTED_MID_TURN } from "./sessions";
import { sessionTodo, spendOfTodo, spendTodos } from "./session-todo";

/** The windows `projectionRecords` reads, ending at `to`. */
export function projectionWindow(to: string): { from: string; since: string; to: string } {
  const t = Date.parse(to);
  const day = 86_400_000;
  return { from: new Date(t - 14 * day).toISOString(), since: new Date(t - 16 * day).toISOString(), to: new Date(t).toISOString() };
}

/** A todo closed *done* in the window, with its first Do's start and what its sessions spent. */
export interface ProjectionDone {
  ref: string;
  inEpic: boolean;
  /** Its size as afk read it (AFK-3407): null where unread, as an ask's or a trust todo's; absent on a record read before. */
  size?: TodoSize | null;
  startedAt: string | null;
  closedAt: string;
  doUsd: number;
  /**
   * Its slot time (AFK-1445, AFK-2471): hours its Do sessions were live
   * before it closed, from their status events, outside its landings in
   * flight, plus its verifications' time. What holds a slot.
   */
  runH: number;
  /** Hours its Dos were live after its last landing that landed, to its close; null where none landed (AFK-2471). */
  wakeH: number | null;
  /**
   * Hours its Dos rested before it closed (AFK-3145), summed: rests that
   * ended in a wake, leaving out one that overlaps its own landing, its
   * Verify or a question card or stuck row of its own in the Inbox, and one
   * an error began. 0 where it never rested; absent on a record read before.
   */
  restH?: number;
  /**
   * Of `restH`, the hours of rests that began at or after its last landing
   * that landed (AFK-11673): what it rested once landed. 0 where it landed
   * and never rested after; null where none landed, as `wakeH` is; absent
   * on a record read before.
   */
  restAfterH?: number | null;
}

/** One product's record the projection's averages are taken from (AFK-1182). */
export interface ProjectionRecord {
  /** Its todos closed done in the 14 days. */
  done: ProjectionDone[];
  /** Question cards and stuck rows naming its todos, over 16 days; `goneAt` null while still there. */
  inboxWaits: { ref: string; kind: "question" | "stuck"; arrivedAt: string; goneAt: string | null }[];
  /** Each todo done in the 14 days, with what managers' turns spent serving it (AFK-1945). */
  filerAnswers: { ref: string; usd: number }[];
  /** Every ask its client's people did, over the 14 days. */
  askStays: { arrivedAt: string; goneAt: string }[];
  /**
   * Each rest of its Dos that ended in a wake in the 14 days, in hours from
   * the session's end to its next start (AFK-1445). A rest whose todo closed
   * before its Do woke never ends in one, so it is not here, nor is one that
   * overlaps one of the Do's own landings in flight, which the schedule
   * places on its own (AFK-2471).
   */
  wakes: number[];
  /**
   * Each of its landings that landed in the 14 days and reached a place
   * since (AFK-3145): hours from its landing to the first install of the
   * board (`target` "install") or delivered delivery to `target` carrying
   * it, by the repo it landed in. Absent on a record read before.
   */
  arrivals?: { target: string; repo: string; h: number }[];
  /**
   * Each occurrence in the 14 days of an event a todo's proof can wait for
   * (AFK-3166): a session of a standing role on the product, a Do started on
   * one of its todos, or a deck assembled, with when it was due. What the
   * schedule times the next occurrence by. Absent on a record read before.
   */
  events?: { event: string; at: string; dueAt: string | null }[];
}

/** One stretch a Do was live, before its todo closed, and when the todo was filed (AFK-1474). */
export interface LiveStretch {
  filedAt: string;
  from: string;
  to: string;
}

/** One todo on a product, open or closed, as Plan's rows read it: the row it is in, an epic's asks, and the done fold (AFK-1446, AFK-3828). */
export interface PlanTodoRow {
  id: string;
  ref: string;
  title: string;
  epicId: string | null;
  creator: "human" | "agent" | null;
  creatorSessionId: string | null;
  /** The part of afk that filed it, where no session did (AFK-3213). */
  filerPart: TodoFilingPart | null;
  /** Its filer is an exploration (a product or client session with no job), which makes it an exploration's row outside an epic. */
  byExploration: boolean;
  state: "open" | "closed";
  outcome: "done" | "wont_do" | null;
  closedAt: string | null;
  hold: "ask" | "trust" | null;
  /** An open hold's arrival in the Inbox: its stay's, else its filing. */
  heldSince: string | null;
  /** Whether an ask carries a click op (AFK-10219), which Plan's row marks as one. */
  clickOp: boolean;
}

/** One todo's spend this week and over the last 24 hours, with what its lane is read from (AFK-1187, AFK-1946). */
export interface PaceSpend {
  todoId: string;
  productId: string;
  epicId: string | null;
  creator: "human" | "agent" | null;
  creatorSessionId: string | null;
  filerPart: TodoFilingPart | null;
  createdAt: string;
  incidentAt: string | null;
  /** Over the last 24 hours (AFK-1946): what spreads starts fairly between products, rolling, so no midnight opens a fresh day. */
  todayUsd: number;
  /** Since the start of London's week: what the incident reserve counts (decision 42). */
  weekUsd: number;
  /** Over the last seven days: what the pace holds against (AFK-3595), and last week's rate and the overhead are read against. */
  sevenDaysUsd?: number;
  /** The last 24 hours' spend by the hour it fell in, keyed by the hour's start: what overhead's last 24 hours are read against. */
  hours?: Record<string, number>;
  /** The last seven days' spend by the hour it fell in, keyed by the hour's start: what the pace's window is seeded with (AFK-3595). */
  weekHours?: Record<string, number>;
  /**
   * The lane its latest Do's start recorded (AFK-2245), for everything spent
   * on it, managers' turns included (AFK-1945); null for a todo whose Do
   * recorded none, which read the lane off the todo's row as it stands.
   */
  lane?: "roadmap" | "upkeep" | "incident" | null;
}

/** One Do started on a todo, with what its lane is read from (AFK-1325), and the lane it recorded where it did (AFK-2245). */
export interface DoStart extends Omit<PaceSpend, "todayUsd" | "weekUsd"> {
  at: string;
}

/**
 * A pace read's row before it is merged: one todo's spend in one hour of
 * the last seven days, its part in the last 24 hours apart (`inDay`), or
 * before them (`hour` null).
 */
type PaceSpendHour = Omit<PaceSpend, "hours" | "weekHours"> & { hour?: string | Date | null; inDay?: boolean | null };

/** An hour bucket's key, whatever the driver handed back. */
function hourKey(h: string | Date): string {
  return new Date(h).toISOString();
}

/** Sum a todo's own spend and its filer's into one row each, or two where its own carries a lane its filer's doesn't, with its hours. */
export function mergePaceSpend(rows: PaceSpendHour[]): PaceSpend[] {
  const out = new Map<string, PaceSpend>();
  for (const { hour, inDay, ...r } of rows) {
    const key = `${r.todoId} ${r.lane ?? ""}`;
    let had = out.get(key);
    const todayUsd = Number(r.todayUsd);
    const weekUsd = Number(r.weekUsd);
    const sevenDaysUsd = Number(r.sevenDaysUsd ?? 0);
    if (had) {
      had.todayUsd += todayUsd;
      had.weekUsd += weekUsd;
      had.sevenDaysUsd = (had.sevenDaysUsd ?? 0) + sevenDaysUsd;
    } else out.set(key, (had = { ...r, todayUsd, weekUsd, sevenDaysUsd, hours: {}, weekHours: {} }));
    if (!hour) continue;
    const k = hourKey(hour);
    if (sevenDaysUsd > 0) had.weekHours![k] = (had.weekHours![k] ?? 0) + sevenDaysUsd;
    if (inDay !== false && todayUsd > 0) had.hours![k] = (had.hours![k] ?? 0) + todayUsd;
  }
  return [...out.values()];
}

/**
 * Everything a product spent (AFK-1946): every session whose product it is,
 * Dos, Verify, roles, passes, explorations and chats, and the classifier,
 * research and eval calls charged to it. The ledger holds model spend
 * alone, so infrastructure is never in it.
 */
export interface PaceTotal {
  productId: string;
  /** The last 24 hours' spend by the hour it fell in, keyed by the hour's start. */
  hours: Record<string, number>;
  /** The last seven days' spend by the hour it fell in, keyed by the hour's start (AFK-3595). */
  weekHours: Record<string, number>;
  /** Over the last seven days. */
  weekUsd: number;
  /**
   * Of the seven days' spend on no todo, what each scheduled kind's sessions
   * spent, by `CADENCE_TITLES`' label, and the explorations', as
   * `EXPLORATIONS_KIND` (AFK-1947).
   */
  cadenceWeekUsd: Record<string, number>;
}

/** One run of a scheduled kind (AFK-1946): a session titled by its wake, and what it spent. */
export interface CadenceRun {
  productId: string;
  label: string;
  /** Which part of the kind's run it is (AFK-1947): a demo's preparation or the demo; a pass's own label. */
  part?: string;
  at: string;
  usd: number;
}



/** An upper bound past any `created_at`, for a read that runs to now. */
const FAR_FUTURE = "infinity";

/** A session's statuses once it has ended, which `doEndsStmt` and `liveDosStmt` both read (AFK-8511). */
const ENDED_SESSION = "'ended', 'error'";

/** How long after a day ends its events are kept in the store, never before (AFK-8736): an event stamped just before the end may commit just after it. */
export const KEPT_DAY_AFTER_MS = 60 * 1000;

/**
 * A row of `session_moves` read as its event was (AFK-5795): live from any
 * status but `ended` or `error`, a `session_ended` never, and an error a
 * status of `error`. A status the payload didn't name reads null, as before.
 */
const MOVE_LIVE = "CASE WHEN m.ended THEN false ELSE m.status NOT IN ('ended', 'error') END";
const MOVE_ERR = "CASE WHEN m.ended THEN false ELSE m.status = 'error' END";

/** A done todo's record from its row, its slot time and wake, and its rests (AFK-3145, AFK-11673). */
function doneRecord(
  r: Omit<ProjectionDone, "runH" | "wakeH">,
  run: { runH: number; wakeH: number | null } | undefined,
  rest: { h: number; afterH: number | null } | undefined,
): ProjectionDone {
  const wakeH = run?.wakeH ?? null;
  // Landed, as its wake says, it rested what began after that landing, 0 where it never rested.
  const restAfterH = wakeH === null ? null : (rest?.afterH ?? 0);
  return { ...r, size: toTodoSize(r.size), doUsd: Number(r.doUsd), runH: run?.runH ?? 0, wakeH, restH: rest?.h ?? 0, restAfterH };
}

export function makeMeasures(db: PgDb) {
  /* ---- the Metrics screen's *Without you* (AFK-500) ---- */

  // Every read below seeks `idx_events_type_at` by one event type and a time
  // window (AFK-505, ADR 0048), then joins `sessions` and `todos` by primary
  // key. A Do session is a `do` row at todo altitude, and its product is its
  // todo's. `#>>` only ever runs on the rows the seek returned.
  const DO_JOIN = `
    JOIN sessions s ON s.id = e.session_id AND s.mode = 'do' AND s.altitude = 'todo'
    JOIN todos t ON t.id = s.attach_id`;

  // A Do's end, as one row per end: a `status` of `ended` or `error`, which a
  // live session writes as it stops, or what the boot sweep writes for one
  // that died with the platform (`reconcileDeadSessions`): `session_ended`
  // for an idle row, the `RESTARTED_MID_TURN` error for a mid-turn one. Not
  // `session_ended` alone, which only an End press, the finish hold, a close
  // by someone else (AFK-804) and the sweep write (AFK-500, settled with
  // AFK-495). Three seeks, one per type.
  const ENDS = `
    SELECT e.session_id, e.created_at AS at,
           CASE e.payload #>> '{status}' WHEN 'error' THEN 'error' ELSE 'ended' END AS status
    FROM session_events e
    WHERE e.type = 'status' AND e.created_at >= @from AND e.created_at < @to
      AND e.payload #>> '{status}' IN ('ended', 'error')
    UNION ALL
    SELECT e.session_id, e.created_at, 'ended'
    FROM session_events e
    WHERE e.type = 'session_ended' AND e.created_at >= @from AND e.created_at < @to
    UNION ALL
    SELECT e.session_id, e.created_at, 'error'
    FROM session_events e
    WHERE e.type = 'error' AND e.created_at >= @from AND e.created_at < @to
      AND e.payload #>> '{message}' = @restarted`;

  // `DISTINCT ON` keeps each session's latest end, so `status` is the last
  // end's. A session live now has not ended, whatever it did before.
  // `ENDED_SESSION` decides that for this and for `liveDosStmt` alike, so a
  // keep of finished days' ends drops exactly the sessions this leaves out.
  const doEndsStmt = db.prepare(`
    SELECT DISTINCT ON (x.session_id)
           x.session_id AS "sessionId", s.attach_id AS "todoId", t.product_id AS "productId",
           s.created_at AS "createdAt", x.at AS "endedAt", x.status AS status
    FROM (${ENDS}) x
    JOIN sessions s ON s.id = x.session_id AND s.mode = 'do' AND s.altitude = 'todo'
    JOIN todos t ON t.id = s.attach_id
    WHERE s.status IN (${ENDED_SESSION})
    ORDER BY x.session_id, x.at DESC
  `);

  /**
   * Every Do session whose last end is at or after `from`, with when it
   * started, so a caller can ask for its events since then.
   */
  async function doEndsSince(from: string): Promise<DoEnd[]> {
    return (await doEndsStmt.all({ from, to: FAR_FUTURE, restarted: RESTARTED_MID_TURN })) as DoEnd[];
  }

  /**
   * The same, over ends in `[from, to)` only: each session's last end in
   * the range, which Metrics' keep merges with the ends after it (AFK-1989).
   */
  async function doEndsBetween(from: string, to: string): Promise<DoEnd[]> {
    return (await doEndsStmt.all({ from, to, restarted: RESTARTED_MID_TURN })) as DoEnd[];
  }

  // What each type's row needs out of its payload, and nothing else.
  const DO_EVENT_FIELDS: Record<DoEventType, string> = {
    status: "",
    user_input: `NULL AS status`,
    permission_request: `e.payload #>> '{requestId}' AS "requestId",
      e.payload #>> '{toolName}' AS "toolName",
      e.payload #>> '{input,questions,0,question}' AS question,
      CASE WHEN e.payload #> '{input,questions}' IS NULL THEN NULL
        WHEN json_typeof(e.payload #> '{input,questions}') = 'array'
        THEN json_array_length(e.payload #> '{input,questions}') ELSE 0 END AS questions`,
    permission_resolved: `e.payload #>> '{requestId}' AS "requestId"`,
    rest: `e.payload #>> '{state}' AS state, e.payload #>> '{said}' AS said,
      (e.payload #>> '{realTasks}')::numeric AS "realTasks", e.payload #>> '{line}' AS line,
      e.payload #>> '{ceiling}' AS ceiling`,
    origin_answered: `NULL AS status`,
  };
  const doEventStmts = Object.fromEntries(
    DO_EVENT_TYPES.map((type) => [
      type,
      // `status` reads every end the way `doEndsSince` does, as an `ended` or
      // `error` status, beside the live session's other status moves.
      type === "status"
        ? db.prepare(`
            SELECT x.session_id AS "sessionId", s.attach_id AS "todoId", t.product_id AS "productId",
                   'status' AS type, x.at AS at, x.status AS status
            FROM (
              ${ENDS}
              UNION ALL
              SELECT e.session_id, e.created_at, e.payload #>> '{status}'
              FROM session_events e
              WHERE e.type = 'status' AND e.created_at >= @from AND e.created_at < @to
                AND e.payload #>> '{status}' NOT IN ('ended', 'error')
            ) x
            JOIN sessions s ON s.id = x.session_id AND s.mode = 'do' AND s.altitude = 'todo'
            JOIN todos t ON t.id = s.attach_id
          `)
        : db.prepare(`
            SELECT e.session_id AS "sessionId", s.attach_id AS "todoId", t.product_id AS "productId",
                   e.type AS type, e.created_at AS at, ${DO_EVENT_FIELDS[type]}
            FROM session_events e ${DO_JOIN}
            WHERE e.type = '${type}' AND e.created_at >= @from AND e.created_at < @to
          `),
    ]),
  ) as Record<DoEventType, Statement>;

  /**
   * The Do sessions' events of `types` in `[from, to)`, oldest first: one
   * seek per type, never a read of any one session's whole log, which is
   * almost all `sdk` stream rows (AFK-497).
   */
  async function doEventsBetween(types: readonly DoEventType[], from: string, to: string): Promise<DoEvent[]> {
    const rows: DoEvent[] = [];
    for (const type of types) {
      rows.push(
        ...((await doEventStmts[type].all(
          type === "status" ? { from, to, restarted: RESTARTED_MID_TURN } : { from, to },
        )) as DoEvent[]),
      );
    }
    return rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  }

  // Every type's fields side by side, null where a type carries none, so the
  // types read by session go in one statement: each row's fields are what
  // `DO_EVENT_FIELDS` gives its type, and its ends read as `ENDS` reads them.
  const doEventsOfTodosStmt = db.prepare(`
    WITH td AS (
      SELECT x ->> 'id' AS id, (x ->> 'from')::timestamptz AS f, (x ->> 'to')::timestamptz AS t
      FROM json_array_elements(@todos::json) AS x
    ),
    ds AS (
      SELECT s.id, s.attach_id AS todo_id, t.product_id, td.f, td.t
      FROM td JOIN sessions s ON s.altitude = 'todo' AND s.mode = 'do' AND s.attach_id = td.id
      JOIN todos t ON t.id = s.attach_id
    )
    SELECT ds.id AS "sessionId", ds.todo_id AS "todoId", ds.product_id AS "productId",
      CASE WHEN e.type IN ('status', 'session_ended', 'error') THEN 'status' ELSE e.type END AS type,
      e.created_at AS at,
      CASE e.type
        WHEN 'status' THEN CASE WHEN e.payload #>> '{status}' IN ('ended', 'error')
          THEN CASE e.payload #>> '{status}' WHEN 'error' THEN 'error' ELSE 'ended' END
          ELSE e.payload #>> '{status}' END
        WHEN 'session_ended' THEN 'ended'
        WHEN 'error' THEN 'error'
      END AS status,
      CASE WHEN e.type IN ('permission_request', 'permission_resolved') THEN e.payload #>> '{requestId}' END AS "requestId",
      CASE WHEN e.type = 'permission_request' THEN e.payload #>> '{toolName}' END AS "toolName",
      CASE WHEN e.type = 'permission_request' THEN e.payload #>> '{input,questions,0,question}' END AS question,
      CASE WHEN e.type <> 'permission_request' OR e.payload #> '{input,questions}' IS NULL THEN NULL
        WHEN json_typeof(e.payload #> '{input,questions}') = 'array'
        THEN json_array_length(e.payload #> '{input,questions}') ELSE 0 END AS questions,
      CASE WHEN e.type = 'rest' THEN e.payload #>> '{state}' END AS state,
      CASE WHEN e.type = 'rest' THEN e.payload #>> '{said}' END AS said,
      CASE WHEN e.type = 'rest' THEN (e.payload #>> '{realTasks}')::numeric END AS "realTasks",
      CASE WHEN e.type = 'rest' THEN e.payload #>> '{line}' END AS line,
      CASE WHEN e.type = 'rest' THEN e.payload #>> '{ceiling}' END AS ceiling
    FROM ds JOIN session_events e ON e.session_id = ds.id
      AND e.type IN ('status', 'session_ended', 'error', ${DO_EVENT_TYPES.filter((t) => t !== "status").map((t) => `'${t}'`).join(", ")})
      AND e.created_at >= ds.f AND e.created_at <= ds.t
    WHERE e.type <> 'error' OR e.payload #>> '{message}' = @restarted
    ORDER BY e.created_at
  `);

  /**
   * The Do sessions' events on these todos, each todo's from `from` to `to`
   * inclusive, oldest first, in one statement whatever the number of todos
   * (AFK-2376): the rows `doEventsBetween` gives, read by session through
   * `idx_events_session_type` rather than by time, since a todo done this
   * week may have started its first Do weeks before.
   */
  async function doEventsOfTodos(todos: readonly { id: string; from: string; to: string }[]): Promise<DoEvent[]> {
    if (todos.length === 0) return [];
    return (await doEventsOfTodosStmt.all({ todos: JSON.stringify(todos), restarted: RESTARTED_MID_TURN })) as DoEvent[];
  }

  // The Do sessions not ended now: `sessions` alone, never the event log.
  const liveDosStmt = db.prepare(`
    SELECT id FROM sessions WHERE mode = 'do' AND altitude = 'todo' AND status NOT IN (${ENDED_SESSION})
  `);

  /**
   * The Do sessions live now, which `doEndsSince` leaves out whatever they
   * ended before: a keep of finished days' ends drops them too (AFK-8511).
   */
  async function liveDoSessionIds(): Promise<string[]> {
    return ((await liveDosStmt.all()) as { id: string }[]).map((r) => r.id);
  }

  /* ---- finished days, kept in the store (AFK-8736) ---- */

  // A finished day's Do ends and Do events, each read once from the event
  // log and kept in `kept_event_days`, so a new process never reads a
  // finished day from session_events again: at the board's size the six
  // weeks every new leader read at boot were some 185,000 pages. A kept row
  // holds nothing that can change after its day, so these reads leave out
  // what `doEndsBetween` and `doEventsBetween` read that can: a session's
  // status now, which `keptWeekly` reads live (`liveDoSessionIds`), and its
  // todo's product, which `keptDayStmt` joins as it reads the row.
  const DO_SESSION = `JOIN sessions s ON s.id = x.session_id AND s.mode = 'do' AND s.altitude = 'todo'`;
  const dayEndsSql = `
    SELECT DISTINCT ON (x.session_id)
           x.session_id AS "sessionId", s.attach_id AS "todoId",
           s.created_at AS "createdAt", x.at AS "endedAt", x.status AS status
    FROM (${ENDS}) x
    ${DO_SESSION}
    ORDER BY x.session_id, x.at DESC
  `;
  const dayEventSqls = Object.fromEntries(
    DO_EVENT_TYPES.map((type) => [
      type,
      type === "status"
        ? `
            SELECT x.session_id AS "sessionId", s.attach_id AS "todoId", 'status' AS type, x.at AS at, x.status AS status
            FROM (
              ${ENDS}
              UNION ALL
              SELECT e.session_id, e.created_at, e.payload #>> '{status}'
              FROM session_events e
              WHERE e.type = 'status' AND e.created_at >= @from AND e.created_at < @to
                AND e.payload #>> '{status}' NOT IN ('ended', 'error')
            ) x
            ${DO_SESSION}
            ORDER BY x.at
          `
        : `
            SELECT e.session_id AS "sessionId", s.attach_id AS "todoId", e.type AS type, e.created_at AS at, ${DO_EVENT_FIELDS[type]}
            FROM session_events e
            JOIN sessions s ON s.id = e.session_id AND s.mode = 'do' AND s.altitude = 'todo'
            WHERE e.type = '${type}' AND e.created_at >= @from AND e.created_at < @to
            ORDER BY e.created_at
          `,
    ]),
  ) as Record<DoEventType, string>;
  const dayEndsStmt = db.prepare(dayEndsSql);
  const dayEventStmts = Object.fromEntries(DO_EVENT_TYPES.map((type) => [type, db.prepare(dayEventSqls[type])])) as Record<DoEventType, Statement>;
  // The kept day, its rows in the order they were read, each with its todo's
  // product now; a row whose todo is gone drops, as the event reads' join drops it.
  const keptDayStmt = db.prepare(`
    WITH k AS (
      SELECT rows FROM kept_event_days
      WHERE name = @name AND day = @from::timestamptz AND day_end = @to::timestamptz AND read_by = @by
    )
    SELECT EXISTS (SELECT 1 FROM k) AS has,
      (SELECT coalesce(json_agg(x.r::jsonb || jsonb_build_object('productId', t.product_id) ORDER BY x.n), '[]'::json)
         FROM k CROSS JOIN LATERAL json_array_elements(k.rows) WITH ORDINALITY AS x(r, n)
         JOIN todos t ON t.id = x.r ->> 'todoId') AS rows
  `);
  const keepDayStmt = db.prepare(`
    INSERT INTO kept_event_days (name, day, day_end, read_by, rows)
    VALUES (@name, @from::timestamptz, @to::timestamptz, @by, @rows::json)
    ON CONFLICT DO NOTHING
  `);
  const readBy = (sql: string) => createHash("sha256").update(sql).digest("hex").slice(0, 16);
  const dayReads = { store: 0, events: 0 };

  /**
   * `[from, to)`'s rows, a finished day's: from `kept_event_days` where a
   * statement of this text kept them, else read from the event log, kept,
   * and read back as a later process will read them. A day that ended less
   * than `KEPT_DAY_AFTER_MS` ago, or hasn't ended, is read live and kept
   * nowhere, since an event stamped just before its end may still commit.
   */
  async function keptDay<T>(name: string, from: string, to: string, sql: string, read: () => Promise<unknown[]>, live: () => Promise<T[]>): Promise<T[]> {
    if (Date.parse(to) > Date.now() - KEPT_DAY_AFTER_MS) return await live();
    const key = { name, from, to, by: readBy(sql) };
    const had = (await keptDayStmt.get(key)) as { has: boolean; rows: string };
    if (had.has) {
      dayReads.store++;
      return JSON.parse(had.rows) as T[];
    }
    // A suite counting statements measures the read, never the keep: a day not kept yet is read live, one statement past a kept day's, which the day's turn sets (AFK-9248).
    if (inCountedCall()) {
      countClocked();
      return await live();
    }
    dayReads.events++;
    await keepDayStmt.run({ ...key, rows: JSON.stringify(await read()) });
    return JSON.parse(((await keptDayStmt.get(key)) as { rows: string }).rows) as T[];
  }

  /** `doEndsBetween` over a finished day, kept: each Do's last end in it, whatever its status now, which the caller reads live. */
  async function doEndsOfDay(from: string, to: string): Promise<DoEnd[]> {
    return keptDay("ends", from, to, dayEndsSql, () => dayEndsStmt.all({ from, to, restarted: RESTARTED_MID_TURN }), () => doEndsBetween(from, to));
  }

  /** `doEventsBetween` of one type over a finished day, kept. */
  async function doEventsOfDay(type: DoEventType, from: string, to: string): Promise<DoEvent[]> {
    const params = type === "status" ? { from, to, restarted: RESTARTED_MID_TURN } : { from, to };
    return keptDay(`events ${type}`, from, to, dayEventSqls[type], () => dayEventStmts[type].all(params), () => doEventsBetween([type], from, to));
  }

  /** How many finished days this process has read from the store and from the event log, since it started: what the boot's log lines count. */
  function keptDayReads(): { store: number; events: number } {
    return { ...dayReads };
  }

  // `sessions` is a few thousand rows, and this is the stepper's floor, not a
  // read of the event log.
  const firstDoStmt = db.prepare(`SELECT min(created_at) AS at FROM sessions WHERE mode = 'do'`);

  /** When the first Do session started, or null on a board that has had none. */
  async function firstDoAt(): Promise<string | null> {
    return ((await firstDoStmt.get()) as { at: string | null }).at;
  }

  // One type through `idx_events_type_at`, from any session that asked: a
  // Do's or a Chat's product through its todo, a session above a todo's
  // through its own row.
  const handEventsStmt = db.prepare(`
    SELECT e.type AS type, e.created_at AS at,
           e.payload #>> '{wall}' AS wall,
           COALESCE(t.product_id, CASE WHEN s.altitude = 'product' THEN s.attach_id END) AS "productId"
    FROM session_events e
    JOIN sessions s ON s.id = e.session_id
    LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
    WHERE e.type = 'hand_put' AND e.created_at >= @from AND e.created_at < @to
    ORDER BY e.created_at, e.seq
  `);

  /**
   * The hand-overs put to the user in `[from, to)` (AFK-566): *Asks*'
   * hand-overs row. A row whose session has
   * no product to place it on is dropped.
   */
  async function handEventsBetween(from: string, to: string): Promise<HandEvent[]> {
    return ((await handEventsStmt.all({ from, to })) as HandEvent[]).filter((r) => r.productId !== null);
  }

  /* ---- the Metrics screen's *Flow* and *Unit cost* (AFK-501, AFK-502) ---- */

  // `todos` is a few thousand rows and no event log, so the plan's rule about
  // `session_events` has nothing to say here.
  const doneTodosStmt = db.prepare(`
    SELECT id, product_id AS "productId", kind, created_at AS "createdAt", closed_at AS "closedAt"
    FROM todos
    WHERE state = 'closed' AND outcome = 'done' AND closed_at >= @from AND closed_at < @to
  `);

  /**
   * The todos closed *done* in `[from, to)`: the one set *Flow*'s closed and
   * lead time and *Unit cost*'s cost per done todo are each read over, so
   * the two sections cannot disagree on what was done in a week.
   */
  async function doneTodosBetween(from: string, to: string): Promise<DoneTodo[]> {
    return ((await doneTodosStmt.all({ from, to })) as (Omit<DoneTodo, "kind"> & { kind: string | null })[]).map((t) => ({ ...t, kind: toTodoKind(t.kind) }));
  }

  // *Flow*'s other reads. `sessions` is a few thousand rows too.
  const filedStmt = db.prepare(`
    SELECT product_id AS "productId", created_at AS "createdAt"
    FROM todos WHERE created_at >= @from AND created_at < @to
  `);
  const wontDoStmt = db.prepare(`
    SELECT product_id AS "productId", closed_at AS "closedAt"
    FROM todos WHERE outcome = 'wont_do' AND closed_at >= @from AND closed_at < @to
  `);
  // Seeks `idx_sessions_attach` once per todo named.
  const firstDoForStmt = db.prepare(`
    SELECT s.attach_id AS "todoId", min(s.created_at) AS at
    FROM sessions s
    WHERE s.altitude = 'todo' AND s.attach_id = ANY(ARRAY(SELECT json_array_elements_text(@ids::json))) AND s.mode = 'do'
    GROUP BY s.attach_id
  `);
  const openStmt = db.prepare(`SELECT count(*) AS n FROM todos WHERE state = 'open'`);
  const openInStmt = db.prepare(`SELECT count(*) AS n FROM todos WHERE state = 'open' AND product_id = ?`);

  /** The todos filed in `[from, to)`, every product's. */
  async function filedTodosBetween(from: string, to: string): Promise<{ productId: string; createdAt: string }[]> {
    return (await filedStmt.all({ from, to })) as { productId: string; createdAt: string }[];
  }

  /** The todos closed *won't do* in `[from, to)`, every product's. */
  async function wontDoTodosBetween(from: string, to: string): Promise<{ productId: string; closedAt: string }[]> {
    return (await wontDoStmt.all({ from, to })) as { productId: string; closedAt: string }[];
  }

  /** When each of `todoIds` had its first Do session; a todo that never had one is absent. */
  async function firstDoAtFor(todoIds: readonly string[]): Promise<Map<string, string>> {
    if (todoIds.length === 0) return new Map();
    const rows = (await firstDoForStmt.all({ ids: JSON.stringify(todoIds) })) as { todoId: string; at: string }[];
    return new Map(rows.map((r) => [r.todoId, r.at]));
  }

  /** The todos open now, on one product or across them all. */
  async function openTodoCount(productId: string | null = null): Promise<number> {
    return ((await (productId ? openInStmt.get(productId) : openStmt.get())) as { n: number }).n;
  }

  /* ---- the projection's record (AFK-1182) ---- */

  // Each read is bounded by a window ending at `to`, so the record reads as
  // it stood then: the 14 days the averages roll over, and two more for the
  // Inbox stays and routed questions of todos that closed early in it.
  const projDoneStmt = db.prepare(`
    SELECT t.product_id AS "productId", t.ref AS ref, (t.epic_id IS NOT NULL) AS "inEpic", t.size AS size, t.closed_at AS "closedAt",
      (SELECT min(s.created_at) FROM sessions s
        WHERE s.altitude = 'todo' AND s.attach_id = t.id AND s.mode = 'do') AS "startedAt",
      (SELECT coalesce(sum(sp.usd), 0) FROM ${spendOfTodo("t.id")} sp
        WHERE sp.own AND sp.at < @to) AS "doUsd"
    FROM todos t
    WHERE t.product_id = ANY(ARRAY(SELECT json_array_elements_text(@products::json))) AND t.state = 'closed' AND t.outcome = 'done'
      AND t.closed_at >= @from AND t.closed_at < @to
  `);
  // A question card or a stuck row names its todo by ref in the row it showed.
  const projWaitsStmt = db.prepare(`
    SELECT t.product_id AS "productId", x.ref AS ref, x.kind AS kind, x.arrived_at AS "arrivedAt", x.gone_at AS "goneAt"
    FROM (
      SELECT row::json ->> 'ref' AS ref, row::json ->> 'kind' AS kind, arrived_at, gone_at
      FROM inbox_stays
      WHERE arrived_at >= @since AND arrived_at < @to AND (key LIKE 'questions:%' OR key LIKE 'stuck:%')
    ) x
    JOIN todos t ON t.ref = x.ref AND t.product_id = ANY(ARRAY(SELECT json_array_elements_text(@products::json)))
    WHERE x.kind IN ('question', 'stuck')
  `);
  // What managers' turns spent on each todo done in the window (AFK-1945):
  // the turns stamped with it, its share of those that served several.
  const projFilerStmt = db.prepare(`
    SELECT t.product_id AS "productId", t.ref AS ref,
      (SELECT coalesce(sum(sp.usd), 0) FROM ${spendOfTodo("t.id")} sp
        WHERE NOT sp.own AND sp.at < @to) AS usd
    FROM todos t
    WHERE t.product_id IN (SELECT json_array_elements_text(@products::json)) AND t.state = 'closed' AND t.outcome = 'done'
      AND t.closed_at >= @from AND t.closed_at < @to
  `);
  // An ask's row is keyed by its todo's id; its stay is the client's people's,
  // so it is in the record of each of these products that client owns.
  const projAsksStmt = db.prepare(`
    SELECT q.id AS "productId", s.arrived_at AS "arrivedAt", s.gone_at AS "goneAt"
    FROM inbox_stays s
    JOIN todos t ON t.id::text = substr(s.key, 5)
    JOIN products p ON p.id = t.product_id
    JOIN products q ON q.client_id = p.client_id AND q.id = ANY(ARRAY(SELECT json_array_elements_text(@products::json)))
    WHERE s.key LIKE 'ask:%' AND s.gone_at IS NOT NULL AND s.arrived_at >= @from AND s.gone_at < @to
  `);
  // A Do session's live stretches and its rests (AFK-1445), from its status
  // moves: live from any status but `ended` or `error` until the next of
  // those, or a `session_ended` the boot sweep wrote for one that died. Read
  // from `session_moves` by `idx_session_moves_at` (AFK-5795): one narrow
  // row a move, where the `status` rows of `session_events` lay a heap page
  // each among every transcript. Only what came before its todo closed
  // counts: a Do woken afterwards to answer a peer is not at work.
  const PROJ_MOVES = `
    WITH ev AS (
      SELECT x.session_id, x.product, x.todo, x.closed, x.at, x.live, x.err,
        lag(x.live) OVER (PARTITION BY x.session_id ORDER BY x.at, x.seq) AS was
      FROM (
        SELECT m.session_id, t.product_id AS product, s.attach_id AS todo, t.closed_at AS closed, m.at, m.seq,
          ${MOVE_LIVE} AS live, ${MOVE_ERR} AS err
        FROM session_moves m
        JOIN sessions s ON s.id = m.session_id AND s.mode = 'do' AND s.altitude = 'todo'
        JOIN todos t ON t.id = s.attach_id AND t.product_id IN (SELECT json_array_elements_text(@products::json))
        WHERE m.at >= @since AND m.at < @to
      ) x
    ), moves AS (
      SELECT session_id, product, todo, closed, at, live, err, lead(at) OVER (PARTITION BY session_id ORDER BY at) AS nxt
      FROM ev WHERE was IS NULL OR live <> was
    )`;
  // Slot time (AFK-2471): each done todo's live stretches, less their
  // overlap with its landings in flight (those a session made on its ref and
  // product, `created_at` to `ended_at`, merged where two overlap), plus its
  // verifications from `created_at` to `ended_at` or its close. A Do held
  // its `land` call live before AFK-2290 and sleeps through it since, so
  // this reads alike either side of that install. The wake is the live time
  // after its last landing that landed. All of it in SQL, so no event
  // crosses to the server.
  const projRunsStmt = db.prepare(`${PROJ_MOVES}, done AS (
      SELECT t.id, t.product_id AS product, t.ref, t.closed_at AS closed FROM todos t
      WHERE t.product_id IN (SELECT json_array_elements_text(@products::json)) AND t.state = 'closed' AND t.outcome = 'done' AND t.closed_at >= @from AND t.closed_at < @to
    ), live AS (
      SELECT d.id AS todo, m.at AS a, least(m.nxt, d.closed) AS b
      FROM moves m JOIN done d ON d.id = m.todo
      WHERE m.live AND m.nxt IS NOT NULL AND m.at < d.closed
    ), lands AS (
      SELECT d.id AS todo, l.created_at AS a, least(coalesce(l.ended_at, d.closed), d.closed) AS b,
        CASE WHEN l.state = 'landed' THEN l.ended_at END AS landed
      FROM landings l JOIN done d ON l.ref = d.ref
      WHERE l.product_id = d.product AND l.session_id IS NOT NULL AND l.created_at < d.closed
    ), marked AS (
      SELECT todo, a, b, CASE WHEN a <= max(b) OVER (PARTITION BY todo ORDER BY a, b ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
        THEN 0 ELSE 1 END AS starts
      FROM lands
    ), grouped AS (
      SELECT todo, a, b, sum(starts) OVER (PARTITION BY todo ORDER BY a, b) AS g FROM marked
    ), merged AS (
      SELECT todo, min(a) AS a, max(b) AS b FROM grouped GROUP BY todo, g
    ), last_landed AS (
      SELECT todo, max(landed) AS at FROM lands WHERE landed IS NOT NULL GROUP BY todo
    ), lived AS (
      SELECT todo, sum(extract(epoch FROM b - a)) AS s FROM live GROUP BY todo
    ), landing AS (
      SELECT lv.todo, sum(extract(epoch FROM least(lv.b, mg.b) - greatest(lv.a, mg.a))) AS s
      FROM live lv JOIN merged mg ON mg.todo = lv.todo AND mg.a < lv.b AND lv.a < mg.b
      GROUP BY lv.todo
    ), verify AS (
      SELECT d.id AS todo, sum(extract(epoch FROM least(coalesce(v.ended_at, d.closed), d.closed) - v.created_at)) AS s
      FROM verifications v JOIN done d ON d.id = v.todo_id
      WHERE v.created_at < d.closed
      GROUP BY d.id
    ), woke AS (
      SELECT ll.todo, coalesce(sum(extract(epoch FROM lv.b - greatest(lv.a, ll.at))), 0) AS s
      FROM last_landed ll LEFT JOIN live lv ON lv.todo = ll.todo AND lv.b > ll.at
      GROUP BY ll.todo
    )
    SELECT d.product AS "productId", d.ref AS ref,
      (lv.s - coalesce(ld.s, 0) + coalesce(vf.s, 0)) / 3600 AS "runH",
      wk.s / 3600 AS "wakeH"
    FROM lived lv JOIN done d ON d.id = lv.todo
    LEFT JOIN landing ld ON ld.todo = lv.todo
    LEFT JOIN verify vf ON vf.todo = lv.todo
    LEFT JOIN woke wk ON wk.todo = lv.todo
  `);
  // A rest that overlaps one of the Do's own landings in flight is its sleep
  // through that landing, which the schedule places on its own (AFK-2471).
  const projWakesStmt = db.prepare(`${PROJ_MOVES}
    SELECT m.product AS "productId", extract(epoch FROM m.nxt - m.at) / 3600 AS h
    FROM moves m
    WHERE NOT m.live AND m.nxt IS NOT NULL AND m.nxt >= @from AND (m.closed IS NULL OR m.nxt < m.closed)
      AND NOT EXISTS (
        SELECT 1 FROM landings l
        WHERE l.session_id = m.session_id AND l.product_id = m.product
          AND l.created_at < m.nxt AND coalesce(l.ended_at, @to::timestamptz) > m.at
      )
  `);
  // Each done todo's rests (AFK-3145), summed: a rest that ended in a wake
  // before its close, not one an error began, and not one that overlaps its
  // own landing in flight, its Verify, or a question card or stuck row of its
  // own in the Inbox, which is waiting on you and measured from the stays.
  // Beside it, those that began at or after its last landing that landed
  // (AFK-11673), as the wake is measured; null where none landed.
  const projRestsStmt = db.prepare(`${PROJ_MOVES}, done AS (
      SELECT t.id, t.product_id AS product, t.ref, t.closed_at AS closed FROM todos t
      WHERE t.product_id IN (SELECT json_array_elements_text(@products::json)) AND t.state = 'closed' AND t.outcome = 'done' AND t.closed_at >= @from AND t.closed_at < @to
    ), last_landed AS (
      SELECT d.id AS todo, max(l.ended_at) AS at
      FROM landings l JOIN done d ON l.ref = d.ref
      WHERE l.product_id = d.product AND l.session_id IS NOT NULL AND l.state = 'landed' AND l.created_at < d.closed
      GROUP BY d.id
    ), rests AS (
      SELECT m.session_id, m.product, m.at, m.nxt, d.id AS todo, d.ref, d.closed
      FROM moves m JOIN done d ON d.id = m.todo
      WHERE NOT m.live AND NOT m.err AND m.nxt IS NOT NULL AND m.nxt < d.closed
    ), stays AS (
      SELECT row::json ->> 'ref' AS ref, arrived_at, gone_at
      FROM inbox_stays
      WHERE arrived_at >= @since AND arrived_at < @to AND (key LIKE 'questions:%' OR key LIKE 'stuck:%') AND row::json ->> 'kind' IN ('question', 'stuck')
    )
    SELECT r.product AS "productId", r.ref, sum(extract(epoch FROM r.nxt - r.at)) / 3600 AS h,
      CASE WHEN max(ll.at) IS NOT NULL THEN coalesce(sum(extract(epoch FROM r.nxt - r.at)) FILTER (WHERE r.at >= ll.at), 0) / 3600 END AS "afterH"
    FROM rests r LEFT JOIN last_landed ll ON ll.todo = r.todo
    WHERE NOT EXISTS (
        SELECT 1 FROM landings l
        WHERE l.session_id = r.session_id AND l.product_id = r.product
          AND l.created_at < r.nxt AND coalesce(l.ended_at, @to::timestamptz) > r.at
      )
      AND NOT EXISTS (SELECT 1 FROM verifications v WHERE v.todo_id = r.todo AND v.created_at < r.nxt AND coalesce(v.ended_at, r.closed) > r.at)
      AND NOT EXISTS (SELECT 1 FROM stays s WHERE s.ref = r.ref AND s.arrived_at < r.nxt AND coalesce(s.gone_at, @to::timestamptz) > r.at)
    GROUP BY r.product, r.ref
  `);
  // Each landing that landed in the 14 days to its first arrival (AFK-3145):
  // an install of the board, or a delivered delivery to a target, carrying
  // it. Main is linear, so a version, matched to the landing that landed its
  // commit, carries every landing in that repo landed no later, and no git
  // is asked. Only landings since a place's first arrival in the 30 days
  // count, so a place newly recorded doesn't read its whole past as a wait.
  const projArrivalsStmt = db.prepare(`
    WITH l AS (
      SELECT product_id, repo_name, landed_sha, ended_at FROM landings
      WHERE state = 'landed' AND landed_sha IS NOT NULL AND ended_at >= @to::timestamptz - interval '30 days' AND ended_at < @to
    ), arrivals AS (
      SELECT 'install' AS target, l.product_id, l.repo_name, l.ended_at AS carried, i.first_booted_at AS at
      FROM installs i JOIN l ON l.landed_sha LIKE i.version || '%'
      WHERE i.first_booted_at < @to AND length(i.version) >= 7
      UNION ALL
      SELECT d.target, d.product_id, l.repo_name, l.ended_at, coalesce(d.finished_at, d.created_at)
      FROM deliveries d JOIN l ON l.product_id = d.product_id AND l.landed_sha LIKE d.version || '%'
      WHERE d.state = 'delivered' AND coalesce(d.finished_at, d.created_at) < @to AND length(d.version) >= 7
    ), firsts AS (
      SELECT target, product_id, repo_name, min(at) AS at FROM arrivals GROUP BY target, product_id, repo_name
    )
    SELECT x.product_id AS "productId", f.target, x.repo_name AS repo,
      extract(epoch FROM min(a.at) - x.ended_at) / 3600 AS h
    FROM l x
    JOIN firsts f ON f.product_id = x.product_id AND f.repo_name = x.repo_name AND x.ended_at >= f.at
    JOIN arrivals a ON a.target = f.target AND a.product_id = x.product_id AND a.repo_name = x.repo_name
      AND a.carried >= x.ended_at AND a.at >= x.ended_at
    WHERE x.product_id IN (SELECT json_array_elements_text(@products::json)) AND x.ended_at >= @from
    GROUP BY x.product_id, f.target, x.repo_name, x.landed_sha, x.ended_at
  `);
  // Each occurrence of an event a proof can wait for (AFK-3166): a standing
  // role's session on the product, a Do's start on one of its todos, and a
  // deck assembled, with when it was due.
  const projEventsStmt = db.prepare(`
    SELECT s.attach_id AS "productId", replace(s.mode, '_', '-') AS event, s.created_at AS at, NULL::timestamptz AS "dueAt"
    FROM sessions s
    WHERE s.altitude = 'product' AND s.mode IN ('tech_lead', 'ux_manager', 'security_lead', 'ops_manager', 'delivery_lead', 'architect')
      AND s.attach_id IN (SELECT json_array_elements_text(@products::json)) AND s.created_at >= @from AND s.created_at < @to
    UNION ALL
    SELECT t.product_id, 'do', s.created_at, NULL
    FROM sessions s JOIN todos t ON t.id = s.attach_id
    WHERE s.altitude = 'todo' AND s.mode = 'do'
      AND t.product_id IN (SELECT json_array_elements_text(@products::json)) AND s.created_at >= @from AND s.created_at < @to
    UNION ALL
    SELECT d.product_id, 'deck', d.assembled_at, d.due_at
    FROM demo_decks d
    WHERE d.product_id IN (SELECT json_array_elements_text(@products::json)) AND d.assembled_at >= @from AND d.assembled_at < @to
    ORDER BY 3
  `);
  /**
   * What the projection's averages are read from: each product's record over
   * the 14 days to `to`, in nine statements whatever the products (AFK-2801).
   * Every product asked for has one, empty where it did nothing.
   */
  async function projectionRecords(productIds: readonly string[], to: string): Promise<Map<string, ProjectionRecord>> {
    const out = new Map<string, ProjectionRecord>(
      productIds.map((id) => [id, { done: [], inboxWaits: [], filerAnswers: [], askStays: [], wakes: [], arrivals: [], events: [] }]),
    );
    if (productIds.length === 0) return out;
    const args = { products: JSON.stringify(productIds), ...projectionWindow(to) };
    type Of<T> = T & { productId: string };
    const [done, inboxWaits, filerAnswers, askStays, runs, wakes, rests, arrivals, events] = (await Promise.all([
      projDoneStmt.all(args),
      projWaitsStmt.all(args),
      projFilerStmt.all(args),
      projAsksStmt.all(args),
      projRunsStmt.all(args),
      projWakesStmt.all(args),
      projRestsStmt.all(args),
      projArrivalsStmt.all(args),
      projEventsStmt.all(args),
    ])) as [
      Of<Omit<ProjectionDone, "runH" | "wakeH">>[],
      Of<ProjectionRecord["inboxWaits"][number]>[],
      Of<{ ref: string; usd: number | string }>[],
      Of<ProjectionRecord["askStays"][number]>[],
      Of<{ ref: string; runH: number | string; wakeH: number | string | null }>[],
      Of<{ h: number | string }>[],
      Of<{ ref: string; h: number | string; afterH: number | string | null }>[],
      Of<{ target: string; repo: string; h: number | string }>[],
      Of<{ event: string; at: string | Date; dueAt: string | Date | null }>[],
    ];
    const runOf = new Map(runs.map((r) => [`${r.productId} ${r.ref}`, { runH: Number(r.runH), wakeH: r.wakeH === null ? null : Number(r.wakeH) }]));
    const restOf = new Map(rests.map((r) => [`${r.productId} ${r.ref}`, { h: Number(r.h), afterH: r.afterH === null ? null : Number(r.afterH) }]));
    for (const { productId, ...r } of done) {
      out.get(productId)?.done.push(doneRecord(r, runOf.get(`${productId} ${r.ref}`), restOf.get(`${productId} ${r.ref}`)));
    }
    for (const { productId, target, repo, h } of arrivals) out.get(productId)?.arrivals?.push({ target, repo, h: Number(h) });
    const iso = (x: string | Date) => new Date(x).toISOString();
    for (const { productId, event, at, dueAt } of events) out.get(productId)?.events?.push({ event, at: iso(at), dueAt: dueAt === null ? null : iso(dueAt) });
    for (const { productId, h } of wakes) out.get(productId)?.wakes.push(Number(h));
    for (const { productId, ...r } of inboxWaits) out.get(productId)?.inboxWaits.push(r);
    for (const { productId, ...r } of filerAnswers) out.get(productId)?.filerAnswers.push({ ...r, usd: Number(r.usd) });
    for (const { productId, ...r } of askStays) out.get(productId)?.askStays.push(r);
    return out;
  }

  // Every Do's live stretches on these products over the 16 days to @to
  // (AFK-1474), from the same status moves, each cut at its todo's close
  // and at @to, with when its todo was filed: what the reserve for work
  // filed later is read from.
  const liveStretchesStmt = db.prepare(`
    WITH ev AS (
      SELECT x.session_id, x.filed, x.closed, x.at, x.live,
        lag(x.live) OVER (PARTITION BY x.session_id ORDER BY x.at, x.seq) AS was
      FROM (
        SELECT m.session_id, t.created_at AS filed, t.closed_at AS closed, m.at, m.seq, ${MOVE_LIVE} AS live
        FROM session_moves m
        JOIN sessions s ON s.id = m.session_id AND s.mode = 'do' AND s.altitude = 'todo'
        JOIN todos t ON t.id = s.attach_id AND t.product_id IN (SELECT json_array_elements_text(@products::json))
        WHERE m.at >= @since AND m.at < @to
      ) x
    ), moves AS (
      SELECT filed, closed, at, live, lead(at) OVER (PARTITION BY session_id ORDER BY at) AS nxt
      FROM ev WHERE was IS NULL OR live <> was
    ), stretches AS (
      SELECT filed, at,
        least(coalesce(nxt, @to::timestamptz), CASE WHEN closed < @to::timestamptz THEN closed ELSE @to::timestamptz END) AS until
      FROM moves WHERE live
    )
    SELECT filed AS "filedAt", at AS "from", until AS "to" FROM stretches WHERE until > at AND until > @from
  `);
  /** Every Do's live stretches on these products over the 14 days to `to`, for the reserve (AFK-1474). */
  async function liveStretches(productIds: readonly string[], to: string): Promise<LiveStretch[]> {
    if (productIds.length === 0) return [];
    return (await liveStretchesStmt.all({ products: JSON.stringify(productIds), ...projectionWindow(to) })) as LiveStretch[];
  }

  // Every Do's waits for room or a node on these products over the 16 days
  // to @to (AFK-2627), one stretch a wait: from a "waiting for room in" or
  // "waiting for a node in" line whose session's previous marking event in
  // the window was neither such a line nor its size, to the session's next
  // event that shows its pod ran or its start ended, cut at @to. A room line
  // and the node line after it are one wait, and a toolchain's or a
  // gateway's line is no wait for room. The hours a Kubernetes-placed cell
  // had a Do waiting, which its slots are read over. afk records events on
  // a session whose pod still waits, a relayed peer message above all, so
  // only a `cell_waiting` line, `cell_sized` or one of `waitEnds` marks a
  // wait's edge, on either side, and anything else between is passed over
  // (AFK-8208).
  //
  // It reads only the wait lines, by `idx_events_type_at`, and each one's two
  // neighbours by a seek through `idx_events_session`, each taken as its
  // seek's first marking row and judged against the window afterwards: a
  // previous event before @since counts as none, as `lag()` over the
  // window's events did, and a next event at or past @to cuts at @to
  // (AFK-4084, Verification standard 2.30). A window bound inside a seek
  // would walk back over every earlier event of the session. Neighbours are
  // by `seq`, so a tie in `created_at` breaks by it. The window over every event of every Do on
  // the products that its previous shape took for a `lag()` ran past the
  // store's 30 s statement timeout on the hub.
  const waitEnds = "'sdk', 'status', 'cell_start', 'pod_ended', 'error', 'runner_lost', 'session_ended'";
  const doWaitStretchesStmt = db.prepare(`
    SELECT w.created_at AS "from",
      CASE WHEN nx.at IS NULL OR nx.at >= @to::timestamptz THEN @to::timestamptz ELSE nx.at END AS "to"
    FROM session_events w
    JOIN sessions s ON s.id = w.session_id AND s.mode = 'do' AND s.altitude = 'todo'
    JOIN todos t ON t.id = s.attach_id AND t.product_id IN (SELECT json_array_elements_text(@products::json))
    LEFT JOIN LATERAL (
      SELECT p.created_at AS at,
        p.type = 'cell_sized' OR (p.type = 'cell_waiting' AND ((p.payload #>> '{line}') LIKE 'waiting for room in %' OR (p.payload #>> '{line}') LIKE 'waiting for a node in %')) AS held
      FROM session_events p
      WHERE p.session_id = w.session_id AND p.seq < w.seq AND p.type IN ('cell_waiting', 'cell_sized', ${waitEnds})
      ORDER BY p.seq DESC LIMIT 1
    ) pv ON true
    LEFT JOIN LATERAL (
      SELECT n.created_at AS at
      FROM session_events n
      WHERE n.session_id = w.session_id AND n.seq > w.seq AND n.type IN (${waitEnds})
      ORDER BY n.seq LIMIT 1
    ) nx ON true
    WHERE w.type = 'cell_waiting' AND w.created_at >= @since AND w.created_at < @to
      AND ((w.payload #>> '{line}') LIKE 'waiting for room in %' OR (w.payload #>> '{line}') LIKE 'waiting for a node in %')
      AND NOT (pv.at IS NOT NULL AND pv.at >= @since::timestamptz AND pv.held)
  `);
  /** Every Do's waits in its cell over the 14 days to `to` (AFK-2627), as stretches. */
  async function doWaitStretches(productIds: readonly string[], to: string): Promise<{ from: string; to: string }[]> {
    if (productIds.length === 0) return [];
    const rows = (await doWaitStretchesStmt.all({ products: JSON.stringify(productIds), ...projectionWindow(to) })) as { from: string | Date; to: string | Date }[];
    return rows.map((r) => ({ from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString() }));
  }

  /* ---- what each todo spent this week and today, for the pace (AFK-1187) ---- */

  // What each todo spent since @week, in the lane its latest Do's start
  // recorded (AFK-2245): its own sessions', Do, Chat and Verify alike
  // (AFK-1748), and the managers' turns that served it (AFK-1945), each row
  // at its share, read through the one seam. The products are an `= ANY`
  // of an array the list makes once (AFK-3008): as an `IN` of the list's
  // elements, Postgres planned a semi-join that took 2.6 s or more over the
  // board's week of spend, against 30 to 60 ms this way.
  const paceTodoStmt = db.prepare(`
    SELECT t.id AS "todoId", t.product_id AS "productId", t.epic_id AS "epicId", t.creator AS creator,
      t.creator_session_id AS "creatorSessionId", t.creator_part AS "filerPart", t.created_at AS "createdAt", t.incident_at AS "incidentAt",
      (SELECT d.lane FROM sessions d
        WHERE d.altitude = 'todo' AND d.mode = 'do' AND d.attach_id = t.id AND d.lane IS NOT NULL
        ORDER BY d.created_at DESC LIMIT 1) AS lane,
      CASE WHEN sp.at >= @since THEN date_trunc('hour', sp.at) END AS hour,
      sp.at >= @day AS "inDay",
      coalesce(sum(sp.cost_usd * x.share) FILTER (WHERE sp.at >= @day), 0) AS "todayUsd",
      coalesce(sum(sp.cost_usd * x.share) FILTER (WHERE sp.at >= @week), 0) AS "weekUsd",
      coalesce(sum(sp.cost_usd * x.share) FILTER (WHERE sp.at >= @since), 0) AS "sevenDaysUsd"
    FROM spend sp
    LEFT JOIN sessions se ON se.id = sp.session_id
    CROSS JOIN LATERAL ${spendTodos("sp", "se")} x
    JOIN todos t ON t.id = x.todo_id
    WHERE sp.at >= least(@week::timestamptz, @since::timestamptz) AND t.product_id = ANY(ARRAY(SELECT json_array_elements_text(@products::json)))
    GROUP BY t.id, hour, "inDay"
  `);

  /**
   * What each todo on these products spent since `week` (London's), since
   * `since` (seven days ago) and since `day` (24 hours ago, by the hour):
   * its own sessions and the managers' turns that served it (AFK-1945). A
   * todo that spent nothing is absent. The seven days come by the hour
   * too, and the last 24 hours' part of an hour apart (AFK-3595). The pace
   * reads it to hold the sweep to a product's dollars a day and to split
   * them with upkeep (AFK-1187, AFK-1946).
   */
  async function paceSpend(productIds: readonly string[], week: string, day: string, since: string): Promise<PaceSpend[]> {
    if (productIds.length === 0) return [];
    const args = { products: JSON.stringify(productIds), week, day, since };
    return mergePaceSpend((await paceTodoStmt.all(args)) as PaceSpend[]);
  }

  // Every row a product spent since @since (AFK-1946), on `spend`'s time
  // index, read through `spendTodos` as `paceSpend` reads it (AFK-1947): each
  // share at its todo's product, where the row names no product of its own,
  // so a turn shared over two products' todos is never all on the role's.
  // A row on no todo sits at its session's product: a role, pass,
  // exploration or chat at product altitude at its own. A row with none of
  // these (a client's exploration) is no product's. By the hour over the
  // seven days, the last 24 hours' part of an hour apart (AFK-3595); and,
  // of the spend on no todo, each scheduled kind's share by its session's
  // title and the explorations'.
  const paceTotalStmt = db.prepare(`
    WITH rows AS (
      SELECT sp.at, sp.cost_usd * x.share AS cost_usd,
        CASE WHEN x.todo_id IS NULL THEN
          CASE ${CADENCE_TITLES.map((c, i) => `WHEN ss.mode IS NOT NULL AND ss.title LIKE @l${i} THEN '${c.label}'`).join(" ")}
            WHEN ss.altitude IN ('product', 'client') AND ss.mode IS NULL THEN '${EXPLORATIONS_KIND}' END
        END AS label,
        COALESCE(
          sp.product_id,
          (SELECT t.product_id FROM todos t WHERE t.id = x.todo_id),
          CASE WHEN ss.altitude = 'product' THEN ss.attach_id END
        ) AS product_id
      FROM spend sp
      LEFT JOIN sessions ss ON ss.id = sp.session_id
      CROSS JOIN LATERAL ${spendTodos("sp", "ss")} x
      WHERE sp.at >= @since
    )
    SELECT product_id AS "productId",
      date_trunc('hour', at) AS hour,
      at >= @day AS "inDay",
      label,
      sum(cost_usd) AS usd
    FROM rows
    WHERE product_id = ANY(ARRAY(SELECT json_array_elements_text(@products::json)))
    GROUP BY product_id, hour, "inDay", label
  `);

  /**
   * Everything these products spent over the seven days to now, by the
   * hour, and by the hour over the last 24 apart (AFK-1946, AFK-3595). `day`
   * is 24 hours ago, `since` seven days ago.
   */
  async function paceTotals(productIds: readonly string[], since: string, day: string): Promise<PaceTotal[]> {
    if (productIds.length === 0) return [];
    const labels = Object.fromEntries(CADENCE_TITLES.map((c, i) => [`l${i}`, c.pattern]));
    const rows = (await paceTotalStmt.all({ products: JSON.stringify(productIds), since, day, ...labels })) as {
      productId: string;
      hour: string | Date | null;
      inDay: boolean | null;
      label: string | null;
      usd: number | string;
    }[];
    const out = new Map<string, PaceTotal>();
    for (const r of rows) {
      let p = out.get(r.productId);
      if (!p) out.set(r.productId, (p = { productId: r.productId, hours: {}, weekHours: {}, weekUsd: 0, cadenceWeekUsd: {} }));
      const usd = Number(r.usd);
      p.weekUsd += usd;
      if (r.hour) {
        const k = hourKey(r.hour);
        p.weekHours[k] = (p.weekHours[k] ?? 0) + usd;
        if (r.inDay) p.hours[k] = (p.hours[k] ?? 0) + usd;
      }
      if (r.label) p.cadenceWeekUsd[r.label] = (p.cadenceWeekUsd[r.label] ?? 0) + usd;
    }
    return [...out.values()];
  }

  // The last four sessions of each part of each scheduled kind on each
  // product, each with what it spent (AFK-1946, AFK-1947): their titles are
  // `CADENCE_TITLES`'. On the sessions' (altitude, attach_id) index, then
  // `spend` by session.
  const cadenceRunsStmt = db.prepare(`
    SELECT x."productId", x.label, x.part, x.at, coalesce((SELECT sum(sp.cost_usd) FROM spend sp WHERE sp.session_id = x.id), 0) AS usd
    FROM (
      SELECT s.id, s.attach_id AS "productId", s.created_at AS at, k.label, k.part,
        row_number() OVER (PARTITION BY s.attach_id, k.label, k.part ORDER BY s.created_at DESC) AS n
      FROM sessions s
      JOIN json_to_recordset(@labels::json) AS k(label text, part text, pattern text) ON s.title LIKE k.pattern
      WHERE s.altitude = 'product' AND s.mode IS NOT NULL AND s.attach_id = ANY(ARRAY(SELECT json_array_elements_text(@products::json)))
    ) x
    WHERE x.n <= 4
  `);

  /** Each scheduled kind's parts' last four runs on these products, newest first (AFK-1946). */
  async function cadenceRuns(productIds: readonly string[]): Promise<CadenceRun[]> {
    if (productIds.length === 0) return [];
    const labels = JSON.stringify(CADENCE_TITLES);
    const rows = (await cadenceRunsStmt.all({ products: JSON.stringify(productIds), labels })) as {
      productId: string;
      label: string;
      part: string;
      at: string | Date;
      usd: number | string;
    }[];
    return rows
      .map((r) => ({ productId: r.productId, label: r.label, part: r.part, at: new Date(r.at).toISOString(), usd: Number(r.usd) }))
      .sort((a, b) => (a.at < b.at ? 1 : -1));
  }

  // Every Do started on a todo since @day: a session row is a start, since a
  // revival resumes the row it rested from (AFK-1325).
  const doStartsStmt = db.prepare(`
    SELECT t.id AS "todoId", t.product_id AS "productId", t.epic_id AS "epicId", t.creator AS creator,
      t.creator_session_id AS "creatorSessionId", t.creator_part AS "filerPart", t.created_at AS "createdAt", t.incident_at AS "incidentAt",
      se.created_at AS at, se.lane AS lane
    FROM sessions se
    JOIN todos t ON t.id = se.attach_id
    WHERE se.altitude = 'todo' AND se.mode = 'do' AND se.created_at >= @day
      AND t.product_id = ANY(ARRAY(SELECT json_array_elements_text(@products::json)))
    ORDER BY se.created_at, se.rowid
  `);

  /**
   * Every Do started on these products' todos since `day`, oldest first, a
   * person's Start included and a revival not: what upkeep's share of the
   * starts is counted against (AFK-1325).
   */
  async function doStarts(productIds: readonly string[], day: string): Promise<DoStart[]> {
    if (productIds.length === 0) return [];
    return (await doStartsStmt.all({ products: JSON.stringify(productIds), day })) as DoStart[];
  }

  /* ---- Plan's todos (AFK-1446, AFK-3828) ---- */

  // Every todo on the product, open and closed, with what Plan's rows read of
  // it: its filer, for the row it is in, and an open hold's arrival in the Inbox.
  const planTodosStmt = db.prepare(`
    WITH mine AS (
      SELECT id, ref, title, epic_id, creator, creator_session_id, creator_part, state, outcome, closed_at, hold, created_at, click_op IS NOT NULL AS click_op
      FROM todos WHERE product_id = @product
    ), filers AS (
      SELECT s.id, (s.mode IS NULL) AS exploration FROM sessions s
      WHERE s.id IN (SELECT creator_session_id FROM mine)
        AND ((s.altitude IN ('product', 'client') AND s.mode IS NULL) OR (s.altitude <> 'todo' AND s.mode IN ('architecture', 'ux')))
    )
    SELECT m.id, m.ref, m.title, m.epic_id AS "epicId", m.creator, m.creator_session_id AS "creatorSessionId", m.creator_part AS "filerPart",
      coalesce(f.exploration, false) AS "byExploration", m.state, m.outcome, m.closed_at AS "closedAt", m.hold, m.click_op AS "clickOp",
      CASE WHEN m.hold IS NOT NULL AND m.state = 'open' THEN coalesce(
        (SELECT max(st.arrived_at) FROM inbox_stays st WHERE st.key = 'ask:' || m.id::text AND st.gone_at IS NULL), m.created_at)
      END AS "heldSince"
    FROM mine m
    LEFT JOIN filers f ON f.id = m.creator_session_id
  `);

  /** Every todo on a product, open and closed, as Plan's rows read it (AFK-3828). */
  async function planTodos(productId: string): Promise<PlanTodoRow[]> {
    return (await planTodosStmt.all({ product: productId })) as PlanTodoRow[];
  }

  return {
    doEndsSince,
    doEndsBetween,
    liveDoSessionIds,
    doEventsBetween,
    doEventsOfTodos,
    doEndsOfDay,
    doEventsOfDay,
    keptDayReads,
    firstDoAt,
    handEventsBetween,
    doneTodosBetween,
    filedTodosBetween,
    wontDoTodosBetween,
    firstDoAtFor,
    openTodoCount,
    projectionRecords,
    liveStretches,
    doWaitStretches,
    paceSpend,
    paceTotals,
    cadenceRuns,
    doStarts,
    planTodos,
  };
}

/** The event types the Metrics screen reads, all low-volume. Never `sdk`. */
export const DO_EVENT_TYPES = [
  "status",
  "user_input",
  "permission_request",
  "permission_resolved",
  "rest",
  "origin_answered",
] as const;
export type DoEventType = (typeof DO_EVENT_TYPES)[number];

/** A hand-over reaching the user (AFK-566). */
export interface HandEvent {
  type: "hand_put";
  at: string;
  wall: string | null;
  productId: string;
}

/** A Do session's last end. */
export interface DoEnd {
  sessionId: string;
  todoId: string;
  productId: string;
  createdAt: string;
  endedAt: string;
  status: "ended" | "error";
}

/** One event on a Do session, with the payload fields its type carries. */
export interface DoEvent {
  sessionId: string;
  todoId: string;
  productId: string;
  type: DoEventType;
  at: string;
  /** `status`: the status it moved to. */
  status?: string | null;
  /** `permission_request` and `permission_resolved`: what pairs them. */
  requestId?: string | null;
  /** `permission_request`: the tool that asked, and its first question if it was a question. */
  toolName?: string | null;
  question?: string | null;
  /** `rest`: the verdict, what the session first said, its live tasks and its line. */
  state?: string | null;
  said?: string | null;
  realTasks?: number | null;
  line?: string | null;
  /** `rest`: set where afk turned a `waiting` rest at its ceiling (AFK-569). */
  ceiling?: unknown;
  /** `permission_request`: how many questions the card carried, if it was a question. */
  questions?: number | null;
}

/** A todo closed *done*, as the Metrics screen reads it. */
export interface DoneTodo {
  id: string;
  productId: string;
  kind: TodoKind | null;
  createdAt: string;
  closedAt: string;
}
