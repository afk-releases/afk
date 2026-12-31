import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import type { ExplorationLatest, ExplorationWakeRead, NewestDoEnd, ParkedAhead, ParkedEnd } from "../domain/activity";
import type { SessionEvent, SessionEventRow } from "../domain/chrome-status";
import { ALTITUDE_JOBS, type Actor, type OwnerIf, ownerFrom, type RoleJob, type SessionJob } from "../domain/jobs";
import type { ProductManagerActivity } from "../domain/role-pages";
import type { AskNudgeRecord, SessionWake, AltitudeJob, HarnessSession, SessionAltitude, SessionPresence, SessionRest, TaskLevel, ExplorationStanding, RestState, SessionStatus, StoredTodoMode, CellSized } from "../domain/sessions";
import type { SessionScope, SessionCursor } from "../domain/todos";
import { WAKE_EVENTS } from "../domain/activity";
import { CELL_SIZED_EVENT, isQuestionKind, type QuestionKind, carriedSinceFirstTurn, explorationResumability, explorationWaitsOnYou, isRoleJob, restOf, REST_STATES, takesDefaultOwner, OFF_EXPLORATIONS, productJobOf, readersAt, REFLESS_JOBS, turnsBegun, WAKES_PER_SESSION } from "../domain/sessions";
import { normalizeRef } from "../refs";
import { VERIFY_KINDS, type VerifyKind } from "../verify-rounds";
import type { Identity } from "./identity";
import { beganRequest, callsReturned, CLI_PROCESS_FIELD, takenUuid, type AttachmentRef, type PruneMark } from "../domain/session-events";
import { NOTIFIES, jsonWithoutNul, likeContains, prepareQuietly } from "./connection";
import { storedSdkMessage } from "./tool-pictures";
import { SIEM_ON } from "./siem";
import { log } from "../log";

/**
 * What the `mode` column can hold: a todo's job, or the job it was before
 * that job was retired, or any altitude job above `explore` (a product's
 * codebase pass, or a standing role — AFK-336). `explore` itself is never
 * written; an unmarked product or client row already reads as one.
 */
type RowMode = StoredTodoMode | Exclude<AltitudeJob, "explore">;

/**
 * What came of everything one origin was sent (AFK-178, AFK-296), split by
 * what kind of card it was: questions about the work, and loose ends. The two
 * halves are disjoint — see `routedOutcomes`.
 */
export interface RoutedOutcomes {
  routing: { answered: number; forwarded: number; overridden: number };
  looseEnds: { homed: number; taken: number; forwarded: number };
}

/**
 * What became of a todo's own outbound `ask_questions` batches, broken down
 * by which role handled them (AFK-339) — a sibling of `RoutedOutcomes`, not a
 * field on it: `routing` is adr/0022's origin-side measure and adr/0035
 * asserts that it and `looseEnds` sum to everything routed, an identity a
 * third tally folded into either would quietly break. `roleRoutingFor` reads
 * the same three event types `routedOutcomes` does, from the opposite side —
 * a todo's own askers, not an origin's callers — and keeps only the ones a
 * role answered, forwarded or had overridden.
 */
export type RoleRouting = Partial<
  Record<RoleJob, { answered: number; forwarded: number; overridden: number }>
>;

/**
 * The loose ends a todo's own sessions put to a role, and what came of them
 * (AFK-364) — adr/0035's three moves, per role, as `RoutedOutcomes.looseEnds`
 * counts them for an origin. In practice the product manager, the one role
 * AFK-343 routes a finding to. Kept apart from `RoleRouting` for the reason
 * `looseEnds` is kept apart from `routing`: the two are disjoint, and added
 * together they are everything a role was sent.
 */
export type RoleLooseEnds = Partial<
  Record<RoleJob, { homed: number; taken: number; forwarded: number }>
>;

interface SessionRow {
  id: string;
  altitude: SessionAltitude;
  attach_id: string;
  ref: string | null;
  title: string;
  status: SessionStatus;
  cli_session_id: string | null;
  mode: RowMode | null;
  created_at: string;
  owner_person_id: string | null;
  owner_person_name: string | null;
}

/**
 * The window a Kiro session's `afk_context` share is read against where
 * no reading gave one (AFK-10254): Kiro's Auto names no model, so no
 * window, and its credits a step grew with the share as the 1M models'
 * did on the hub's store (21 Auto turns, 13 to 24 Nov 2026). So Auto
 * compacts before a rest at the same 20% share as they do.
 */
const KIRO_UNSAID_WINDOW = 1_000_000;
/** How many of a session's events one statement reads back for the newest assistant turn. */
const RECENT_EVENTS = 2000;

/** The CLI process an `init` names (AFK-9520): its socket, or the runner's stamp. */
const CLI_PROCESS_SQL = `COALESCE(NULLIF(payload ->> 'messaging_socket_path', ''), NULLIF(payload ->> '${CLI_PROCESS_FIELD}', ''))`;

/** An image block `v` without its picture's bytes, as `slimEvent` leaves it; any other block as it is. */
const unpictured = (v: string) => `CASE WHEN ${v} ->> 'type' = 'image' AND jsonb_typeof(${v} -> 'source') = 'object' THEN ${v} #- '{source,data}' ELSE ${v} END`;

/** The blocks of the jsonb array `arr`, each as `block` reads it, in order: `[]` for none, where `jsonb_agg` gives null. */
const eachBlock = (arr: string, block: (v: string) => string, v: string) =>
  `COALESCE((SELECT jsonb_agg(${block(v)} ORDER BY ${v}_at) FROM jsonb_array_elements(${arr}) WITH ORDINALITY AS ${v}_each(${v}, ${v}_at)), '[]'::jsonb)`;

/**
 * An SDK user message `p` (jsonb) as the fold reads it (AFK-14905): no
 * `tool_use_result`, and no picture's bytes in `message.content`, at its top
 * or inside a `tool_result`, the same cut `slimEvent` makes.
 */
const SLIM_SDK_USER = (() => {
  const inResult = (v: string) =>
    `CASE WHEN ${v} ->> 'type' = 'tool_result' AND jsonb_typeof(${v} -> 'content') = 'array' THEN jsonb_set(${v}, '{content}', ${eachBlock(`${v} -> 'content'`, unpictured, "w")}) ELSE ${unpictured(v)} END`;
  return `CASE WHEN jsonb_typeof(p -> 'message' -> 'content') = 'array' THEN jsonb_set(p - 'tool_use_result', '{message,content}', ${eachBlock("p -> 'message' -> 'content'", inResult, "v")}) ELSE p - 'tool_use_result' END`;
})();

/**
 * A stored event's payload as text, with the pictures and `tool_use_result`
 * an SDK user message carries left in the store (AFK-14905): a session's
 * pictures and copies were 63 MB of the 75 MB a fold of it read. Only a row
 * whose text starts as an SDK user message (`{"type":"user"`, as the SDK
 * writes one) goes through jsonb, which sorts the keys of every object it
 * writes: the fold reads a user row's blocks by name, while it keeps an
 * assistant's tool input as it stands. One naming an image loses its
 * pictures' bytes and `tool_use_result`, and one holding only
 * `tool_use_result` loses that. A row holding a `\u0000` escape, which
 * jsonb refuses, and any other row stay as stored. `slimEvent` still reads
 * every row, and decides what a browser is sent; this only spares the bytes.
 */
const SLIM_PAYLOAD_SQL = `CASE
  WHEN strpos(whole, '\\u0000') > 0 OR type <> 'sdk' OR NOT starts_with(whole, '{"type":"user"') THEN whole
  WHEN strpos(whole, '"image"') > 0 THEN (SELECT (${SLIM_SDK_USER})::text FROM (SELECT whole::jsonb AS p OFFSET 0) AS slim)
  WHEN strpos(whole, '"tool_use_result"') > 0 THEN (whole::jsonb - 'tool_use_result')::text
  ELSE whole END`;

/**
 * The payload's text read once a row, for `SLIM_PAYLOAD_SQL` (AFK-14905):
 * without `OFFSET 0` the planner puts the expression back in each place it
 * is read, and a picture's row was taken out of TOAST again at every one,
 * as `p` was parsed again at every read without it in `SLIM_PAYLOAD_SQL`.
 * Those made the read of 227 pictured rows 4 times slower than reading
 * them whole.
 */
const WHOLE_PAYLOAD_SQL = "LATERAL (SELECT payload::text || '' AS whole OFFSET 0) AS whole_payload";

/** One session's `init` events, the session bound first. */
const CLI_INIT_SQL = `session_id = ? AND (type || '') = 'sdk' AND payload ->> 'subtype' = 'init'`;

/** An event's payload as a record, whichever way the driver hands it back. */
function parseEventPayload(payload: unknown): Record<string, unknown> | null {
  return (typeof payload === "string" ? JSON.parse(payload) : payload) as Record<string, unknown> | null;
}

function toSession(r: SessionRow): HarnessSession {
  return {
    id: r.id,
    altitude: r.altitude,
    attachId: r.attach_id,
    ref: r.ref,
    title: r.title,
    status: r.status,
    cliSessionId: r.cli_session_id,
    mode: r.altitude === "todo" ? (r.mode as StoredTodoMode | null) : null,
    job: jobOf(r),
    createdAt: r.created_at,
    owner: r.owner_person_id ? { id: r.owner_person_id, name: r.owner_person_name ?? "" } : null,
  };
}

/**
 * The rung every start of a row's session resolves on (AFK-149). Every todo
 * row is `do`'s: a Do is the only job a todo has, and a row of a job that is
 * gone (`mode`, AFK-661) never starts again, so nothing resolves a rung for
 * it. Above a todo, every job but `explore` is marked (AFK-336), so an
 * unmarked product or client row is an exploration — which is every one
 * written before there was a second job up there.
 */
function jobOf(r: SessionRow): SessionJob {
  return r.altitude === "todo" ? "do" : productJobOf(r.mode);
}

/**
 * The `error` event the boot sweep ends a mid-turn session with. It writes
 * no `status` event, so the Metrics screen reads this as that session's end
 * (`measures.ts`).
 */
export const RESTARTED_MID_TURN = "the platform restarted before this turn finished";

/**
 * The altitudes whose attachment can be named by a ref rather than an id.
 * A todo carries one — clients and products are addressed by id everywhere,
 * and an exploration's own ref names the session, not what it is attached to.
 */
const ATTACH_TABLES: Partial<Record<SessionAltitude, string>> = {
  todo: "todos",
};

/**
 * The runner's bookkeeping on `sessions` and `runner_calls` (AFK-718): where
 * it is, its token, the last outbox entry applied and its finished calls.
 * Written once per outbox entry, stream deltas included, so it nudges no
 * browser, and `getSession`, the one cached read of `sessions`, reads none of
 * those columns, so it evicts nothing either.
 */
const RUNNER_BOOKKEEPING = { evicts: false } as const;

/** A tell's `told_in` that names a message rather than a call (AFK-10649): the uuid the hub minted for it, as Postgres matches it. */
const TOLD_IN_UUID_SQL = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/** How many of a session's route and status events `routeHoldOf` reads in one statement (AFK-726), paging back for more (AFK-8984). */
const ROUTE_HOLD_EVENTS = 1_000;

/**
 * How many of a turn's main-thread assistant rows `lastTurnSaidNothing`
 * reads in one statement, on idx_events_session_type, paging on for more
 * (AFK-8984): a page's statement time, not a bound on what it reads.
 */
const TOLD_ROWS = 2_000;

/**
 * The key a session's event inserts lock on (AFK-726), with the session's
 * hash beside it in the two-key form, which never meets the one-key lock
 * every transaction takes. `seq` is drawn at insert but a row is seen at
 * commit, so two writes for one session that commit out of order let a
 * reader of `seq > from` — the stream's catch-up, `Last-Event-ID`, the kept
 * fold — see N+1 before N and skip N for good. Each insert takes this lock
 * in its own statement before its seq is drawn, and holds it to commit, so
 * a session's seqs become visible in the order they were drawn, whoever
 * writes them: the live session's chain, a sweep, another process. SQLite's
 * one writer gave that for free.
 */
/**
 * What clears a taken finding (AFK-296, AFK-344, AFK-304): an event after the
 * take at `takenSeq` that is a card (a permission request for the card tool,
 * the one `?` left) or a `finding_discharged`. One rule, read by the guard
 * on one session and by the Inbox across all of them.
 */
function dischargedAfter(takenSeq: string): string {
  return `e.seq > ${takenSeq}
            AND (
              (e.type = 'permission_request' AND e.payload ->> 'toolName' = ?)
              OR e.type = 'finding_discharged'
            )`;
}

/** A finding a session took over and has raised nothing about since (AFK-304). */
export interface HeldFinding {
  sessionId: string;
  /** The ref of the todo whose Do it was taken from. */
  todo: string | null;
  questions: string[];
  takenAt: string;
}

const SESSION_EVENTS_LOCK = 726;

/**
 * A seek of one session's events (`session_id = s.id`) bound below by its
 * session's birth (AFK-8570), so Postgres prunes the months of
 * `session_events` before it, which the seek would otherwise read a page of
 * each. Both stamps are the store's own clock, and an event is never
 * written before its session; the day only spares a clock set back.
 */
const BORN = "created_at >= s.created_at - interval '1 day'";

/** The lock above, as the one-row subquery an insert selects from. */
const IN_SEQ_ORDER = "SELECT pg_advisory_xact_lock(@lock, hashtext(@id))";

/**
 * Whether the session row `s` names is an exploration, its job `explore`
 * (AFK-10210): a client's or a product's session whose mode marks no other
 * job, as `productJobOf` reads it, since a client's session may be a
 * `conversation` (AFK-14297). Not `afk_explores`, which also counts a
 * codebase or UX pass, whose found work goes to upkeep. The hand-on and the
 * readiness check's wait for criteria both read this, so they agree on who
 * explores.
 */
export function explorationSql(s: string): string {
  const others = ALTITUDE_JOBS.filter((j) => j !== "explore").map((j) => `'${j}'`).join(", ");
  return `(${s}.altitude IN ('client', 'product') AND (${s}.mode IS NULL OR ${s}.mode NOT IN (${others})))`;
}

/**
 * The SIEM export's pointers to the events a `stored` CTE just wrote
 * (AFK-1061, ADR 0094), as a CTE of its own, in every statement that
 * inserts into `session_events` (`siem-export.test.ts` holds each to it): queued only while a sink is on,
 * and never for a stream delta, which ADR 0047 deletes once its message
 * lands. In order, so a session's events leave in the order it wrote them.
 */
const SIEM_POINTERS = `siem AS (
  INSERT INTO siem_outbox (stream, session_id, event_seq, event_at)
  SELECT 'session', @id, stored.seq, stored.created_at FROM stored
   WHERE NOT (stored.type = 'sdk' AND (stored.payload->>'type') IS NOT DISTINCT FROM 'stream_event') AND ${SIEM_ON}
   ORDER BY stored.seq
)`;

/** The events on an asker's log that carry what a holder answered, forwarded, kept or sent back (AFK-9860). */
type AnswerEventType = "origin_answered" | "origin_forwarded" | "origin_answer_kept" | "questions_sent_back";

/**
 * A product's default owner (AFK-13838), or null where it names none or
 * there is no such product: read where a session is born, and by the
 * default owners area. Here rather than there, since the Mac agent's suite
 * loads this module and not that one.
 */
export async function defaultOwnerIn(db: PgDb, productId: string): Promise<Actor | null> {
  const row = (await db
    .prepare("SELECT default_owner_person_id AS id, default_owner_person_name AS name FROM products WHERE id = ?")
    .get(productId)) as { id: string | null; name: string | null } | undefined;
  return row?.id ? { id: row.id, name: row.name ?? "" } : null;
}

export function makeSessions(db: PgDb, identity: Identity) {
  /**
   * Sessions attach by uuid whichever identity the caller held. Normalising
   * here rather than in each route is what stops a session started from
   * /todos/TODO-31 and one started from the board landing on two different
   * "todos".
   */
  async function attachUuid(altitude: SessionAltitude, attachId: string): Promise<string> {
    const table = ATTACH_TABLES[altitude];
    return table ? await identity.uuidFor(table, attachId) : attachId;
  }

  /** A product's session no person started takes the product's default owner (AFK-13838), where it names one; null otherwise. */
  async function bornOwner(altitude: SessionAltitude, attachId: string, mode: RowMode | undefined): Promise<Actor | null> {
    if (altitude !== "product") return null;
    return takesDefaultOwner(mode) ? await defaultOwnerIn(db, attachId) : null;
  }

  /**
   * `mode` is which job, at an altitude that has more than one: a todo's, or
   * `architecture` on a product's codebase pass — the one session above a
   * todo that a revival must tell from an exploration (AFK-149). Written at
   * birth and never changed: it is what `relaunchFor` reads to give a resumed
   * session the briefing it originally had, and what `job` is read off.
   *
   * The row's `stage`, `stage_at`, `stage_explicit`, `derived_stage` and
   * `derived_stage_at` are no longer written (AFK-574): a card's column is
   * worked out from who it waits on (AFK-573), and the columns stay only
   * because migrations go forward.
   *
   * `ref` is minted here for every session above a todo — an exploration or an
   * codebase pass — through the chain a todo filed at that attachment
   * takes (AFK-174). At birth rather than on first yield: a Q&A costing a
   * number is harmless, and a name from the start is what lets the peer name
   * and the briefing carry it.
   */
  async function createSession(
    altitude: SessionAltitude,
    attachId: string,
    title: string,
    mode?: RowMode,
    /** Whose it is (AFK-1040): an exploration's starter; null for a todo's, which reads its todo's. */
    owner: Actor | null = null,
  ): Promise<HarnessSession> {
    attachId = await attachUuid(altitude, attachId);
    owner ??= await bornOwner(altitude, attachId, mode);
    const id = randomUUID();
    const ref = await mintRefAt(altitude, attachId, mode ?? null);
    await db.prepare(
      `INSERT INTO sessions (id, altitude, attach_id, ref, title, status, mode, owner_person_id, owner_person_name)
       VALUES (?, ?, ?, ?, ?, 'starting', ?, ?, ?)`,
    ).run(id, altitude, attachId, ref, title, mode ?? null, owner?.id ?? null, owner?.name ?? null);
    return (await getSession(id))!;
  }

  /**
   * The lane a Do's start took its turn in (AFK-2245), written once at the
   * start: the pace counts the start, and its todo's spend, to it, so a
   * pulled upkeep todo stays the Roadmap's after its blocker closes.
   */
  async function recordStartLane(id: string, lane: "roadmap" | "upkeep" | "incident"): Promise<void> {
    await db.prepare("UPDATE sessions SET lane = ? WHERE id = ?").run(lane, id);
  }

  async function getSession(id: string): Promise<HarnessSession | null> {
    return db.cached(["sessions"], `session:${id}`, async () => {
      const row = (await db.prepare("SELECT * FROM sessions WHERE id = ?").get(id)) as
        | SessionRow
        | undefined;
      return row ? toSession(row) : null;
    });
  }

  /**
   * The exploration a ref names, or null — which is every todo's ref, since a
   * todo session carries none of its own. Case-insensitive, as every ref is.
   */
  async function getSessionByRef(ref: string): Promise<HarnessSession | null> {
    const row = (await db.prepare("SELECT * FROM sessions WHERE ref = ?").get(normalizeRef(ref))) as
      | SessionRow
      | undefined;
    return row ? toSession(row) : null;
  }

  /**
   * The sessions these refs name, keyed by the ref as stored (AFK-1835): one
   * statement for the set. A todo's ref is absent, as `getSessionByRef` says.
   */
  async function sessionsByRefs(refs: string[]): Promise<Map<string, HarnessSession>> {
    const unique = [...new Set(refs.map(normalizeRef))];
    if (unique.length === 0) return new Map();
    const rows = (await db
      .prepare("SELECT * FROM sessions WHERE ref IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
      .all(JSON.stringify(unique))) as SessionRow[];
    return new Map(rows.map((r) => [r.ref!, toSession(r)]));
  }

  async function listSessionsFor(
    altitude: SessionAltitude,
    attachId: string,
  ): Promise<HarnessSession[]> {
    attachId = await attachUuid(altitude, attachId);
    const rows = (await db
      .prepare(
        "SELECT * FROM sessions WHERE altitude = ? AND attach_id = ? ORDER BY created_at",
      )
      .all(altitude, attachId)) as SessionRow[];
    return rows.map(toSession);
  }

  /** A scope's WHERE, on `sessions s`. */
  function scopeWhere(scope: SessionScope): { sql: string; args: unknown[] } {
    switch (scope.kind) {
      case "todo":
        return { sql: "s.altitude = 'todo' AND s.attach_id = ?", args: [scope.todoId] };
      case "role":
        return {
          sql: "s.altitude = 'product' AND s.attach_id = ? AND s.mode = ?",
          args: [scope.productId, scope.job],
        };
      case "explorations": {
        // Every place but an archived product; a standing role's sessions
        // are on its own tab (AFK-701), and a Verify belongs to what it
        // verifies, not to Explorations (AFK-1746): `OFF_EXPLORATIONS`.
        const parts = [
          `((s.altitude = 'client') OR (s.altitude = 'product' AND s.attach_id IN (SELECT id FROM products WHERE status = 'active')))`,
          `(s.mode IS NULL OR s.mode NOT IN (SELECT value FROM json_array_elements_text(?::json) AS value))`,
        ];
        const args: unknown[] = [JSON.stringify(OFF_EXPLORATIONS)];
        if (scope.products.length + scope.clients.length > 0) {
          parts.push(
            `((s.altitude = 'product' AND s.attach_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)) OR (s.altitude = 'client' AND s.attach_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)))`,
          );
          args.push(JSON.stringify(scope.products), JSON.stringify(scope.clients));
        }
        return { sql: parts.join(" AND "), args };
      }
    }
  }

  /**
   * A page of a scope's sessions, newest first (AFK-724): those born before
   * `before`, up to `limit`, leaving out `exclude`. `more` is where the next
   * page starts, or null where this was the last, and `total` how many rows
   * the page was cut from. Keyset paging on
   * (created_at, id), so a session starting between pages shifts nothing.
   */
  async function sessionPage(
    scope: SessionScope,
    opts: { before: SessionCursor | null; limit: number; exclude?: string[] },
  ): Promise<{ sessions: HarnessSession[]; more: SessionCursor | null; total: number }> {
    const where = scopeWhere(scope);
    const exclude = opts.exclude ?? [];
    const rows = (await db
      .prepare(
        `SELECT s.*, COUNT(*) OVER () AS total_rows FROM sessions s
          WHERE ${where.sql}
            ${exclude.length > 0 ? "AND s.id NOT IN (SELECT value FROM json_array_elements_text(?::json) AS value)" : ""}
            ${opts.before ? "AND (s.created_at, s.id) < (?::timestamptz, ?)" : ""}
          ORDER BY s.created_at DESC, s.id DESC
          LIMIT ?`,
      )
      .all(
        ...where.args,
        ...(exclude.length > 0 ? [JSON.stringify(exclude)] : []),
        ...(opts.before ? [opts.before.createdAt, opts.before.id] : []),
        opts.limit + 1,
      )) as (SessionRow & { total_rows: number | string })[];
    const sessions = rows.slice(0, opts.limit).map(toSession);
    const last = sessions.at(-1);
    return {
      sessions,
      more: rows.length > opts.limit && last ? { createdAt: last.createdAt, id: last.id } : null,
      // Every row the scope holds, on a first page: past `before`, only those after it.
      total: rows.length > 0 ? Number(rows[0].total_rows) : 0,
    };
  }

  /** These sessions, where they are in the scope: the live ones a page must hold whatever their age. */
  async function sessionsInScope(scope: SessionScope, ids: string[]): Promise<HarnessSession[]> {
    if (ids.length === 0) return [];
    const where = scopeWhere(scope);
    const rows = (await db
      .prepare(`SELECT s.* FROM sessions s WHERE ${where.sql} AND s.id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY s.created_at DESC, s.id DESC`)
      .all(...where.args, JSON.stringify(ids))) as SessionRow[];
    return rows.map(toSession);
  }

  /**
   * How many explorations each active place has (AFK-724), keyed
   * `altitude:id`: the Explorations filter's counts, over every row rather
   * than the pages loaded.
   */
  async function explorationCounts(): Promise<Record<string, number>> {
    const where = scopeWhere({ kind: "explorations", products: [], clients: [] });
    const rows = (await db
      .prepare(`SELECT s.altitude, s.attach_id, COUNT(*) AS n FROM sessions s WHERE ${where.sql} GROUP BY s.altitude, s.attach_id`)
      .all(...where.args)) as { altitude: string; attach_id: string; n: number | string }[];
    const out: Record<string, number> = {};
    for (const r of rows) out[`${r.altitude}:${r.attach_id}`] = Number(r.n);
    return out;
  }

  /**
   * Where each exploration stands (AFK-1591, AFK-2460): its newest rest,
   * whether a person pressed End after it, whether its last turn was a
   * person's, whether a todo it filed is open, whether it holds its resume
   * handle and whether that is a Kiro conversation's (AFK-9143), when a person last wrote to it (a message, or an answer to one
   * of its cards) and whether they pressed End after that, and when its
   * newest turn came to rest — what `explorationPlace` reads. For every
   * exploration a scope holds, or for `ids` whatever their place.
   * `waitingOnYou` keeps only those whose last rest after a person's turn
   * needs you: the rail's ended half, once its caller leaves out the live
   * and the ones that can't be resumed. `askingUnstarted` keeps, of a
   * scope's, only those at product or client altitude (AFK-14835) whose
   * last rest asks a person after a turn no person started, with nothing a person wrote or ended
   * after it, and which can be resumed (AFK-13839): the Inbox's ended half,
   * once its caller leaves out the live.
   *
   * A scope's are read from `exploration_standings` (AFK-8570), one narrow
   * row an exploration that triggers keep as its session and its events are
   * written, so a look seeks no session's events and reads no sessions page:
   * five seeks an exploration, every exploration ever made, read 6,099 pages
   * cold at the hub's size. `ids`, a few sessions of any kind, are read
   * from `role_standings` where a role session's row is kept there
   * (AFK-10422), by id; the rest, a Do's or a role's older sessions, still
   * seek their events, each one seek on `(session_id, type, seq)`, and
   * `exploration-standings.test.ts` holds the sources to the same answer.
   */
  async function explorationStandings(
    from: { scope: SessionScope } | { ids: string[] },
    opts: { waitingOnYou?: boolean; askingUnstarted?: boolean } = {},
  ): Promise<ExplorationStanding[]> {
    if ("ids" in from && from.ids.length === 0) return [];
    const rows = "scope" in from ? await keptStandings(from.scope, opts) : await standingsOf(from.ids, opts);
    const iso = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());
    const standings = rows.map((r) => {
      const ended = r.ended_seq === null ? null : Number(r.ended_seq);
      return {
        id: r.id,
        createdAt: r.created_at,
        at: `${r.altitude}:${r.attach_id}`,
        lastRest: (REST_STATES as readonly string[]).includes(r.rest_state ?? "") ? (r.rest_state as RestState) : null,
        endedByYou: ended !== null && ended > Number(r.rest_seq ?? 0),
        lastTurnUsers: Boolean(Number(r.presence_last_turn ?? 0)),
        openWork: Boolean(r.open_work),
        handle: Boolean(r.handle),
        kiro: Boolean(r.kiro),
        writtenAt: r.written_seq === null ? null : iso(r.written_at),
        endedSinceWritten: ended !== null && r.written_seq !== null && ended > Number(r.written_seq),
        lastTurnAt: iso(r.rest_at) ?? new Date(r.created_at).toISOString(),
      };
    });
    if (opts.askingUnstarted) return standings.filter((s) => explorationResumability(s).resumable);
    return opts.waitingOnYou
      ? standings.filter((s) => explorationWaitsOnYou(s, 0) && explorationResumability(s).resumable)
      : standings;
  }

  /** What `explorationStandings` reads of one exploration, from either source. */
  type StandingRow = {
    id: string;
    created_at: string;
    altitude: string;
    attach_id: string;
    presence_last_turn: number | string | null;
    handle: boolean;
    kiro: boolean;
    rest_state: string | null;
    rest_seq: number | string | null;
    rest_at: string | Date | null;
    ended_seq: number | string | null;
    written_seq: number | string | null;
    written_at: string | Date | null;
    open_work: boolean;
  };

  /** A row of `exploration_latest`, with its standing's newest rest and its first prompt. */
  type LatestRow = {
    session_id: string;
    last_at: string | Date | null;
    wake_type: string | null;
    wake_seq: number | string | null;
    wake_at: string | Date | null;
    wake_todo: string | null;
    wake_loose_end: boolean | null;
    wake_delivered: string | null;
    wake_from: string | null;
    routed_type: string | null;
    routed_at: string | Date | null;
    routed_todo: string | null;
    routed_loose_end: boolean | null;
    routed_delivered: string | null;
    rest_seq: number | string | null;
    prompt: string | null;
  };

  /**
   * A scope's standings as `exploration_standings` keeps them: its rows at
   * the scope's places, newest first, with whether each has an open todo, a
   * seek of `idx_todos_open_creator`'s few pages. A row is an exploration's
   * by `afk_explores`, the step's own reading of `OFF_EXPLORATIONS`.
   */
  async function keptStandings(scope: SessionScope, opts: { waitingOnYou?: boolean; askingUnstarted?: boolean }): Promise<StandingRow[]> {
    if (scope.kind !== "explorations") throw new Error(`exploration standings are kept for explorations, not a ${scope.kind} scope`);
    const parts = [
      `((k.altitude = 'client') OR (k.altitude = 'product' AND k.attach_id IN (SELECT id FROM products WHERE status = 'active')))`,
      ...(opts.waitingOnYou ? ["k.presence_last_turn = 1"] : []),
      ...(opts.askingUnstarted ? [ASKING_UNSTARTED] : []),
    ];
    const args: unknown[] = [];
    if (scope.products.length + scope.clients.length > 0) {
      parts.push(
        `((k.altitude = 'product' AND k.attach_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)) OR (k.altitude = 'client' AND k.attach_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)))`,
      );
      args.push(JSON.stringify(scope.products), JSON.stringify(scope.clients));
    }
    return (await db
      .prepare(
        `SELECT k.session_id AS id, k.created_at, k.altitude, k.attach_id, k.presence_last_turn, k.handle, k.kiro,
                k.rest_state, k.rest_seq, k.rest_at, k.ended_seq, k.written_seq, k.written_at,
                EXISTS (SELECT 1 FROM todos t WHERE t.creator_session_id = k.session_id AND t.state = 'open') AS open_work
           FROM exploration_standings k
          WHERE ${parts.join(" AND ")}
          ORDER BY k.created_at DESC, k.session_id DESC`,
      )
      .all(...args)) as StandingRow[];
  }

  /**
   * An exploration, at product or client altitude (AFK-14835), whose newest
   * rest asks a person after a turn no person started, with no person's End
   * and nothing a person wrote after that rest, holding its resume handle
   * (AFK-13839). The scope's own clause already keeps it to those two.
   */
  const ASKING_UNSTARTED = `COALESCE(k.presence_last_turn, 0) = 0 AND k.rest_state = 'needs_you' AND k.handle
            AND (k.ended_seq IS NULL OR k.ended_seq < k.rest_seq) AND (k.written_seq IS NULL OR k.written_seq < k.rest_seq)`;

  /**
   * These sessions' standings: a role session's as `role_standings` keeps it
   * (AFK-10422), a seek of its key, and any other's from its events, newest
   * born first as either read orders them.
   */
  async function standingsOf(ids: string[], opts: { waitingOnYou?: boolean }): Promise<StandingRow[]> {
    const kept = (await db
      .prepare(
        `SELECT k.session_id AS id, k.created_at, k.altitude, k.attach_id, k.presence_last_turn, k.handle, k.kiro,
                k.rest_state, k.rest_seq, k.rest_at, k.ended_seq, k.written_seq, k.written_at,
                EXISTS (SELECT 1 FROM todos t WHERE t.creator_session_id = k.session_id AND t.state = 'open') AS open_work
           FROM role_standings k
          WHERE k.session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
                ${opts.waitingOnYou ? "AND k.presence_last_turn = 1" : ""}`,
      )
      .all(JSON.stringify(ids))) as StandingRow[];
    const have = new Set(kept.map((r) => r.id));
    const sought = await seekStandings(ids.filter((id) => !have.has(id)), opts);
    if (kept.length === 0) return sought;
    const born = (r: StandingRow) => new Date(r.created_at).getTime();
    return [...kept, ...sought].sort((a, b) => born(b) - born(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  }

  /** These sessions' standings from their events: each read one seek on `(session_id, type, seq)` from its birth on (`BORN`). */
  async function seekStandings(ids: string[], opts: { waitingOnYou?: boolean }): Promise<StandingRow[]> {
    if (ids.length === 0) return [];
    const filters = [
      "s.id IN (SELECT value FROM json_array_elements_text(?::json) AS value)",
      ...(opts.waitingOnYou ? ["s.presence_last_turn = 1"] : []),
    ];
    const rows = (await db
      .prepare(
        `SELECT s.id, s.created_at, s.altitude, s.attach_id, s.presence_last_turn, s.cli_session_id IS NOT NULL AS handle,
                COALESCE(left(s.cli_session_id, 5) = 'sess_', false) AS kiro,
                r.payload ->> 'state' AS rest_state, r.seq AS rest_seq, r.created_at AS rest_at,
                e.seq AS end_seq, wt.seq AS typed_seq, wt.created_at AS typed_at,
                wa.seq AS answered_seq, wa.created_at AS answered_at, ws.seq AS sat_seq, ws.created_at AS sat_at,
                EXISTS (SELECT 1 FROM todos t WHERE t.creator_session_id = s.id AND t.state = 'open') AS open_work
           FROM sessions s
           LEFT JOIN LATERAL (SELECT payload, seq, created_at FROM session_events
                               WHERE session_id = s.id AND type = 'rest' AND ${BORN} ORDER BY seq DESC LIMIT 1) r ON true
           LEFT JOIN LATERAL (SELECT seq FROM session_events
                               WHERE session_id = s.id AND type = 'session_ended' AND payload ->> 'by' = 'you' AND ${BORN}
                               ORDER BY seq DESC LIMIT 1) e ON true
           LEFT JOIN LATERAL (SELECT seq, created_at FROM session_events
                               WHERE session_id = s.id AND type = 'user_input' AND ${BORN} ORDER BY seq DESC LIMIT 1) wt ON true
           LEFT JOIN LATERAL (SELECT seq, created_at FROM session_events
                               WHERE session_id = s.id AND type = 'question_answered' AND ${BORN} ORDER BY seq DESC LIMIT 1) wa ON true
           LEFT JOIN LATERAL (SELECT seq, created_at FROM session_events
                               WHERE session_id = s.id AND type = 'sitting_answered' AND ${BORN} ORDER BY seq DESC LIMIT 1) ws ON true
          WHERE ${filters.join(" AND ")}
          ORDER BY s.created_at DESC, s.id DESC`,
      )
      .all(JSON.stringify(ids))) as (Omit<StandingRow, "ended_seq" | "written_seq" | "written_at"> & {
      end_seq: number | string | null;
      typed_seq: number | string | null;
      typed_at: string | Date | null;
      answered_seq: number | string | null;
      answered_at: string | Date | null;
      sat_seq: number | string | null;
      sat_at: string | Date | null;
    })[];
    return rows.map(({ end_seq, typed_seq, typed_at, answered_seq, answered_at, sat_seq, sat_at, ...r }) => {
      // A person's newest write: a message, or an answer on a live or a
      // stored card, each read by its own seek and the newest kept.
      const written = [
        { seq: typed_seq, at: typed_at },
        { seq: answered_seq, at: answered_at },
        { seq: sat_seq, at: sat_at },
      ]
        .filter((w) => w.seq !== null)
        .sort((a, b) => Number(b.seq) - Number(a.seq))[0];
      return { ...r, ended_seq: end_seq, written_seq: written?.seq ?? null, written_at: written?.at ?? null };
    });
  }

  /**
   * The explorations at a scope that a search matches (AFK-1594), every word
   * somewhere: in its title, its first prompt or its own ref, or in the ref
   * of a todo it filed or an epic it made, or the name of a product it made.
   * Words are ANDed, and each is a case-blind substring, as Todos' search is
   * (AFK-833), but for a word that is a whole ref, which matches refs whole. Over the whole scope, since Delivering and Done page.
   */
  async function explorationsMatching(scope: SessionScope, words: string[]): Promise<Set<string>> {
    const where = scopeWhere(scope);
    // A whole ref (`afk-4`) names that one, never AFK-40 to AFK-49 as well;
    // any other word is a substring of the ref, as of the text.
    const ref = (column: string, w: string) =>
      /^[a-z][a-z0-9]*-\d+$/i.test(w)
        ? { sql: `upper(${column}) = ?`, arg: w.toUpperCase() }
        : { sql: `${column} ILIKE ? ESCAPE '\\'`, arg: likeContains(w) };
    const parts = words.map((w) => {
      const own = ref("s.ref", w);
      const todo = ref("t.ref", w);
      const epic = ref("ep.ref", w);
      return {
        sql: `(s.title ILIKE ? ESCAPE '\\' OR ${own.sql} OR p.text ILIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM todos t WHERE t.creator_session_id = s.id AND ${todo.sql})
          OR EXISTS (SELECT 1 FROM epics ep WHERE ep.creator_session_id = s.id AND ${epic.sql})
          OR EXISTS (SELECT 1 FROM products pr WHERE pr.creator_session_id = s.id AND pr.name ILIKE ? ESCAPE '\\'))`,
        args: [likeContains(w), own.arg, likeContains(w), todo.arg, epic.arg, likeContains(w)],
      };
    });
    const rows = (await db
      .prepare(
        `SELECT s.id
           FROM sessions s
           LEFT JOIN LATERAL (SELECT payload ->> 'text' AS text FROM session_events
                               WHERE session_id = s.id AND type = 'user_input' ORDER BY seq LIMIT 1) p ON true
          WHERE ${[where.sql, ...parts.map((p) => p.sql)].join(" AND ")}`,
      )
      .all(...where.args, ...parts.flatMap((p) => p.args))) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Every exploration ever started — each product and client session, oldest
   * first, whatever it is attached to. The global Explorations screen's one
   * read (AFK-323): it lists every place at once, so there is no attachment to
   * key on. Deleted by AFK-216 when the board stopped listing explorations,
   * and restored here for a screen that is nothing but them.
   *
   * Unfiltered on purpose. Which of these rows are shown — active products
   * only, plus whichever one a link names — is the assembly's business
   * (`listExplorations`), and it needs the whole set to answer either.
   */
  async function listExplorationSessions(): Promise<HarnessSession[]> {
    const rows = (await db
      .prepare(
        "SELECT * FROM sessions WHERE altitude IN ('product', 'client') ORDER BY created_at",
      )
      .all()) as SessionRow[];
    return rows.map(toSession);
  }

  /**
   * Every session working a product: the product's own, plus its todos'.
   *
   * One list because "who is in this workspace right now" is the question
   * concurrency made worth asking: a todo session and an exploration merge
   * into the same main, so the products index counts them together. A surface
   * that shows one kind filters it — the Todos tab's pane and Activity keep the
   * todo sessions, and a product's explorations are `listSessionsFor`'s
   * (AFK-148).
   */
  async function listSessionsInProduct(productId: string): Promise<HarnessSession[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM sessions
          WHERE (altitude = 'product' AND attach_id = ?)
             OR (altitude = 'todo'
                 AND attach_id IN (SELECT id FROM todos WHERE product_id = ?))
          ORDER BY created_at`,
      )
      .all(productId, productId)) as SessionRow[];
    return rows.map(toSession);
  }

  /** These sessions by id, in one statement (AFK-721). An id with no row is absent. */
  async function sessionsByIds(ids: string[]): Promise<Map<string, HarnessSession>> {
    const out = new Map<string, HarnessSession>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare("SELECT * FROM sessions WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
      .all(JSON.stringify([...new Set(ids)]))) as SessionRow[];
    for (const row of rows) out.set(row.id, toSession(row));
    return out;
  }

  /**
   * Every session on these todos, oldest first, in one statement (AFK-721):
   * what a board reads for its cards' history, where it read every session
   * its products had ever had to find them.
   */
  async function listSessionsOnTodos(todoIds: string[]): Promise<HarnessSession[]> {
    if (todoIds.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT * FROM sessions
          WHERE altitude = 'todo'
            AND attach_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY created_at`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as SessionRow[];
    return rows.map(toSession);
  }

  async function setSessionStatus(id: string, status: SessionStatus): Promise<void> {
    await db.prepare("UPDATE sessions SET status = ? WHERE id = ?").run(status, id);
  }

  /**
   * A live session's status and its `status` event, in one statement
   * (AFK-726): the row a board reads and the event its transcript folds,
   * written together, nudging as both writes would have, its NOTIFY in the
   * same statement (AFK-3417).
   */
  async function recordSessionStatus(id: string, status: SessionStatus): Promise<SessionEvent> {
    const payload = { status };
    const row = (await db
      .prepare(
        `WITH changed AS (UPDATE sessions SET status = @status WHERE id = @id),
         stored AS (
           INSERT INTO session_events (session_id, type, payload)
           SELECT @id, 'status', @payload::json FROM (${IN_SEQ_ORDER}) AS ordered
           RETURNING seq, created_at, type, payload
         ), ${SIEM_POINTERS}
         SELECT seq, created_at, ${NOTIFIES} AS notified FROM stored`,
      )
      .get({ id, status, payload: JSON.stringify(payload), lock: SESSION_EVENTS_LOCK })) as {
      seq: number;
      created_at: string;
    };
    return { seq: row.seq, sessionId: id, type: "status", payload, createdAt: row.created_at };
  }

  /**
   * Record the CLI's session id — the resume handle. Written on every init
   * message, so a resume that forks to a new CLI id keeps the row current.
   */
  async function setSessionCliId(id: string, cliSessionId: string): Promise<void> {
    await db.prepare("UPDATE sessions SET cli_session_id = ? WHERE id = ?").run(
      cliSessionId,
      id,
    );
  }

  /**
   * Forget the resume handle Claude Code said it no longer has (AFK-2212),
   * only while the row still holds that one: an `init` since wrote a live
   * handle, which is not forgotten. Whether it was.
   */
  async function forgetSessionCliId(id: string, cliSessionId: string): Promise<boolean> {
    return (
      await db.prepare("UPDATE sessions SET cli_session_id = NULL WHERE id = ? AND cli_session_id = ?").run(id, cliSessionId)
    ).changes > 0;
  }

  /**
   * The Claude account this session's process was spawned on (AFK-1133),
   * written at every spawn. An adopted runner reads it back, so a client
   * moved to another account since keeps its live session on the old one,
   * as AFK-427 says, through a restart too. No foreign key: an account
   * gone since still names who paid for the turns.
   */
  /**
   * Which kind of Verify this session is (AFK-2008), written by its start
   * before it claims its round, so every reader asks `roundOfSession` rather
   * than probing three tables in an order of its own.
   */
  async function setSessionVerifyKind(id: string, kind: VerifyKind): Promise<void> {
    await db.prepare("UPDATE sessions SET verify_kind = ? WHERE id = ?").run(kind, id);
  }

  /** The kind its start wrote, or null: not a Verify, or a row written without one (a hub's old leader). */
  async function sessionVerifyKindOf(id: string): Promise<VerifyKind | null> {
    const r = (await db.prepare("SELECT verify_kind FROM sessions WHERE id = ?").get(id)) as { verify_kind: string | null } | undefined;
    return (VERIFY_KINDS as readonly string[]).includes(r?.verify_kind ?? "") ? (r!.verify_kind as VerifyKind) : null;
  }

  async function setSessionSpawnAccount(id: string, accountId: string): Promise<void> {
    await prepareQuietly(db, "UPDATE sessions SET spawn_account_id = ? WHERE id = ?", RUNNER_BOOKKEEPING).run(accountId, id);
  }

  /**
   * Whether this session reaches afk's tools as a shell command (AFK-7507),
   * recorded once: the first call writes `wanted`, and every later call reads
   * back what the first wrote, so a revive runs the way its first spawn ran.
   * Null where no such session.
   */
  async function recordSessionToolsByCommand(id: string, wanted: boolean): Promise<boolean | null> {
    const row = (await db
      .prepare("UPDATE sessions SET tools_by_command = COALESCE(tools_by_command, ?) WHERE id = ? RETURNING tools_by_command")
      .get(wanted, id)) as { tools_by_command: boolean | null } | undefined;
    return row ? row.tools_by_command === true : null;
  }

  /**
   * Mark this session waiting on its account's usage window until `until`
   * (AFK-1230): its last turn ended on the limit. The Inbox counts it on
   * the account's line, and the ready sweep wakes it once `until` passes.
   */
  async function markSessionLimited(id: string, accountId: string, until: string): Promise<void> {
    await db.prepare("UPDATE sessions SET limited_until = ?, limited_account_id = ? WHERE id = ?").run(until, accountId, id);
  }

  /** Lift the mark: the session was woken at the reset, or a turn of it began. No write where none stood. */
  async function clearSessionLimited(id: string): Promise<boolean> {
    return (
      (await db
        .prepare("UPDATE sessions SET limited_until = NULL, limited_account_id = NULL WHERE id = ? AND limited_until IS NOT NULL")
        .run(id)).changes > 0
    );
  }

  /** Every session marked waiting on a usage window, the soonest reset first. */
  async function listLimitedSessions(): Promise<(HarnessSession & { limitedUntil: string; limitedAccountId: string })[]> {
    const rows = (await db
      .prepare(
        `SELECT id, altitude, attach_id, ref, title, status, cli_session_id, mode, created_at, owner_person_id, owner_person_name,
                limited_until, limited_account_id
           FROM sessions WHERE limited_until IS NOT NULL ORDER BY limited_until, id`,
      )
      .all()) as (SessionRow & { limited_until: string; limited_account_id: string })[];
    return rows.map((r) => ({ ...toSession(r), limitedUntil: r.limited_until, limitedAccountId: r.limited_account_id }));
  }

  /**
   * The Dos whose window rest outlived their mark (AFK-7651): the todo is
   * on Activity, resting `blocked` until after `now` at exactly the reset
   * its Do's newest `account_limited` event names, and no Do on it carries
   * a mark. That event stands in for the mark that was lifted. One seek on
   * `(session_id, type, seq)` per resting Do.
   */
  async function listUnmarkedWindowRests(now: string): Promise<{ sessionId: string; todoId: string; accountId: string; until: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT s.id, t.id AS todo_id, t.rest_at, e.payload ->> 'accountId' AS account_id, e.payload ->> 'until' AS until
           FROM todos t
           JOIN sessions s ON s.altitude = 'todo' AND s.attach_id = t.id AND s.mode = 'do'
           JOIN LATERAL (SELECT payload FROM session_events
                          WHERE session_id = s.id AND type = 'account_limited' ORDER BY seq DESC LIMIT 1) e ON true
          WHERE t.on_activity_at IS NOT NULL AND t.state = 'open' AND t.rest_for = 'blocked' AND t.rest_at > ?::timestamptz
            AND NOT EXISTS (SELECT 1 FROM sessions m WHERE m.altitude = 'todo' AND m.attach_id = t.id AND m.limited_until IS NOT NULL)`,
      )
      .all(now)) as { id: string; todo_id: string; rest_at: string | Date; account_id: string | null; until: string | null }[];
    return rows
      .filter((r) => r.account_id && r.until && Date.parse(r.until) === new Date(r.rest_at).getTime())
      .map((r) => ({ sessionId: r.id, todoId: r.todo_id, accountId: r.account_id!, until: r.until! }));
  }

  /**
   * The accounts each client's live sessions were spawned on (AFK-2758): a
   * cell's gateway holds a Claude slot for each. A session at All clients,
   * under no client, is in none.
   */
  async function liveSpawnAccountsByClient(): Promise<Map<string, Set<string>>> {
    const rows = (await db
      .prepare(
        `SELECT DISTINCT
                CASE s.altitude
                  WHEN 'client' THEN s.attach_id
                  WHEN 'product' THEN (SELECT client_id FROM products WHERE id = s.attach_id)
                  WHEN 'todo' THEN (SELECT p.client_id FROM todos t JOIN products p ON p.id = t.product_id WHERE t.id = s.attach_id)
                END AS client_id,
                s.spawn_account_id AS account_id
           FROM sessions s
          WHERE s.spawn_account_id IS NOT NULL AND s.status NOT IN ('ended', 'error')`,
      )
      .all()) as { client_id: string | null; account_id: string }[];
    const out = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!r.client_id) continue;
      const set = out.get(r.client_id) ?? new Set<string>();
      set.add(r.account_id);
      out.set(r.client_id, set);
    }
    return out;
  }

  /**
   * Whether an unended session of a client was spawned on an account: the
   * one use the gateway's sweep reads again just before it writes a dropped
   * slot empty (AFK-7954), since a dispatch records its spawn account before
   * it writes the slot.
   */
  async function accountLiveForClient(clientId: string, accountId: string): Promise<boolean> {
    const row = await db
      .prepare(
        `SELECT 1 AS live
           FROM sessions s
          WHERE s.spawn_account_id = ? AND s.status NOT IN ('ended', 'error')
            AND CASE s.altitude
                  WHEN 'client' THEN s.attach_id
                  WHEN 'product' THEN (SELECT client_id FROM products WHERE id = s.attach_id)
                  WHEN 'todo' THEN (SELECT p.client_id FROM todos t JOIN products p ON p.id = t.product_id WHERE t.id = s.attach_id)
                END = ?
          LIMIT 1`,
      )
      .get(accountId, clientId);
    return !!row;
  }

  /**
   * How many sessions spawned on this account are mid-turn now (AFK-6742):
   * starting, running, asking or retrying, so a turn's ledger row is still
   * to come.
   */
  async function busyOnAccount(accountId: string): Promise<number> {
    const row = (await db
      .prepare(
        `SELECT count(*)::int AS n FROM sessions
          WHERE spawn_account_id = ? AND status IN ('starting', 'running', 'awaiting_permission', 'retrying', 'compacting')`,
      )
      .get(accountId)) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** The account its last spawn ran on, or null for a session spawned before AFK-1133. */
  async function sessionSpawnAccount(id: string): Promise<string | null> {
    const row = (await db.prepare("SELECT spawn_account_id FROM sessions WHERE id = ?").get(id)) as
      | { spawn_account_id: string | null }
      | undefined;
    return row?.spawn_account_id ?? null;
  }

  /**
   * A fresh runner for this session (AFK-659): the hash of the token minted
   * for it, and nothing known yet of where it is or what it has said. A
   * runner left over from an earlier start presents the old token, and is
   * refused from here on. Null when its runner is over, which refuses every
   * token.
   */
  async function setSessionRunner(id: string, tokenHash: string | null): Promise<void> {
    await prepareQuietly(
      db,
      "UPDATE sessions SET runner_token_hash = ?, runner_pid = NULL, runner_port = NULL, runner_seq = 0 WHERE id = ?",
      RUNNER_BOOKKEEPING,
    ).run(tokenHash, id);
  }

  /**
   * Over for this runner only (AFK-819): its hash cleared where the session
   * still holds it, and left alone where a newer runner's has replaced it,
   * so a link retired late never refuses the runner that took over.
   */
  async function clearSessionRunner(id: string, tokenHash: string): Promise<void> {
    await prepareQuietly(
      db,
      "UPDATE sessions SET runner_token_hash = NULL, runner_pid = NULL, runner_port = NULL, runner_seq = 0 WHERE id = ? AND runner_token_hash = ?",
      RUNNER_BOOKKEEPING,
    ).run(id, tokenHash);
  }

  /** Where this session's runner is, from its hello. */
  async function noteRunnerHello(id: string, pid: number, port: number): Promise<void> {
    await prepareQuietly(db, "UPDATE sessions SET runner_pid = ?, runner_port = ? WHERE id = ?", RUNNER_BOOKKEEPING).run(
      pid,
      port,
      id,
    );
  }

  /**
   * What a session moved for memory asks for from now on (AFK-2624), in
   * bytes: null where nothing has moved it.
   */
  async function sessionMovedBytes(id: string): Promise<number | null> {
    const row = (await db.prepare("SELECT moved_bytes FROM sessions WHERE id = ?").get(id)) as { moved_bytes: string | number | null } | undefined;
    return row?.moved_bytes == null ? null : Number(row.moved_bytes);
  }

  async function setSessionMovedBytes(id: string, bytes: number): Promise<void> {
    await db.prepare("UPDATE sessions SET moved_bytes = ? WHERE id = ?").run(Math.round(bytes), id);
  }

  /**
   * How often a session's pod has been preempted in its life (AFK-7449): its
   * `pod_ended` events for a preemption, sought on `(session_id, type, seq)`.
   */
  async function sessionPreemptions(id: string): Promise<number> {
    const row = (await db
      .prepare("SELECT count(*) AS n FROM session_events WHERE session_id = ? AND type = 'pod_ended' AND payload->>'reason' = 'preempted'")
      .get(id)) as { n: string | number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * What a session's cell was last asked to give it (AFK-2625): its newest
   * `cell_sized` payload, sought on `(session_id, type, seq)`, or null where
   * its cell never placed it by Kubernetes.
   */
  async function sessionCellSized(id: string): Promise<CellSized | null> {
    const row = (await db
      .prepare("SELECT payload FROM session_events WHERE session_id = ? AND type = ? ORDER BY seq DESC LIMIT 1")
      .get(id, CELL_SIZED_EVENT)) as { payload: unknown } | undefined;
    if (!row) return null;
    return (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as CellSized;
  }

  /**
   * Who last changed a session's owner, where a person did (AFK-13841): its
   * newest `owner_changed` event's `by`, sought on `(session_id, type, seq)`.
   * Null where nobody is recorded, as after a first answer took it.
   */
  async function lastOwnerChangedBy(id: string): Promise<Actor | null> {
    const row = (await db
      .prepare("SELECT payload FROM session_events WHERE session_id = ? AND type = 'owner_changed' ORDER BY seq DESC LIMIT 1")
      .get(id)) as { payload: unknown } | undefined;
    const payload = (typeof row?.payload === "string" ? JSON.parse(row.payload) : row?.payload) as { by?: Actor } | undefined;
    return payload?.by?.id ? { id: payload.by.id, name: payload.by.name } : null;
  }

  /** The last outbox entry applied from this session's runner. */
  async function setRunnerSeq(id: string, seq: number): Promise<void> {
    await prepareQuietly(db, "UPDATE sessions SET runner_seq = ? WHERE id = ?", RUNNER_BOOKKEEPING).run(seq, id);
  }

  /**
   * Whether the user is in this session's turn (AFK-741), as the live
   * session last held it: `presentFor`, `typedIntoTurn` and `lastTurnUsers`
   * (AFK-588, AFK-685). Kept on the row beside the runner so a server that
   * adopts the runner carries on with what the last one knew.
   */
  async function setSessionPresence(id: string, presence: SessionPresence): Promise<void> {
    await db
      .prepare("UPDATE sessions SET presence_for = ?, presence_typed = ?, presence_last_turn = ?, presence_people = ? WHERE id = ?")
      .run(presence.presentFor, presence.typedIntoTurn ? 1 : 0, presence.lastTurnUsers ? 1 : 0, presence.people?.length ? JSON.stringify(presence.people) : null, id);
  }

  /** What `setSessionPresence` last wrote, or nobody present where it never has. */
  async function sessionPresence(id: string): Promise<SessionPresence> {
    const row = (await db
      .prepare("SELECT presence_for, presence_typed, presence_last_turn, presence_people FROM sessions WHERE id = ?")
      .get(id)) as { presence_for: number; presence_typed: number; presence_last_turn: number; presence_people: string | null } | undefined;
    return {
      presentFor: Number(row?.presence_for ?? 0),
      typedIntoTurn: Boolean(Number(row?.presence_typed ?? 0)),
      lastTurnUsers: Boolean(Number(row?.presence_last_turn ?? 0)),
      ...(row?.presence_people ? { people: JSON.parse(row.presence_people) as string[] } : {}),
    };
  }

  /**
   * The reading this session last came to rest with (AFK-752): its newest
   * `rest` event, with whether anybody had looked, or null where a turn has
   * begun since — a `status` other than `idle` after it — or it never had
   * one. A server adopting an idle runner reads it back, where it would
   * otherwise begin with no reading and the session would read as asking.
   */
  async function lastRest(sessionId: string): Promise<SessionRest | null> {
    const row = (await db
      .prepare(
        `SELECT r.seq, r.payload, s.rest_read_seq, s.rest_read_people FROM session_events r JOIN sessions s ON s.id = r.session_id
          WHERE r.session_id = ? AND r.type = 'rest'
            AND NOT EXISTS (
              SELECT 1 FROM session_events x
               WHERE x.session_id = r.session_id AND x.seq > r.seq AND x.type = 'status'
                 AND x.payload ->> 'status' <> 'idle'
            )
          ORDER BY r.seq DESC LIMIT 1`,
      )
      .get(sessionId)) as
      | { seq: number | string; payload: unknown; rest_read_seq: number | string | null; rest_read_people: unknown }
      | undefined;
    if (!row) return null;
    const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
    return restOf(payload, Number(row.rest_read_seq ?? 0) >= Number(row.seq), readersAt(row.rest_read_people, row.seq));
  }

  /**
   * A session's newest `disk_filling` or `disk_eased` event (AFK-9717), on
   * the `(session_id, type, seq)` index: whether a restart finds it inside a
   * filling of its disk, and how far that filling has gone, so it neither
   * tells nor moves it again. Null where it has none.
   */
  async function lastDiskEvent(sessionId: string): Promise<{ type: string; payload: Record<string, unknown>; at: string } | null> {
    const row = (await db
      .prepare(
        `SELECT type, payload, created_at FROM session_events
          WHERE session_id = ? AND type IN ('disk_filling', 'disk_eased')
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId)) as { type: string; payload: unknown; created_at: string | Date } | undefined;
    if (!row) return null;
    const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
    return { type: row.type, payload: (payload ?? {}) as Record<string, unknown>, at: new Date(row.created_at).toISOString() };
  }

  /**
   * Put a disk filling's tell back (AFK-9717, the lost-tells sweep): where the
   * session's newest disk event is still the `disk_filling` of the filling
   * begun at `since`, a `disk_eased` ends it, so the next reading past the
   * share tells it again. How many it changed.
   */
  async function easeDiskFilling(sessionId: string, since: string): Promise<number> {
    const last = await lastDiskEvent(sessionId);
    const told = (last?.payload as { told?: { since?: unknown } } | undefined)?.told;
    if (last?.type !== "disk_filling" || told?.since !== since) return 0;
    await appendSessionEvent(sessionId, "disk_eased", { at: new Date().toISOString(), putBack: true });
    return 1;
  }

  /**
   * When a session last called the model: its newest stored `assistant`
   * message or `result`, read back on the `(session_id, seq)` index. Null
   * where it never did. What the pick's warm rule reads (AFK-2754), never
   * the newest event, which a revive's own wake writes; and never only the
   * last turn's end, which a runner lost mid-turn never writes (AFK-12431).
   * The SDK's `<synthetic>` stand-in for an API error answers no call.
   */
  async function lastModelCallAt(sessionId: string): Promise<string | null> {
    const row = (await db
      .prepare(
        `SELECT created_at FROM session_events
          WHERE session_id = ? AND type = 'sdk' AND payload ->> 'type' IN ('assistant', 'result')
            AND (payload -> 'message' ->> 'model') IS DISTINCT FROM '<synthetic>'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId)) as { created_at: string | Date } | undefined;
    return row ? new Date(row.created_at).toISOString() : null;
  }

  /**
   * Whether a session's last turn ended without a word of its own
   * (AFK-9176): no main-thread assistant text between the newest stored
   * `result` and the one before it, as the live turn end's record reads
   * that span. A compaction in it is no word either (AFK-9269): a
   * compacted turn that began on a rest carries it, so the adoption, which
   * reads this only where no rest stands, meets one that began on none.
   * False where no turn ever ended, or one began since the newest ended.
   * What an adoption reads for a role's session left with no rest by a
   * turn that said nothing before the turn end gave such a turn one.
   */
  async function lastTurnSaidNothing(sessionId: string): Promise<boolean> {
    const end = (await db
      .prepare(`SELECT max(seq) AS seq FROM session_events WHERE session_id = ? AND type = 'sdk' AND payload ->> 'type' = 'result'`)
      .get(sessionId)) as { seq: number | string | null } | undefined;
    if (end?.seq == null) return false;
    // A turn begun since, which never ended, is not one that said nothing.
    const since = (await db
      .prepare(`SELECT 1 AS one FROM session_events WHERE session_id = ? AND type = 'status' AND payload ->> 'status' = 'running' AND seq > ? LIMIT 1`)
      .get(sessionId, end.seq)) as { one: number } | undefined;
    if (since) return false;
    // The turn is what the result before it left off, as the live turn end's record is.
    const began = (await db
      .prepare(`SELECT max(seq) AS seq FROM session_events WHERE session_id = ? AND type = 'sdk' AND payload ->> 'type' = 'result' AND seq < ?`)
      .get(sessionId, end.seq)) as { seq: number | string | null } | undefined;
    // Read a page of TOLD_ROWS at a time, to the turn's end (AFK-8984).
    const page = db.prepare(
      `SELECT seq, payload FROM session_events
        WHERE session_id = ? AND type = 'sdk' AND seq > ? AND seq < ?
          AND payload ->> 'type' = 'assistant' AND payload ->> 'parent_tool_use_id' IS NULL
        ORDER BY seq LIMIT ${TOLD_ROWS}`,
    );
    for (let from = Number(began?.seq ?? 0); ; ) {
      const rows = (await page.all(sessionId, from, end.seq)) as { seq: number | string; payload: string | Record<string, unknown> }[];
      if (rows.some((r) => saidIn(r.payload))) return false;
      if (rows.length < TOLD_ROWS) return true;
      from = Number(rows.at(-1)!.seq);
    }
  }

  /**
   * The task level a session's CLI process last announced (AFK-1176): see
   * `TaskLevel`. Null where no `init` was ever stored.
   *
   * The process is the one `cliProcessOf` names (AFK-9520): its socket, or
   * the runner's `CLI_PROCESS_FIELD` stamp. Every turn opens with an `init`, so
   * the level is the newest one since that process's *first* init — the one
   * after the newest init that named another process or none.
   */
  async function lastTaskLevel(sessionId: string): Promise<TaskLevel | null> {
    const init = (await db
      .prepare(
        `SELECT seq, ${CLI_PROCESS_SQL} AS process, payload ->> 'messaging_socket_path' AS socket FROM session_events
          WHERE ${CLI_INIT_SQL} ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId)) as { seq: number | string; process: string | null; socket: string | null } | undefined;
    if (!init) return null;
    const since = await taskLevelSince(db, sessionId, init);
    const level = (await db
      .prepare(
        `SELECT payload FROM session_events
          WHERE session_id = ? AND seq > ? AND (type || '') = 'sdk'
            AND payload ->> 'subtype' = 'background_tasks_changed'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId, since)) as { payload: unknown } | undefined;
    const tasks = (parseEventPayload(level?.payload ?? null) as { tasks?: TaskLevel["tasks"] } | null)?.tasks ?? [];
    return { process: init.process ?? null, socket: init.socket || null, tasks };
  }

  /**
   * Who a session has sent a peer message to (AFK-1696): the `to` of every
   * `SendMessage` its model called, as it called it. `land` reads it to say
   * which overlapping sessions haven't heard from the caller yet.
   */
  async function peersMessaged(sessionId: string): Promise<string[]> {
    const rows = (await db
      .prepare(
        `SELECT DISTINCT b.value -> 'input' ->> 'to' AS "to" FROM session_events e
          CROSS JOIN LATERAL json_array_elements(
            CASE WHEN json_typeof(e.payload -> 'message' -> 'content') = 'array' THEN e.payload -> 'message' -> 'content' ELSE '[]'::json END
          ) b(value)
          WHERE e.session_id = ? AND (e.type || '') = 'sdk' AND e.payload ->> 'type' = 'assistant'
            AND b.value ->> 'type' = 'tool_use' AND b.value ->> 'name' = 'SendMessage'`,
      )
      .all(sessionId)) as { to: string | null }[];
    return rows.flatMap((r) => (r.to ? [r.to] : []));
  }

  /**
   * What a server adopting a runner needs to carry the ask nudge across
   * (AFK-862): when the session came to rest, and how many turns have begun
   * since its newest `ask_nudged`, or null where it was never nudged.
   *
   * It came to rest at its first `idle` status since its last other one: an
   * adopt writes `idle` again, and must not move the rest. A turn begins
   * where `running` follows `idle` or `starting`; a busy adopt's own
   * `running` follows `running`, and a permission's follows
   * `awaiting_permission`, and neither is a turn.
   */
  async function askNudgeRecord(sessionId: string): Promise<AskNudgeRecord> {
    const statusOf = "payload ->> 'status'";
    const lastOther = (await db
      .prepare(
        `SELECT seq FROM session_events WHERE session_id = ? AND type = 'status' AND ${statusOf} <> 'idle'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId)) as { seq: number | string } | undefined;
    const rested = (await db
      .prepare(
        `SELECT created_at FROM session_events WHERE session_id = ? AND seq > ? AND type = 'status' AND ${statusOf} = 'idle'
          ORDER BY seq LIMIT 1`,
      )
      .get(sessionId, Number(lastOther?.seq ?? 0))) as { created_at: string | Date } | undefined;
    const nudged = (await db
      .prepare("SELECT seq FROM session_events WHERE session_id = ? AND type = 'ask_nudged' ORDER BY seq DESC LIMIT 1")
      .get(sessionId)) as { seq: number | string } | undefined;
    let turnsSinceNudge: number | null = null;
    let carriedSinceAnswer = false;
    if (nudged) {
      const seq = Number(nudged.seq);
      const events = (await db
        .prepare(
          `SELECT type, ${statusOf} AS status, payload ->> 'carried' AS carried FROM session_events
            WHERE session_id = ? AND type IN ('status', 'rest')
            AND seq >= COALESCE((SELECT MAX(seq) FROM session_events WHERE session_id = ? AND type = 'status' AND seq < ?), ?)
            ORDER BY seq`,
        )
        .all(sessionId, sessionId, seq, seq)) as { type: string; status: string | null; carried: string | null }[];
      turnsSinceNudge = turnsBegun(events.filter((r) => r.type === "status").map((r) => r.status ?? ""));
      carriedSinceAnswer = carriedSinceFirstTurn(
        events.map((r) => (r.type === "status" ? { status: r.status ?? "" } : { carried: r.carried === "true" })),
      );
    }
    // Told nothing will wake it since that nudge (AFK-3840): how many turns since.
    let turnsSinceNoWake: number | null = null;
    const told = nudged
      ? ((await db
          .prepare("SELECT seq FROM session_events WHERE session_id = ? AND type = 'no_wake_told' AND seq > ? ORDER BY seq DESC LIMIT 1")
          .get(sessionId, Number(nudged.seq))) as { seq: number | string } | undefined)
      : undefined;
    if (told) {
      const seq = Number(told.seq);
      const statuses = (await db
        .prepare(
          `SELECT ${statusOf} AS status FROM session_events
            WHERE session_id = ? AND type = 'status'
            AND seq >= COALESCE((SELECT MAX(seq) FROM session_events WHERE session_id = ? AND type = 'status' AND seq < ?), ?)
            ORDER BY seq`,
        )
        .all(sessionId, sessionId, seq, seq)) as { status: string | null }[];
      turnsSinceNoWake = turnsBegun(statuses.map((r) => r.status ?? ""));
    }
    // Told by the ceiling since it last rested on anything but a real task (AFK-13477).
    const ceilingTold = !!(await db
      .prepare(
        `SELECT 1 FROM session_events WHERE session_id = ? AND type = 'ceiling_told' AND seq > COALESCE((SELECT MAX(seq) FROM session_events
          WHERE session_id = ? AND type = 'rest' AND NOT (payload ->> 'state' = 'waiting' AND COALESCE((payload ->> 'realTasks')::int, 0) > 0)), 0) LIMIT 1`,
      )
      .get(sessionId, sessionId));
    const at = rested?.created_at;
    return { restedAt: at == null ? null : new Date(at).toISOString(), turnsSinceNudge, carriedSinceAnswer, turnsSinceNoWake, ceilingTold };
  }

  /**
   * Someone has read this session's reading (AFK-752): marked at its newest
   * event, which the rest is at or before. Where the readers are people
   * (AFK-1132), only they are marked, beside the seq they read at, so one
   * person's look leaves another's report unread.
   */
  async function markRestRead(sessionId: string, people?: string[]): Promise<void> {
    if (!people) {
      await db
        .prepare("UPDATE sessions SET rest_read_seq = (SELECT MAX(seq) FROM session_events WHERE session_id = ?) WHERE id = ?")
        .run(sessionId, sessionId);
      return;
    }
    const at = ((await db.prepare("SELECT MAX(seq) AS seq FROM session_events WHERE session_id = ?").get(sessionId)) as { seq: number | string | null }).seq ?? 0;
    await db
      .prepare("UPDATE sessions SET rest_read_people = ?::jsonb WHERE id = ?")
      .run(JSON.stringify({ seq: Number(at), people }), sessionId);
  }

  /** This session's runner as last heard of, or null where it never had one. */
  async function runnerOf(
    id: string,
  ): Promise<{ tokenHash: string; pid: number | null; port: number | null; seq: number } | null> {
    const row = (await db
      .prepare("SELECT runner_token_hash, runner_pid, runner_port, runner_seq FROM sessions WHERE id = ?")
      .get(id)) as
      | { runner_token_hash: string | null; runner_pid: number | null; runner_port: number | null; runner_seq: number }
      | undefined;
    if (!row?.runner_token_hash) return null;
    return { tokenHash: row.runner_token_hash, pid: row.runner_pid, port: row.runner_port, seq: row.runner_seq };
  }

  /**
   * The session whose runner holds this token, by its hash (AFK-651): how the
   * sign-in gate lets a runner in from off this Mac. A session that is over
   * has had its hash cleared, so its token reads as nobody's.
   */
  async function sessionWithRunnerToken(tokenHash: string): Promise<string | null> {
    const row = (await db.prepare("SELECT id FROM sessions WHERE runner_token_hash = ?").get(tokenHash)) as
      | { id: string }
      | undefined;
    return row?.id ?? null;
  }

  /** Sessions not over whose runner was heard from, by its pid: what a boot must not call dead. */
  async function sessionsWithRunner(): Promise<{ id: string; pid: number; pull: boolean }[]> {
    return (
      (await db
        .prepare(
          "SELECT id, runner_pid, runner_port FROM sessions WHERE runner_pid IS NOT NULL AND status NOT IN ('ended','error')",
        )
        .all()) as { id: string; runner_pid: number; runner_port: number | null }[]
    ).map((r) => ({ id: r.id, pid: r.runner_pid, pull: r.runner_port === 0 }));
  }

  /** A finished tool call's result, kept under the id its runner retries it with. */
  async function runnerCallResult(sessionId: string, callId: string): Promise<string | null> {
    const row = (await db
      .prepare("SELECT result FROM runner_calls WHERE session_id = ? AND call_id = ?")
      .get(sessionId, callId)) as { result: string } | undefined;
    return row?.result ?? null;
  }

  /**
   * Note a tool call's start under its call id (AFK-11490), and read what is
   * kept of it: its result, where it has ended, and `lost`, how many servers
   * lost it mid-run without handing it over. A start finding the call held
   * by another process (`holder`) with no result counts that process's loss;
   * `holder` null is a server that counts no loss of its own, as one with no
   * lease does, or one handing over. A call that has ended keeps its row as
   * it is.
   */
  async function startRunnerCall(sessionId: string, callId: string, holder: string | null): Promise<{ result: string | null; lost: number }> {
    const row = (await prepareQuietly(
      db,
      `INSERT INTO runner_calls (session_id, call_id, result, holder, lost) VALUES (?, ?, NULL, ?, 0)
       ON CONFLICT (session_id, call_id) DO UPDATE SET
         lost = runner_calls.lost + CASE
           WHEN runner_calls.result IS NULL AND runner_calls.holder IS NOT NULL AND runner_calls.holder IS DISTINCT FROM excluded.holder THEN 1
           ELSE 0 END,
         holder = CASE WHEN runner_calls.result IS NULL THEN excluded.holder ELSE runner_calls.holder END
       RETURNING result, lost`,
      RUNNER_BOOKKEEPING,
    ).get(sessionId, callId, holder)) as { result: string | null; lost: number | string };
    return { result: row.result, lost: Number(row.lost) };
  }

  /** Hand over the calls `holder` is running (AFK-11490): a server stopping cleanly, so the next one's start counts no loss. */
  async function handOverRunnerCalls(holder: string): Promise<number> {
    return (
      await prepareQuietly(db, "UPDATE runner_calls SET holder = NULL WHERE holder = ? AND result IS NULL", RUNNER_BOOKKEEPING).run(holder)
    ).changes;
  }

  /** Keep a finished call's result for a day, which is far longer than any restart. */
  async function saveRunnerCall(sessionId: string, callId: string, result: string): Promise<void> {
    await prepareQuietly(
      db,
      `INSERT INTO runner_calls (session_id, call_id, result) VALUES (?, ?, ?)
       ON CONFLICT (session_id, call_id)
       DO UPDATE SET result = excluded.result, created_at = excluded.created_at`,
      RUNNER_BOOKKEEPING,
    ).run(sessionId, callId, result);
  }

  /** Forget calls kept longer than a day: the hourly runner-calls sweep's (AFK-718). */
  async function pruneRunnerCalls(): Promise<number> {
    return (
      await prepareQuietly(
        db,
        "DELETE FROM runner_calls WHERE created_at < statement_timestamp() - interval '1 day'",
        RUNNER_BOOKKEEPING,
      ).run()
    ).changes;
  }

  /**
   * The owner of a session's work, in one statement (AFK-1040): its todo's
   * for a Do, its own for anything else; null while unowned or not there.
   */
  async function ownerOfSessionWork(sessionId: string): Promise<Actor | null> {
    const row = (await db
      .prepare(
        `SELECT CASE WHEN s.altitude = 'todo' THEN t.owner_person_id ELSE s.owner_person_id END AS id,
                CASE WHEN s.altitude = 'todo' THEN t.owner_person_name ELSE s.owner_person_name END AS name
           FROM sessions s LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
          WHERE s.id = ?`,
      )
      .get(sessionId)) as { id: string | null; name: string | null } | undefined;
    return row?.id ? { id: row.id, name: row.name ?? "" } : null;
  }

  /**
   * Make a person this session's owner, or nobody (AFK-1040). A todo's
   * session reads its todo's owner instead, so this is for the rest: an
   * exploration, a pass, a role. With `onlyIf` true it writes only where
   * nobody owns it yet, so the first answer taking it wins, and with
   * `{ from }` only where the owner is still that person (AFK-13841).
   */
  async function setSessionOwner(id: string, owner: Actor | null, onlyIf: OwnerIf = false): Promise<HarnessSession | null> {
    const from = ownerFrom(onlyIf);
    await db
      .prepare(`UPDATE sessions SET owner_person_id = ?, owner_person_name = ? WHERE id = ?${from === undefined ? "" : " AND owner_person_id IS NOT DISTINCT FROM ?::text"}`)
      .run(owner?.id ?? null, owner?.name ?? null, id, ...(from === undefined ? [] : [from]));
    return getSession(id);
  }

  /**
   * Rename a session: what an exploration says it is, once it knows (AFK-175).
   * The prompt it was born titled with stays whole in its first `user_input`
   * event. Says whether there was a row to rename.
   */
  async function setSessionTitle(id: string, title: string): Promise<boolean> {
    return (await db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, id)).changes > 0;
  }

  /** A row that never carries a ref of its own (AFK-8224): a todo's, and a job's its profile marks `mintsNoRef`, at a product or a client (AFK-14297). */
  function takesNoRef(altitude: SessionAltitude, mode: string | null): boolean {
    return altitude === "todo" || ((altitude === "product" || altitude === "client") && REFLESS_JOBS.includes(productJobOf(mode)));
  }

  /**
   * The ref a session at this attachment is minted, or null at the todo
   * altitude, whose todo's ref already speaks for it. Written once because
   * two things mint under it: a birth, and the revival of a row born before
   * refs. Nor is a job its profile marks `mintsNoRef`: a Verify goes by
   * the ref of what it verifies (AFK-1746).
   */
  async function mintRefAt(altitude: SessionAltitude, attachId: string, mode: string | null): Promise<string | null> {
    if (takesNoRef(altitude, mode)) return null;
    return identity.allocateRef(
      (await identity.prefixAt(altitude === "client" ? { clientId: attachId } : { productId: attachId }))
        .prefix,
    );
  }

  type MintRow = Pick<SessionRow, "altitude" | "attach_id" | "ref" | "mode">;
  const mintRowStmt = db.prepare("SELECT altitude, attach_id, ref, mode FROM sessions WHERE id = ?");

  /**
   * Give a session born before refs the one it would have been born with, and
   * say what the row carries now (AFK-177). Called when a dead session is
   * revived, so only the old explorations still in use spend a number — the
   * ones nobody opens again never do, which is why this is not a backfill.
   *
   * A row that already has a ref, and a todo row, come back untouched and
   * spend nothing. The read and the write are one transaction, and the write
   * is guarded on `ref IS NULL`, so a second revival of the same row finds the
   * ref already there and a ref once written is never overwritten. The prefix
   * is the chain as it stands now: a rotated prefix names what is minted next,
   * and this is minted now. Null for a row that does not exist.
   *
   * Every revive passes here, so a plain read answers first, and only a row
   * with no ref that can take one opens the transaction (AFK-8224): the rest
   * wait their turn behind nobody's.
   */
  async function mintSessionRef(id: string): Promise<string | null> {
    const seen = (await mintRowStmt.get(id)) as MintRow | undefined;
    if (!seen) return null;
    if (seen.ref !== null) return seen.ref;
    if (takesNoRef(seen.altitude, seen.mode)) return null;
    return db.transaction(async () => {
      const row = (await mintRowStmt.get(id)) as MintRow | undefined;
      if (!row) return null;
      if (row.ref !== null) return row.ref;
      const ref = await mintRefAt(row.altitude, row.attach_id, row.mode);
      if (ref === null) return null;
      await db.prepare("UPDATE sessions SET ref = ? WHERE id = ? AND ref IS NULL").run(ref, id);
      return ref;
    })();
  }

  async function appendSessionEvent(
    sessionId: string,
    type: string,
    payload: unknown,
  ): Promise<SessionEvent> {
    // While the SIEM export is on (AFK-1061), the event's pointer is queued
    // in the same statement, and only then: a stream delta never is. So is
    // its NOTIFY (AFK-3417), rather than a statement of its own after it.
    const sql = `WITH stored AS (
                   INSERT INTO session_events (session_id, type, payload)
                   SELECT @id, @type, @payload::json FROM (${IN_SEQ_ORDER}) AS ordered
                   RETURNING seq, created_at, type, payload
                 ), ${SIEM_POINTERS}
                 SELECT seq, created_at, ${NOTIFIES} AS notified FROM stored`;
    // The SDK's own messages, deltas and all, are written quietly (AFK-504,
    // ADR 0032): they are nearly every row this table gets, they reach their
    // viewers over the session's SSE stream, and nothing a nudged view
    // fetches changes with them — so nudging for them only had every open
    // board refetch once a second while anything was working. Every other
    // event (status, permission, rest, grill, …) is a change a board shows,
    // and nudges as any write does.
    // Nor do they evict (AFK-729): a read memo over `session_events` would
    // otherwise recompute at every delta, and every view that reads one
    // (a stuck session's last words, an age) is bounded by the memo's 30 s net.
    const insert = type === "sdk" ? prepareQuietly(db, sql, { evicts: false }) : db.prepare(sql);
    const row = (await insert.get({
      id: sessionId,
      type,
      payload: jsonWithoutNul(JSON.stringify((type === "sdk" ? storedSdkMessage(payload) : payload) ?? null)),
      lock: SESSION_EVENTS_LOCK,
    })) as { seq: number; created_at: string };
    if (type === "sdk" && beganRequest(payload)) await heardBy(sessionId, row.created_at);
    if (type === "sdk") await heardIn(sessionId, namedHeard([payload]), row.created_at);
    return { seq: row.seq, sessionId, type, payload, createdAt: row.created_at };
  }

  /**
   * One delivery of a runner's outbox (AFK-726): its messages stored as `sdk`
   * events and `runner_seq` moved past them, in one statement, so an event
   * and its acknowledgement land together or not at all. A server that dies
   * after this statement has acked what it stored, and one that dies before
   * it has stored nothing, so the runner's resend is applied exactly once.
   *
   * Entries at or below the stored `runner_seq` are already applied and are
   * skipped here as well as in the link: a prefix, since a delivery's seqs
   * run on from each other. What comes back is the stored entries' events,
   * each beside the runner seq it came from, in order.
   *
   * Only for the runner whose token's hash the session still holds
   * (AFK-3188): a delivery from one that `takeOver` has replaced stores
   * nothing and leaves `runner_seq` alone. Its store could otherwise commit
   * after the new runner's reset to 0 and move `runner_seq` past seqs the
   * new runner has yet to send, which were then skipped as applied. The
   * hash is read from the row locked `FOR UPDATE`, never from the
   * statement's snapshot: under READ COMMITTED only the lock waits for a
   * reset in flight and reads the row as it committed.
   *
   * Quiet and evicting nothing, as the bookkeeping it carries is: every row
   * is an `sdk` event or `runner_seq`, and no cached read holds either.
   */
  async function appendRunnerDelivery(
    sessionId: string,
    tokenHash: string,
    entries: { seq: number; message: unknown }[],
  ): Promise<{ seq: number; event: SessionEvent }[]> {
    if (entries.length === 0) return [];
    const rows = (await prepareQuietly(
      db,
      `WITH ordered AS (${IN_SEQ_ORDER}),
       runner AS (
         SELECT s.runner_seq FROM ordered, sessions s
          WHERE s.id = @id AND s.runner_token_hash = @hash
          FOR UPDATE OF s
       ),
       fresh AS (
         SELECT e.seq, e.payload FROM runner, json_to_recordset(@entries::json) AS e(seq bigint, payload text)
          WHERE e.seq > runner.runner_seq
       ),
       stored AS (
         INSERT INTO session_events (session_id, type, payload)
         SELECT @id, 'sdk', fresh.payload::json FROM ordered, fresh ORDER BY fresh.seq
         RETURNING seq, created_at, type, payload
       ), ${SIEM_POINTERS},
       acked AS (
         UPDATE sessions SET runner_seq = GREATEST(sessions.runner_seq, @last) FROM runner
          WHERE sessions.id = @id AND sessions.runner_token_hash = @hash
       )
       SELECT seq, created_at FROM stored ORDER BY seq`,
      RUNNER_BOOKKEEPING,
    ).all({
      id: sessionId,
      hash: tokenHash,
      lock: SESSION_EVENTS_LOCK,
      last: Math.max(...entries.map((e) => e.seq)),
      entries: JSON.stringify(
        entries.map((e) => ({ seq: e.seq, payload: jsonWithoutNul(JSON.stringify(storedSdkMessage(e.message) ?? null)) })),
      ),
    })) as { seq: number; created_at: string }[];
    const sorted = [...entries].sort((a, b) => a.seq - b.seq);
    const stored = sorted.slice(sorted.length - rows.length);
    const began = rows.filter((_, i) => beganRequest(stored[i].message)).at(-1);
    if (began) await heardBy(sessionId, began.created_at);
    if (rows.length > 0) await heardIn(sessionId, namedHeard(stored.map((e) => e.message)), rows[rows.length - 1].created_at);
    return rows.map((row, i) => ({
      seq: stored[i].seq,
      event: { seq: row.seq, sessionId, type: "sdk", payload: stored[i].message, createdAt: row.created_at },
    }));
  }

  /**
   * What this session was told is heard (AFK-9860): its runner began a
   * request (`requesting`, which Claude Code writes at every request, and
   * Kiro's engine and the scripted CLI at every turn) stored at `at`, so
   * what was told to it before then was in what it read. One store function
   * on both paths that store a session's `sdk` messages, a runner's
   * delivery and an in-process query's event, whatever server stores them,
   * so a request begun in a runner an adopting server took over is marked
   * as any other. Marks what was told to this session (`told_to`) strictly
   * before `at`, so a tell in the same millisecond reads as unheard, and is
   * neither heard nor lost. Quiet, as the delivery's own statement is, and
   * through partial indexes of the told and unheard rows. The delivery is
   * stored either way: a failed mark leaves what was told unheard, so a loss
   * tells it again rather than drops it.
   */
  async function heardBy(sessionId: string, at: string | Date): Promise<void> {
    await markHeard(sessionId, at instanceof Date ? at.toISOString() : new Date(at).toISOString()).catch((e) =>
      log.error("sessions", `could not mark what ${sessionId} was told as heard`, e),
    );
  }

  /**
   * `heardBy`'s one statement: how many tells it marked heard. Only a tell
   * that names no message or call (AFK-10649): one told to a runner from
   * before, or before its first hello, or by the release before. A tell
   * that names one is heard at that alone (`markTaken`).
   */
  async function markHeard(sessionId: string, at: string): Promise<number> {
    const row = (await prepareQuietly(
      db,
      `WITH q AS (UPDATE deferred_questions SET heard_at = @at::timestamptz
                   WHERE told_to = @id AND heard_at IS NULL AND told_in IS NULL AND told_at < @at::timestamptz RETURNING 1),
            m AS (UPDATE do_messages SET heard_at = @at::timestamptz
                   WHERE told_to = @id AND heard_at IS NULL AND told_in IS NULL AND told_at < @at::timestamptz RETURNING 1),
            c AS (UPDATE call_tells SET heard_at = @at::timestamptz
                   WHERE session_id = @id AND heard_at IS NULL AND lost_at IS NULL AND tool_use_id IS NULL AND told_at < @at::timestamptz RETURNING 1),
            h AS (UPDATE held_messages SET heard_at = @at::timestamptz
                   WHERE told_to = @id AND heard_at IS NULL AND told_in IS NULL AND told_at < @at::timestamptz RETURNING 1)
       SELECT (SELECT count(*) FROM q) + (SELECT count(*) FROM m) + (SELECT count(*) FROM c) + (SELECT count(*) FROM h) AS n`,
      RUNNER_BOOKKEEPING,
    ).get({ id: sessionId, at })) as { n: number | string } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * What these stored messages say was heard (AFK-10649): each frame's uuid,
   * the engine's word that the message the hub named so joined its
   * conversation, and each call a `tool_result` returned, not as an error.
   */
  function namedHeard(messages: unknown[]): string[] {
    const names = new Set<string>();
    for (const message of messages) {
      const uuid = takenUuid(message);
      if (uuid) names.add(uuid);
      for (const call of callsReturned(message)) names.add(call);
    }
    return [...names];
  }

  /**
   * Mark heard what was told to this session in the messages and calls
   * `names` names (AFK-10649), stored at `at`; quiet, and a failure leaves
   * them unheard, as `heardBy`'s does.
   */
  async function heardIn(sessionId: string, names: string[], at: string | Date): Promise<void> {
    if (names.length === 0) return;
    await markTaken(sessionId, names, at instanceof Date ? at.toISOString() : new Date(at).toISOString()).catch((e) =>
      log.error("sessions", `could not mark what ${sessionId} was told as heard`, e),
    );
  }

  /**
   * `heardIn`'s one statement (AFK-10649, rule 2.6): every unheard tell to
   * this session whose message or call is one of `names`, in one
   * conditional write, so a frame stored twice marks nothing again. How
   * many it marked.
   */
  async function markTaken(sessionId: string, names: string[], at: string): Promise<number> {
    const row = (await prepareQuietly(
      db,
      `WITH named AS (SELECT value FROM json_array_elements_text(@names::json) AS value),
            q AS (UPDATE deferred_questions SET heard_at = @at::timestamptz
                   WHERE told_to = @id AND heard_at IS NULL AND told_in IN (SELECT value FROM named) RETURNING 1),
            m AS (UPDATE do_messages SET heard_at = @at::timestamptz
                   WHERE told_to = @id AND heard_at IS NULL AND told_in IN (SELECT value FROM named) RETURNING 1),
            c AS (UPDATE call_tells SET heard_at = @at::timestamptz
                   WHERE session_id = @id AND heard_at IS NULL AND lost_at IS NULL AND tool_use_id IN (SELECT value FROM named) RETURNING 1),
            h AS (UPDATE held_messages SET heard_at = @at::timestamptz
                   WHERE told_to = @id AND heard_at IS NULL AND told_in IN (SELECT value FROM named) RETURNING 1)
       SELECT (SELECT count(*) FROM q) + (SELECT count(*) FROM m) + (SELECT count(*) FROM c) + (SELECT count(*) FROM h) AS n`,
      RUNNER_BOOKKEEPING,
    ).get({ id: sessionId, at, names: JSON.stringify(names) })) as { n: number | string } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * Put back untold what was told to this session in a message its runner
   * never received (AFK-10649): every unheard tell naming a uuid that is not
   * in `keep` (what the runner's hello named as received, and what this
   * server still holds for it), told before `before`. An adopting server's
   * read: what the server before held in its memory went with it. Ids of
   * the answers, saved words and held messages it put back, for the tell that follows.
   */
  async function untellUnreceived(sessionId: string, keep: string[], before: string): Promise<{ answers: string[]; saved: string[]; held: string[] }> {
    const args = { id: sessionId, keep: JSON.stringify(keep), before, pattern: TOLD_IN_UUID_SQL };
    const where = `told_to = @id AND heard_at IS NULL AND told_in ~ @pattern AND told_at < @before::timestamptz
                   AND told_in NOT IN (SELECT value FROM json_array_elements_text(@keep::json) AS value)`;
    const answers = (await db
      .prepare(`UPDATE deferred_questions SET told_at = NULL, told_to = NULL, told_in = NULL WHERE ${where} RETURNING id`)
      .all(args)) as { id: string }[];
    const saved = (await db
      .prepare(`UPDATE do_messages SET told_at = NULL, told_to = NULL, told_in = NULL WHERE ${where} RETURNING id`)
      .all(args)) as { id: string }[];
    // A person's held message (AFK-13833), which the session's next idle moment sends again.
    const held = (await db
      .prepare(`UPDATE held_messages SET told_at = NULL, told_to = NULL, told_in = NULL WHERE ${where} AND refused_at IS NULL RETURNING id`)
      .all(args)) as { id: string }[];
    return { answers: answers.map((r) => r.id), saved: saved.map((r) => r.id), held: held.map((r) => r.id) };
  }

  /**
   * What a holder answered or forwarded into this session's live call, told
   * as the event at `eventSeq` on its log (AFK-9860): one row for each of
   * the `count` questions it names, by its place there, heard once the
   * runner begins a request after it (`markHeard`), lost where that runner
   * is lost first (`loseUnheardCalls`). Once per event.
   */
  async function tellCall(sessionId: string, eventSeq: number, count: number, toolUseId: string | null = null): Promise<void> {
    for (let place = 0; place < count; place++) {
      await db
        .prepare("INSERT INTO call_tells (session_id, event_seq, place, tool_use_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(sessionId, eventSeq, place, toolUseId);
    }
  }

  /**
   * Name the call whose result carries what was told at these events'
   * places (AFK-10649): an answer the pending call did not return goes back
   * through the next one, which names it here as it returns it. Only where
   * none is named yet.
   */
  async function stampCallTells(sessionId: string, tells: { eventSeq: number; place: number }[], toolUseId: string): Promise<void> {
    for (const t of tells) {
      await db
        .prepare("UPDATE call_tells SET tool_use_id = ? WHERE session_id = ? AND event_seq = ? AND place = ? AND tool_use_id IS NULL AND heard_at IS NULL")
        .run(toolUseId, sessionId, t.eventSeq, t.place);
    }
  }

  /**
   * This session's runner was lost (AFK-9860): what was told into its calls
   * and not yet heard never reached a request, so it is recorded lost, and a
   * call asked again gets it back (`lostAnswersFor`). How many.
   */
  async function loseUnheardCalls(sessionId: string): Promise<number> {
    return (await db
      .prepare("UPDATE call_tells SET lost_at = statement_timestamp() WHERE session_id = ? AND heard_at IS NULL AND lost_at IS NULL")
      .run(sessionId)).changes;
  }

  /**
   * This session's tells into its calls (AFK-9860), by the event and the
   * question's place in it: when each was told, and whether it was lost.
   */
  async function callTellsOf(sessionId: string, rerun: string | null = null): Promise<Map<string, { toldAt: number; lost: boolean }>> {
    const rows = (await db
      .prepare("SELECT event_seq, place, told_at, lost_at, heard_at, tool_use_id FROM call_tells WHERE session_id = ?")
      .all(sessionId)) as {
      event_seq: number | string;
      place: number | string;
      told_at: string | Date;
      lost_at: string | Date | null;
      heard_at: string | Date | null;
      tool_use_id: string | null;
    }[];
    // A call asked again under its own id (AFK-10649), after an adoption,
    // reads what was told into it and never heard as lost: the server
    // before may never have handed its result to the CLI.
    const lost = (r: (typeof rows)[number]) => r.lost_at !== null || (rerun !== null && r.tool_use_id === rerun && r.heard_at === null);
    return new Map(rows.map((r) => [`${Number(r.event_seq)}:${Number(r.place)}`, { toldAt: new Date(r.told_at).getTime(), lost: lost(r) }]));
  }

  /**
   * When each of `questions` was last told into this asker's call by an
   * answer or forward its runner has not lost (AFK-9860), in ms: what spends
   * a held row answered before it, as it spends a kept answer, since a later
   * route settled that question afresh.
   */
  async function callToldSince(askerId: string, questions: readonly string[], rerun: string | null = null): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const tells = await callTellsOf(askerId, rerun);
    if (tells.size === 0 || questions.length === 0) return out;
    for (const e of await originAnswerEvents(askerId, ["origin_answered", "origin_forwarded"])) {
      e.named.forEach((q, place) => {
        const tell = tells.get(`${e.seq}:${place}`);
        if (!tell || tell.lost || !questions.includes(q)) return;
        out.set(q, Math.max(out.get(q) ?? 0, tell.toldAt));
      });
    }
    return out;
  }

  /**
   * Who answered or sent on each of `questions` on these askers' logs after
   * `since`, in ms (AFK-13024): each `origin_answered` that is no held
   * settle's (`held: true`), and each `origin_forwarded`, with the holder
   * that gave it. What a held copy of a lost ask reads, since a later route
   * may have settled its question while the copy sat with a holder.
   */
  async function settledLiveSince(askerIds: readonly string[], questions: readonly string[], since: number): Promise<{ question: string; holderId: string }[]> {
    const events = [];
    for (const askerId of new Set(askerIds)) events.push(...(await originAnswerEvents(askerId, ["origin_answered", "origin_forwarded"])));
    const live = events.filter((e) => e.at > since && e.p.held !== true);
    return live.flatMap((e) => {
      const holderId = e.p.originSessionId;
      if (typeof holderId !== "string") return [];
      return e.named.filter((question) => questions.includes(question)).map((question) => ({ question, holderId }));
    });
  }

  /**
   * The asker's answer, forward and send-back events of `types`, in order,
   * each with the questions it names in their places (AFK-9860).
   */
  async function originAnswerEvents(
    askerId: string,
    types: readonly AnswerEventType[],
  ): Promise<{ seq: number; at: number; type: string; p: Record<string, unknown>; named: string[] }[]> {
    const rows = (await db
      .prepare(
        `SELECT seq, type, payload, created_at FROM session_events
          WHERE session_id = ? AND type IN (${types.map((t) => `'${t}'`).join(", ")}) ORDER BY seq`,
      )
      .all(askerId)) as { seq: number | string; type: string; payload: unknown; created_at: string | Date }[];
    const out: { seq: number; at: number; type: string; p: Record<string, unknown>; named: string[] }[] = [];
    for (const row of rows) {
      const p = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as Record<string, unknown> | null;
      if (!p) continue;
      const named =
        row.type === "origin_answered"
          ? [(p.question as { question?: unknown } | undefined)?.question].filter((q): q is string => typeof q === "string")
          : Array.isArray(p.questions)
            ? p.questions.map((q) => (typeof q === "string" ? q : (q as { question?: unknown } | null)?.question)).filter((q): q is string => typeof q === "string")
            : [];
      out.push({ seq: Number(row.seq), at: new Date(row.created_at).getTime(), type: row.type, p, named });
    }
    return out;
  }

  /**
   * Every answer a ruling may name (AFK-2104), in order, recorded since
   * `since` on the asker's own sessions: every Do session on a todo, or one
   * exploration. Only these events say who answered what was asked, so a
   * ruling is resolved from them rather than taken as the asker's words.
   */
  async function answerEventsOf(asker: { todoId: string } | { sessionId: string }, since: string): Promise<SessionEvent[]> {
    const sessions =
      "todoId" in asker
        ? "SELECT id FROM sessions WHERE altitude = 'todo' AND attach_id = ? AND mode = 'do'"
        : "SELECT ?::text AS id";
    const rows = (await db
      .prepare(
        `SELECT seq, session_id, type, payload, created_at FROM session_events
          WHERE session_id IN (${sessions}) AND created_at >= ?::timestamptz
            AND type IN ('question_answered', 'origin_answered', 'held_answered', 'sitting_answered', 'answer_overridden')
          ORDER BY created_at, seq`,
      )
      .all("todoId" in asker ? asker.todoId : asker.sessionId, since)) as {
      seq: number | string;
      session_id: string;
      type: string;
      payload: string | unknown;
      created_at: string | Date;
    }[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      sessionId: r.session_id,
      type: r.type,
      payload: typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    }));
  }

  /**
   * A session's origin answers and the overrides of them (AFK-178), in order:
   * all `overrideOriginAnswer` reads, rather than the whole log (AFK-730).
   * With them, its answers on a card (AFK-9601), among which Proof session's
   * carry `pressedBy` and are overridden as an origin's are.
   */
  async function listOriginAnswerEvents(sessionId: string): Promise<SessionEvent[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM session_events WHERE session_id = ?
          AND type IN ('origin_answered', 'answer_overridden', 'question_answered', 'sitting_answered') ORDER BY seq`,
      )
      .all(sessionId)) as {
      seq: number;
      session_id: string;
      type: string;
      payload: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      seq: r.seq,
      sessionId: r.session_id,
      type: r.type,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at,
    }));
  }

  /**
   * The questions a session's origin, or the role past it, sent on while
   * live (AFK-4388): the texts its `origin_forwarded` events name. A live
   * forward is otherwise kept only on the grill, which an adoption clears,
   * so this is what lets a call asked again go on past the origin.
   */
  async function originForwardedBy(sessionId: string): Promise<Set<string>> {
    const rows = (await db
      .prepare(`SELECT payload FROM session_events WHERE session_id = ? AND type = 'origin_forwarded'`)
      .all(sessionId)) as { payload: string | { questions?: unknown } }[];
    const out = new Set<string>();
    for (const row of rows) {
      const p = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as { questions?: unknown } | null;
      if (!Array.isArray(p?.questions)) continue;
      for (const q of p.questions) if (typeof q === "string") out.add(q);
    }
    return out;
  }

  /**
   * Whose call a session's origin said each question it sent on is
   * (AFK-13476): the kinds its `origin_forwarded` events name, the newest
   * winning, so a call asked again after a held or adopted forward gives
   * that role its look rather than the Do's own mark.
   */
  async function originForwardedKinds(sessionId: string): Promise<Map<string, QuestionKind>> {
    const rows = (await db
      .prepare(`SELECT payload FROM session_events WHERE session_id = ? AND type = 'origin_forwarded' AND payload->'kinds' IS NOT NULL ORDER BY seq`)
      .all(sessionId)) as { payload: string | { kinds?: unknown } }[];
    const out = new Map<string, QuestionKind>();
    for (const row of rows) {
      const p = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as { kinds?: unknown } | null;
      if (!p?.kinds || typeof p.kinds !== "object") continue;
      for (const [q, kind] of Object.entries(p.kinds as Record<string, unknown>)) if (isQuestionKind(kind)) out.set(q, kind);
    }
    return out;
  }

  /**
   * Which of these sessions a Do's question is still out with (AFK-4499):
   * the newest whose own `questions_routed` names the todo's ref and holds
   * the question's exact text, and from which nothing on the asker's log
   * has taken it since — an `origin_answered` or `origin_forwarded` naming
   * it from that session, or a `questions_sent_back` naming it. A route is
   * otherwise kept only on the asker's grill, which an adoption clears, so
   * this is what lets a call asked again stay with the session already
   * working it. Null where none still holds it.
   */
  async function routeHolder(
    askerId: string,
    candidateIds: string[],
    todo: string,
    question: string,
  ): Promise<{ sessionId: string; seq: number; at: number } | null> {
    const ids = [...new Set(candidateIds.filter((id) => id !== askerId))];
    if (ids.length === 0) return null;
    const newest = newestBySession(await routesOf(ids, todo, question));
    if (newest.length === 0) return null;
    const takenOff = await takeOffs([askerId], question);
    return newestOf(newest.filter((r) => !takenOff(r.sessionId, r.seq)));
  }

  /**
   * Every route of a todo's question since `since` that nothing has taken
   * off (AFK-11024): each `questions_routed` naming the todo's ref and the
   * question's exact text, on any session but the askers, less those after
   * which an asker's log took it off, as `routeHolder` reads a take-off.
   * `askerIds` are the todo's sessions, and `since` when the first of them
   * began, so the seek reads one type's rows since then
   * (`idx_events_type_at`), never every role session's log. What a Do reads
   * to see a holder has ended twice without settling its question.
   */
  async function routesUnsettled(
    askerIds: string[],
    since: string,
    todo: string,
    question: string,
  ): Promise<{ sessionId: string; seq: number }[]> {
    const rows = (await db
      .prepare(
        `SELECT session_id, seq, payload FROM session_events
          WHERE type = 'questions_routed' AND created_at >= ? AND payload->>'todo' = ?`,
      )
      .all(since, todo)) as { session_id: string; seq: number | string; payload: unknown }[];
    const routes = rows
      .filter((row) => !askerIds.includes(row.session_id))
      .filter((row) => {
        const p = parseEventPayload(row.payload);
        return Array.isArray(p?.questions) && p.questions.includes(question);
      })
      .map((row) => ({ sessionId: row.session_id, seq: Number(row.seq) }));
    if (routes.length === 0) return [];
    const takenOff = await takeOffs(askerIds, question);
    return routes.filter((r) => !takenOff(r.sessionId, r.seq));
  }

  /** Each `questions_routed` on these sessions' logs naming the todo's ref and holding the question's exact text. */
  async function routesOf(ids: string[], todo: string, question: string): Promise<{ sessionId: string; seq: number; at: number }[]> {
    const routed = (await db
      .prepare(
        `SELECT ids.value AS session_id, e.seq, e.payload, e.created_at
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT seq, payload, created_at FROM session_events
              WHERE session_id = ids.value AND type = 'questions_routed'
           ) e`,
      )
      .all(JSON.stringify(ids))) as { session_id: string; seq: number | string; payload: unknown; created_at: string | Date }[];
    const out: { sessionId: string; seq: number; at: number }[] = [];
    for (const row of routed) {
      if (!routesQuestion(parseEventPayload(row.payload), todo, question)) continue;
      out.push({ sessionId: row.session_id, seq: Number(row.seq), at: new Date(row.created_at).getTime() });
    }
    return out;
  }

  /**
   * Whether the askers' logs took the question off a holder after a route's
   * seq: an `origin_answered` or `origin_forwarded` naming it from that
   * holder, or a `questions_sent_back` naming it.
   */
  async function takeOffs(askerIds: string[], question: string): Promise<(holderId: string, after: number) => boolean> {
    const taken = (await db
      .prepare(
        `SELECT e.seq, e.type, e.payload
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT seq, type, payload FROM session_events
              WHERE session_id = ids.value AND type IN ('origin_answered', 'origin_forwarded', 'questions_sent_back', 'go_ahead_passed_on')
           ) e`,
      )
      .all(JSON.stringify(askerIds))) as { seq: number | string; type: string; payload: unknown }[];
    return (holderId, after) =>
      taken.some((row) => {
        if (Number(row.seq) <= after) return false;
        const p = parseEventPayload(row.payload);
        if (row.type === "questions_sent_back") {
          return Array.isArray(p?.questions) && p.questions.some((q) => (q as { question?: unknown } | null)?.question === question);
        }
        if (p?.originSessionId !== holderId) return false;
        if (row.type === "origin_answered") return (p.question as { question?: unknown } | undefined)?.question === question;
        return Array.isArray(p.questions) && p.questions.includes(question);
      });
  }

  /**
   * The questions routed to this session about a todo, by their
   * `questions_routed` (AFK-7496): each text once, newest first, with the
   * header the route recorded beside it, where it recorded one. What an
   * answer while its asker is away names is resolved against these, as a
   * live or held answer's names are against the specs. `filer` where the
   * newest route of it was the todo's filer's (AFK-9211).
   */
  async function routedTo(sessionId: string, todo: string): Promise<{ question: string; header?: string; filer?: true }[]> {
    const rows = (await db
      .prepare(`SELECT payload FROM session_events WHERE session_id = ? AND type = 'questions_routed' ORDER BY seq DESC`)
      .all(sessionId)) as { payload: unknown }[];
    const out = new Map<string, { question: string; header?: string; filer?: true }>();
    for (const row of rows) {
      const p = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as Record<string, unknown> | null;
      if (p?.todo !== todo || !Array.isArray(p.questions)) continue;
      const headers = Array.isArray(p.headers) ? p.headers : [];
      const filer = p.filer === true;
      p.questions.forEach((question, i) => {
        if (typeof question !== "string" || out.has(question)) return;
        const header = headers[i];
        out.set(question, { question, ...(typeof header === "string" ? { header } : {}), ...(filer ? { filer: true as const } : {}) });
      });
    }
    return [...out.values()];
  }

  /**
   * What a route's holder answered while its asker was away (AFK-7438): the
   * items of each `origin_answer_kept` on the asker's log from this holder,
   * written at or after `since` (when the batch went to it), naming only
   * questions in `questions`, and with no `origin_answered` or
   * `origin_forwarded` from the holder naming one of them since, which is
   * how an applied one is spent, but for one whose tell into the call was
   * lost before the Do heard it (AFK-9860). Oldest first.
   */
  async function answersKept(
    askerId: string,
    holderId: string,
    questions: readonly string[],
    since: number,
  ): Promise<{ question: string; [key: string]: unknown }[][]> {
    return (await keptUnspent(askerId, questions, { since, holderId })).map((k) => k.items);
  }

  /**
   * What any holder answered while this asker was away (AFK-7558), as
   * `answersKept` reads one holder's: each unspent `origin_answer_kept`
   * naming only questions in `questions`, with the holder that gave it, so
   * a call asked again after its holder ended still gets it, and
   * `filedAs` where that holder kept it as a role that filed the todo
   * (AFK-9211). An answer or forward from any holder naming one of them
   * spends it, unless its tell into the call was lost (AFK-9860). Oldest first.
   */
  async function keptAnswersFor(
    askerId: string,
    questions: readonly string[],
    rerun: string | null = null,
  ): Promise<{ holderId: string; filedAs?: string; items: { question: string; [key: string]: unknown }[] }[]> {
    return await keptUnspent(askerId, questions, { since: 0, holderId: null, rerun });
  }

  /**
   * What a holder answered of `questions` live that this asker never heard
   * (AFK-9958, AFK-9860): for each question, its newest answer, forward or
   * send-back on the asker's log, where that is an `origin_answered` that
   * is no held settle's (`held: true`), records its picks (`labels`), and
   * whose tell into the call is recorded lost (`call_tells`): the runner
   * went before it began a request after it, as when the pod went as the
   * answer landed, and the revived Do asks again. An answer heard, still on
   * its way, or written before AFK-9860, with no tell recorded, routes
   * afresh. Each with the holder that gave it, and `filedAs` where that
   * holder answered as a role that filed the todo.
   */
  async function lostAnswersFor(
    askerId: string,
    questions: readonly string[],
    rerun: string | null = null,
  ): Promise<{ holderId: string; filedAs?: string; items: { question: string; [key: string]: unknown }[] }[]> {
    if (questions.length === 0) return [];
    const tells = await callTellsOf(askerId, rerun);
    if (![...tells.values()].some((t) => t.lost)) return [];
    const newest = new Map<string, AnswerEvent>();
    for (const e of await originAnswerEvents(askerId, ["origin_answered", "origin_forwarded", "questions_sent_back"])) {
      for (const q of e.named) if (questions.includes(q)) newest.set(q, e);
    }
    return [...newest].flatMap(([question, n]) => lostAnswerOf(question, n, tells));
  }

  async function keptUnspent(
    askerId: string,
    questions: readonly string[],
    of: { since: number; holderId: string | null; rerun?: string | null },
  ): Promise<HeldAnswers[]> {
    // An answer or forward told into a call the runner lost before it heard
    // it (AFK-9860) never reached the Do, so what it applied stays kept.
    const tells = await callTellsOf(askerId, of.rerun ?? null);
    let kept: HeldAnswers[] = [];
    for (const e of await originAnswerEvents(askerId, ["origin_answer_kept", "origin_answered", "origin_forwarded"])) {
      const holder = e.p.originSessionId;
      if (!fromHolder(holder, of.holderId)) continue;
      if (e.type === "origin_answer_kept") kept.push(...keptOf(e, holder, questions, of.since));
      else kept = spendKept(kept, e, tells);
    }
    return kept;
  }

  /**
   * Who put a question about a todo to a role on this product (AFK-7275):
   * each `questions_routed` event on one of the product's sessions of `job`
   * that names the todo's ref, holds the question's exact text and carries
   * its asker, which a role's route writes since AFK-7275. `to` is the role
   * session it reached.
   */
  async function routedAskers(productId: string, job: RoleJob, todoRef: string, question: string): Promise<{ askerId: string; to: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT s.id, e.payload FROM sessions s
           JOIN session_events e ON e.session_id = s.id AND e.type = 'questions_routed'
          WHERE s.altitude = 'product' AND s.attach_id = ? AND s.mode = ?`,
      )
      .all(productId, job)) as { id: string; payload: unknown }[];
    const out: { askerId: string; to: string }[] = [];
    for (const row of rows) {
      const p = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as Record<string, unknown> | null;
      if (p?.todo !== todoRef || typeof p.asker !== "string" || !Array.isArray(p.questions) || !p.questions.includes(question)) continue;
      out.push({ askerId: p.asker, to: row.id });
    }
    return out;
  }

  /**
   * The people a session's agent has been told of (AFK-1038), in order: the
   * `people_known` events its briefing, a speaker or a reader wrote, and the
   * `people_told` marks of how far its turns have said them.
   */
  async function listPeopleKnownEvents(sessionId: string): Promise<SessionEvent[]> {
    const rows = (await db
      .prepare("SELECT * FROM session_events WHERE session_id = ? AND type IN ('people_known', 'people_told', 'owner_changed') ORDER BY seq")
      .all(sessionId)) as {
      seq: number;
      session_id: string;
      type: string;
      payload: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      seq: r.seq,
      sessionId: r.session_id,
      type: r.type,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at,
    }));
  }

  /**
   * What a session's running CLI was spawned with and moved to since
   * (AFK-1112): its last `dials` event and every `model_changed` and
   * `effort_changed` after it, in order. Empty where no spawn recorded its
   * dials, so a runner spawned before that began reads as unknown.
   */
  async function listDialsEvents(sessionId: string): Promise<SessionEvent[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM session_events WHERE session_id = ?
          AND type IN ('dials', 'model_changed', 'effort_changed')
          AND seq >= (SELECT MAX(seq) FROM session_events WHERE session_id = ? AND type = 'dials')
          ORDER BY seq`,
      )
      .all(sessionId, sessionId)) as {
      seq: number;
      session_id: string;
      type: string;
      payload: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      seq: r.seq,
      sessionId: r.session_id,
      type: r.type,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at,
    }));
  }

  /**
   * The first `limit` events after `since` that say how a start went
   * (AFK-1349): the CLI's own messages, errors, status changes and the
   * cell's waiting lines (AFK-5298), in order. What `filerStartFailure` reads to tell a filer that never came up from
   * one that heard its Delivery lead's ask.
   */
  async function listStartEvents(sessionId: string, since: string, limit = 50): Promise<SessionEvent[]> {
    const rows = (await db
      .prepare(
        "SELECT * FROM session_events WHERE session_id = ? AND type IN ('sdk', 'error', 'status', 'cell_waiting') AND created_at > ? ORDER BY seq LIMIT ?",
      )
      .all(sessionId, since, limit)) as {
      seq: number;
      session_id: string;
      type: string;
      payload: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      seq: r.seq,
      sessionId: r.session_id,
      type: r.type,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at,
    }));
  }

  /**
   * The events a session was told with a stamp to put back (AFK-5305): each
   * whose payload carries `told`, in order. Read by the boot sweep for a
   * session that never reached its first turn, so few rows, on the
   * session's own index.
   */
  async function listToldEvents(sessionId: string): Promise<SessionEvent[]> {
    const rows = (await db
      .prepare("SELECT * FROM session_events WHERE session_id = ? AND payload->'told' IS NOT NULL ORDER BY seq")
      .all(sessionId)) as { seq: number; session_id: string; type: string; payload: string; created_at: string }[];
    return rows.map((r) => ({ seq: r.seq, sessionId: r.session_id, type: r.type, payload: JSON.parse(r.payload), createdAt: r.created_at }));
  }

  /**
   * The told-once tellers' words of one event type written in
   * [`since`, `before`) that carry a stamp (AFK-5650), on
   * idx_events_type_at: what the lost-tells sweep reads for a session that
   * came up and then ended without acting on them.
   */
  async function toldEventsBetween(type: string, since: string, before: string): Promise<SessionEvent[]> {
    const rows = (await db
      .prepare(
        "SELECT * FROM session_events WHERE type = ? AND created_at >= ?::timestamptz AND created_at < ?::timestamptz AND payload->'told' IS NOT NULL ORDER BY created_at, seq",
      )
      .all(type, since, before)) as { seq: number; session_id: string; type: string; payload: string; created_at: string }[];
    return rows.map((r) => ({ seq: r.seq, sessionId: r.session_id, type: r.type, payload: JSON.parse(r.payload), createdAt: r.created_at }));
  }

  /**
   * Whether the words a session was told at `seq` were heard (AFK-5650):
   * they reached the conversation, where the CLI began a request (an `sdk`
   * `system` `status: requesting`) after them in the life they went into,
   * so before a `starting` that follows an end; and a turn then ended, on a
   * `result` with `is_error` false that no `retry_scheduled` took over, in
   * that life or a later one, since a revive resumes the transcript that
   * holds them. A cold wake's words come before its own `starting`, which is
   * no new life. Each step is a seek on idx_events_session_type for the
   * first event of its kind past the last (AFK-8984), however many events
   * the session wrote between them, so none is read as unheard for lying
   * past a count.
   */
  async function toldHeard(sessionId: string, seq: number): Promise<boolean> {
    const first = async (type: string, where: string, after: number, before = Number.MAX_SAFE_INTEGER) =>
      (
        (await db
          .prepare(`SELECT seq FROM session_events WHERE session_id = ? AND type = ? AND seq > ? AND seq < ? AND ${where} ORDER BY seq LIMIT 1`)
          .get(sessionId, type, after, before)) as { seq: number | string } | undefined
      )?.seq;
    const end = await first("status", "payload->>'status' IN ('ended', 'error')", seq);
    const next = end === undefined ? undefined : await first("status", "payload->>'status' = 'starting'", Number(end));
    const reached = await first("sdk", "payload->>'type' = 'system' AND payload->>'subtype' = 'status' AND payload->>'status' = 'requesting'", seq, next === undefined ? undefined : Number(next));
    if (reached === undefined) return false;
    // A result with no error that no retry took over before the next result.
    for (let from = Number(reached); ; ) {
      const ok = await first("sdk", "payload->>'type' = 'result' AND payload->>'is_error' = 'false'", from);
      if (ok === undefined) return false;
      const after = await first("sdk", "payload->>'type' = 'result'", Number(ok));
      if ((await first("retry_scheduled", "true", Number(ok), after === undefined ? undefined : Number(after))) === undefined) return true;
      from = Number(ok);
    }
  }

  /**
   * When this session last began a turn (AFK-9958): the newest `sdk`
   * `system` `status: requesting`, or the newest `result`, for a Kiro life
   * written before its engine wrote `requesting` (AFK-9960). The session's
   * own start where it never began one. Null for no session. Read since
   * AFK-9860 only for a row the release before told, which names no session
   * it was told to: heard where told before this, as that release read it.
   */
  async function lastTurnBegun(sessionId: string): Promise<string | null> {
    const turn = (await db
      .prepare(
        `SELECT created_at FROM session_events
          WHERE session_id = ? AND type = 'sdk'
            AND (payload->>'type' = 'result' OR (payload->>'type' = 'system' AND payload->>'subtype' = 'status' AND payload->>'status' = 'requesting'))
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId)) as { created_at: string | Date } | undefined;
    const at = turn?.created_at ?? ((await db.prepare("SELECT created_at FROM sessions WHERE id = ?").get(sessionId)) as { created_at: string | Date } | undefined)?.created_at;
    if (at === undefined || at === null) return null;
    return at instanceof Date ? at.toISOString() : new Date(at).toISOString();
  }

  /**
   * When this session last ended a turn (AFK-13281): its newest `result`, by
   * one seek on idx_events_session_type back from its newest `sdk` row. Null
   * where it ended none.
   */
  async function lastTurnEnded(sessionId: string): Promise<string | null> {
    const turn = (await db
      .prepare(`SELECT created_at FROM session_events WHERE session_id = ? AND type = 'sdk' AND payload->>'type' = 'result' ORDER BY seq DESC LIMIT 1`)
      .get(sessionId)) as { created_at: string | Date } | undefined;
    if (!turn) return null;
    return turn.created_at instanceof Date ? turn.created_at.toISOString() : new Date(turn.created_at).toISOString();
  }

  /** Whether any session went to `error` or lost its runner at or after `since` (AFK-13281), on idx_events_type_at. */
  async function sessionFailedSince(since: string): Promise<boolean> {
    const row = await db.prepare("SELECT 1 AS one FROM session_events WHERE type IN ('error', 'runner_lost') AND created_at >= ?::timestamptz LIMIT 1").get(since);
    return row !== undefined;
  }

  /**
   * The `told_lost` events written since `since` (AFK-5650), on idx_events_type_at: which told events the sweep put back, each stamp's key,
   * the keys its bound counts (AFK-9962: one per amendment put back, the stamp's key where the event names none), and whether an OpenBao
   * outage's put-back wrote it (AFK-6122).
   */
  async function toldLostSince(since: string): Promise<{ sessionId: string; seq: number; key: string; keys: string[]; createdAt: string; outage: boolean }[]> {
    const rows = (await db
      .prepare("SELECT session_id, payload, created_at FROM session_events WHERE type = 'told_lost' AND created_at >= ?::timestamptz ORDER BY created_at, seq")
      .all(since)) as { session_id: string; payload: string; created_at: string }[];
    return rows.map((r) => {
      const p = JSON.parse(r.payload) as { seq?: number; key?: string; keys?: string[]; outage?: boolean };
      const key = String(p.key);
      return { sessionId: r.session_id, seq: Number(p.seq), key, keys: Array.isArray(p.keys) ? p.keys.map(String) : [key], createdAt: r.created_at, outage: p.outage === true };
    });
  }

  /**
   * The newest `guardrail_task` event naming this hold since `since`
   * (AFK-4616): which session the hold's ask went into. On
   * idx_events_type_at, so it walks only that type's rows since the hold
   * was asked, never session_events by payload.
   */
  async function newestGuardrailTask(holdId: string, since: string): Promise<{ sessionId: string; seq: number } | null> {
    const row = (await db
      .prepare(
        "SELECT session_id, seq FROM session_events WHERE type = 'guardrail_task' AND created_at >= ? AND payload->>'hold' = ? ORDER BY created_at DESC, seq DESC LIMIT 1",
      )
      .get(since, holdId)) as { session_id: string; seq: number } | undefined;
    return row ? { sessionId: row.session_id, seq: row.seq } : null;
  }

  /** When the life an event at `seq` went into began (AFK-4616): the newest `status: starting` before it, on the session's own index, or null. */
  async function lifeStartedBefore(sessionId: string, seq: number): Promise<string | null> {
    const row = (await db
      .prepare(
        "SELECT created_at FROM session_events WHERE session_id = ? AND seq < ? AND type = 'status' AND payload->>'status' = 'starting' ORDER BY seq DESC LIMIT 1",
      )
      .get(sessionId, seq)) as { created_at: string } | undefined;
    return row?.created_at ?? null;
  }

  async function listSessionEvents(sessionId: string, fromSeq = 0): Promise<SessionEvent[]> {
    const rows = (await db
      .prepare(
        "SELECT * FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq",
      )
      .all(sessionId, fromSeq)) as {
      seq: number;
      session_id: string;
      type: string;
      payload: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      seq: r.seq,
      sessionId: r.session_id,
      type: r.type,
      payload: JSON.parse(r.payload),
      createdAt: r.created_at,
    }));
  }

  /**
   * At most `limit` of a session's events after `fromSeq`, in seq order, each
   * payload as JSON text (AFK-11490): a fold reads a long log a page at a
   * time and parses each payload as it applies it, so no one turn of the
   * thread parses a whole log, which took 51 MB at once for a session of
   * 21,186 events. An SDK user message comes without its pictures' bytes
   * or `tool_use_result` (`SLIM_PAYLOAD_SQL`, AFK-14905); every other
   * payload is the text the store holds.
   */
  async function sessionEventRows(sessionId: string, fromSeq: number, limit: number): Promise<SessionEventRow[]> {
    const rows = (await db
      .prepare(`SELECT seq, type, ${SLIM_PAYLOAD_SQL} AS payload, created_at FROM session_events, ${WHOLE_PAYLOAD_SQL} WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?`)
      .all(sessionId, fromSeq, limit)) as { seq: number | string; type: string; payload: string; created_at: string }[];
    return rows.map((r) => ({ seq: Number(r.seq), sessionId, type: r.type, payload: r.payload, createdAt: r.created_at }));
  }

  /**
   * A session's last `limit` events, in seq order, each payload as
   * `sessionEventRows` gives it (AFK-15279): what a long session's page
   * shows while the whole log is still being folded.
   *
   * The session is bound as a range and ordered first, so only
   * `idx_events_session` gives the order. Bound as equal, Postgres drops it
   * from the order and may walk every session's events back by `seq` until
   * it has met enough of this one's, which the scan guard refuses.
   */
  async function sessionTailRows(sessionId: string, limit: number): Promise<SessionEventRow[]> {
    const rows = (await db
      .prepare(`SELECT seq, type, ${SLIM_PAYLOAD_SQL} AS payload, created_at FROM session_events, ${WHOLE_PAYLOAD_SQL} WHERE session_id >= ? AND session_id <= ? ORDER BY session_id DESC, seq DESC LIMIT ?`)
      .all(sessionId, sessionId, limit)) as { seq: number | string; type: string; payload: string; created_at: string }[];
    return rows.reverse().map((r) => ({ seq: Number(r.seq), sessionId, type: r.type, payload: r.payload, createdAt: r.created_at }));
  }

  /** One event of this session's log, by its seq: null where the seq is another session's or none (AFK-3594). */
  async function sessionEventAt(sessionId: string, seq: number): Promise<SessionEvent | null> {
    const r = (await db.prepare("SELECT * FROM session_events WHERE seq = ? AND session_id = ?").get(seq, sessionId)) as
      | { seq: number | string; session_id: string; type: string; payload: string; created_at: string }
      | undefined;
    return r ? { seq: Number(r.seq), sessionId: r.session_id, type: r.type, payload: JSON.parse(r.payload), createdAt: r.created_at } : null;
  }

  /**
   * What each event in a stretch of a session's log is, by seq (AFK-425):
   * its type and, on an `sdk` row, the SDK message's type and subtype, joined
   * with `/`. read_session counts by these what its fold of the stretch left
   * out, so a reader is told what it is not being shown. Seeks by session and
   * seq, as listSessionEvents does.
   */
  async function sessionEventKinds(
    sessionId: string,
    afterSeq: number,
    toSeq: number,
  ): Promise<{ seq: number; kind: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT seq, concat_ws('/', type, payload->>'type', payload->>'subtype') AS kind
           FROM session_events WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq`,
      )
      .all(sessionId, afterSeq, toSeq)) as { seq: number | string; kind: string }[];
    return rows.map((r) => ({ seq: Number(r.seq), kind: r.kind }));
  }

  /**
   * Delete stream deltas the pruner found dead (AFK-503, ADR 0047). By seq,
   * which is the primary key, so each is a seek; and only `sdk` rows, so a
   * wrong seq can never take a status or a question with it. `(type || '')`
   * keeps the planner off `idx_events_type_at`, where `type = 'sdk'` would
   * walk nearly every row (ADR 0048).
   *
   * Quiet: nothing a nudge refreshes reads a delta, and the historic sweep
   * deletes in batches for long enough that a nudge per batch would keep an
   * open board refetching for the whole of it.
   *
   * `since`, where the caller knows it, bounds the rows by when they were
   * written (AFK-726): on Postgres that is the partition key, so the delete
   * visits this month's partition rather than every month's.
   */
  async function deleteStreamDeltas(seqs: number[], since?: string): Promise<number> {
    if (seqs.length === 0) return 0;
    return (
      await prepareQuietly(
        db,
        `DELETE FROM session_events
         WHERE seq = ANY(ARRAY(SELECT json_array_elements_text(@seqs::json)::bigint)) AND (type || '') = 'sdk'
           AND (@since::timestamptz IS NULL OR created_at >= @since::timestamptz)`,
        { evicts: false },
      ).run({ seqs: JSON.stringify(seqs), since: since ?? null })
    ).changes;
  }

  /**
   * One chunk of a session's events as the pruner sees them: each row's seq
   * and its `PruneMark`, in seq order, from `afterSeq`. A seek on
   * `(session_id, seq)` that never scans the table.
   *
   * The payload is `jsonb`, already parsed and stored by key, so the mark is
   * read off its `type` key directly; SQLite's trick of reading the first
   * bytes of the text has nothing to stand on here, and nothing to save.
   * Only a delta's own `event.type` is extracted, and deltas are small.
   */
  async function readPruneMarks(
    sessionId: string,
    afterSeq: number,
    limit: number,
  ): Promise<{ seq: number; mark: PruneMark | null }[]> {
    return (await db
      .prepare(
        `SELECT seq,
           CASE top
             WHEN 'stream_event' THEN
               CASE payload #>> '{event,type}'
                 WHEN 'content_block_start' THEN 'start' ELSE 'delta' END
             WHEN 'assistant' THEN 'assistant'
             WHEN 'result' THEN 'result'
           END AS mark
         FROM (
           SELECT seq, payload,
             CASE
               WHEN type <> 'sdk' THEN NULL
               ELSE payload ->> 'type'
             END AS top
           FROM session_events
           WHERE session_id = ? AND seq > ?
           ORDER BY seq
           LIMIT ?
         ) AS events
         ORDER BY seq`,
      )
      .all(sessionId, afterSeq, limit)) as { seq: number; mark: PruneMark | null }[];
  }

  /**
   * Sessions in the order they were made, after a rowid cursor: what the
   * historic delta sweep walks, so a restart carries on where it stopped.
   */
  async function sessionsAfterRowid(rowid: number, limit: number): Promise<{ rowid: number; id: string }[]> {
    return (await db
      .prepare("SELECT rowid, id FROM sessions WHERE rowid > ? ORDER BY rowid LIMIT ?")
      .all(rowid, limit)) as { rowid: number; id: string }[];
  }

  /**
   * How many events a reader at `fromSeq` has not seen — the question the
   * state read asks before deciding whether to answer with those events or
   * with the fold of them (AFK-139). A count against the `(session_id, seq)`
   * index, so it is answered by a seek rather than by reading the payloads it
   * is counting; a session four hours deep holds ~14MB of them.
   */
  async function countSessionEventsSince(sessionId: string, fromSeq = 0): Promise<number> {
    const row = (await db
      .prepare(
        "SELECT count(*) AS n FROM session_events WHERE session_id = ? AND seq > ?",
      )
      .get(sessionId, fromSeq)) as { n: number };
    return row.n;
  }

  /**
   * When anything last happened on each of these sessions — the newest event's
   * moment, or absent for a session that has never written one.
   *
   * One LATERAL statement for the whole list (AFK-721): each session's read is
   * still a backward seek of `(session_id, seq)`, but they share a round trip.
   * AFK-323 measured one statement per session as the fastest on SQLite, where
   * a statement is a function call; on Postgres each was a round trip, and a
   * grouped `max` would scan. Each seek reads from its session's birth on
   * (`BORN`), so the event months before it are pruned (AFK-8570).
   */
  async function lastEventAtBySession(sessionIds: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ids.value AS id, e.created_at
           FROM json_array_elements_text(?::json) AS ids(value)
           JOIN sessions s ON s.id = ids.value
           CROSS JOIN LATERAL (
             SELECT created_at FROM session_events WHERE session_id = ids.value AND ${BORN} ORDER BY seq DESC LIMIT 1
           ) e`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as { id: string; created_at: string }[];
    for (const row of rows) out[row.id] = row.created_at;
    return out;
  }

  /**
   * Whether any session on this todo has put a question with `ask_questions`
   * (AFK-9117): an event of one of `types` on any of them, its earlier
   * sessions included. The types are written into the statement as a literal
   * list, as the reads above write theirs, so each session's `EXISTS` is a
   * seek on `idx_events_session_type` (`session_id`, `type`) from its birth
   * on (`BORN`), reading only the events of those types; a list in a
   * parameter can't be an index condition, and read every event the
   * sessions hold. A type is a word of lowercase letters and underscores,
   * refused otherwise.
   */
  async function todoHasEventOf(todoId: string, types: readonly string[]): Promise<boolean> {
    if (types.length === 0) return false;
    for (const t of types) if (!/^[a-z_]+$/.test(t)) throw new Error(`not an event type: ${t}`);
    const listed = types.map((t) => `'${t}'`).join(", ");
    const row = (await db
      .prepare(
        `SELECT EXISTS (
           SELECT 1 FROM sessions s
            WHERE s.altitude = 'todo' AND s.attach_id = ?
              AND EXISTS (SELECT 1 FROM session_events
                           WHERE session_id = s.id AND type IN (${listed}) AND ${BORN})
         ) AS put`,
      )
      .get(todoId)) as { put: boolean } | undefined;
    return row?.put === true;
  }

  /**
   * The payload of every event of `type` on the sessions on this todo, its
   * earlier sessions included, oldest first by session and then by `seq`
   * (AFK-12226: the eval runs a Verify ask counts). Each session's events
   * are a seek on `idx_events_session_type` from its birth, as
   * `todoHasEventOf` reads them, so only that type's rows are read.
   */
  async function todoEventsOf(todoId: string, type: string): Promise<unknown[]> {
    const rows = (await db
      .prepare(
        `SELECT e.payload FROM sessions s
           JOIN session_events e ON e.session_id = s.id AND e.type = ? AND e.${BORN}
          WHERE s.altitude = 'todo' AND s.attach_id = ?
          ORDER BY s.created_at, s.id, e.seq`,
      )
      .all(type, todoId)) as { payload: unknown }[];
    return rows.map((r) => (typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload));
  }

  /**
   * The room waits still open at `until` of the sessions made from `since`
   * to `until` (AFK-8193), what a staging place answers a round's replay
   * with: each session's newest wait for room or a node before `until`, as
   * `doWaitStretchesStmt` reads one (a gateway's or a toolchain's line is
   * none), with no `sdk` event after it by `until`. Neither `cell_start`,
   * written before a Pending pod's own wait line, nor a saved message ends
   * one. A session made before `since`, such as an idle role, is never
   * listed. A seek of `(type, created_at)` over the window's waits, then
   * per session one of `(session_id, type, seq)` for its newest wait and a
   * walk of `(session_id, seq)` from it, kept off the `sdk` seek (ADR 0048);
   * at most `limit`, oldest first.
   */
  async function openRoomWaits(since: string, until: string, limit = 20): Promise<{ sessionId: string; since: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT s.id AS "sessionId", w.created_at AS since
           FROM (SELECT DISTINCT session_id FROM session_events
                  WHERE type = 'cell_waiting' AND created_at >= ?::timestamptz AND created_at <= ?::timestamptz) ids
           JOIN sessions s ON s.id = ids.session_id AND s.created_at >= ?::timestamptz AND s.created_at <= ?::timestamptz
           CROSS JOIN LATERAL (
             SELECT e.created_at, e.seq FROM session_events e
              WHERE e.session_id = s.id AND e.type = 'cell_waiting' AND e.created_at <= ?::timestamptz
                AND ((e.payload #>> '{line}') LIKE 'waiting for room in %' OR (e.payload #>> '{line}') LIKE 'waiting for a node in %')
              ORDER BY e.seq DESC LIMIT 1
           ) w
          WHERE NOT EXISTS (
            SELECT 1 FROM session_events n
             WHERE n.session_id = s.id AND n.seq > w.seq AND (n.type || '') = 'sdk' AND n.created_at <= ?::timestamptz
          )
          ORDER BY s.created_at, s.id
          LIMIT ?`,
      )
      .all(since, until, since, until, until, until, limit)) as { sessionId: string; since: string | Date }[];
    return rows.map((r) => ({ sessionId: r.sessionId, since: new Date(r.since).toISOString() }));
  }

  /**
   * When each of these sessions last started in a cell (AFK-5153): its newest
   * `cell_start` event's moment, or its newest before `before`, absent for one
   * with none. One LATERAL statement, each a backward seek of
   * `(session_id, type, seq)`.
   */
  async function lastCellStartBySession(sessionIds: string[], before?: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ids.value AS id, e.created_at
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT created_at FROM session_events
              WHERE session_id = ids.value AND type = 'cell_start' AND (?::timestamptz IS NULL OR created_at < ?::timestamptz)
              ORDER BY seq DESC LIMIT 1
           ) e`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]), before ?? null, before ?? null)) as { id: string; created_at: string | Date }[];
    for (const row of rows) out[row.id] = typeof row.created_at === "string" ? row.created_at : row.created_at.toISOString();
    return out;
  }

  /**
   * `lastEventAtBySession` for parked Dos, with why afk parked each one
   * (AFK-2973) and what that park left ahead of main (AFK-7028): the
   * `parked` and `ahead` of its newest `session_ended`, where afk wrote
   * them. Where an `error` came after its newest `session_ended`
   * (AFK-6041), `error` is that newest error: its message, its `lost` mark,
   * when, and when the session was last revived before it (its newest
   * `runner_lost`). One statement, as the Inbox read it before, each part a
   * seek on idx_events_session_type for the newest of its type, however
   * many events came after it (AFK-8984).
   */
  async function parkedEndsBySession(
    sessionIds: string[],
  ): Promise<Record<string, ParkedEnd>> {
    const out: Record<string, ParkedEnd> = {};
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ids.value AS id, e.created_at, ended.parked, ended.ahead,
                failed.message AS error_message, failed.lost AS error_lost, failed.created_at AS error_at, failed.revived_at
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT created_at FROM session_events WHERE session_id = ids.value ORDER BY seq DESC LIMIT 1
           ) e
           LEFT JOIN LATERAL (
             SELECT r.seq, r.payload ->> 'parked' AS parked, (r.payload -> 'ahead')::text AS ahead FROM session_events r
              WHERE r.session_id = ids.value AND r.type = 'session_ended'
              ORDER BY r.seq DESC LIMIT 1
           ) ended ON true
           LEFT JOIN LATERAL (
             SELECT r.payload ->> 'message' AS message, r.payload ->> 'lost' AS lost, r.created_at,
                    (SELECT l.created_at FROM session_events l
                      WHERE l.session_id = ids.value AND l.type = 'runner_lost' AND l.seq < r.seq
                      ORDER BY l.seq DESC LIMIT 1) AS revived_at
               FROM session_events r
              WHERE r.session_id = ids.value AND r.type = 'error' AND r.seq > COALESCE(ended.seq, -1)
              ORDER BY r.seq DESC LIMIT 1
           ) failed ON true`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as {
      id: string;
      created_at: string;
      parked: string | null;
      ahead: string | null;
      error_message: string | null;
      error_lost: string | null;
      error_at: string | Date | null;
      revived_at: string | Date | null;
    }[];
    for (const row of rows) {
      out[row.id] = {
        at: row.created_at,
        parked: row.parked ?? null,
        ahead: row.ahead ? (JSON.parse(row.ahead) as ParkedAhead) : null,
        error:
          row.error_at === null
            ? null
            : {
                message: row.error_message ?? "",
                lost: row.error_lost !== null,
                at: new Date(row.error_at).toISOString(),
                revivedAt: row.revived_at === null ? null : new Date(row.revived_at).toISOString(),
              },
      };
    }
    return out;
  }

  /**
   * Each of these todos' newest Do (AFK-11146), the row `parkedDoOf`
   * revives, with how its newest `session_ended` ended it and whether an
   * `error` came after it: what a todo's Revive press reads. One statement
   * for the whole list, each part a seek on idx_sessions_attach or on
   * idx_events_session_type for the newest of its type; a todo with no Do
   * is absent.
   */
  async function newestDoEnds(todoIds: string[]): Promise<Record<string, NewestDoEnd>> {
    const out: Record<string, NewestDoEnd> = {};
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ids.value AS todo_id, s.id, s.cli_session_id, ended.seq AS ended_seq, ended.by, ended.by_person, ended.parked,
                failed.seq AS error_seq
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT id, cli_session_id FROM sessions
              WHERE altitude = 'todo' AND attach_id = ids.value AND mode = 'do'
              ORDER BY created_at DESC LIMIT 1
           ) s
           LEFT JOIN LATERAL (
             SELECT r.seq, r.payload ->> 'by' AS by, r.payload -> 'byPerson' ->> 'name' AS by_person, r.payload ->> 'parked' AS parked
               FROM session_events r
              WHERE r.session_id = s.id AND r.type = 'session_ended'
              ORDER BY r.seq DESC LIMIT 1
           ) ended ON true
           LEFT JOIN LATERAL (
             SELECT r.seq FROM session_events r
              WHERE r.session_id = s.id AND r.type = 'error' AND r.seq > COALESCE(ended.seq, -1)
              ORDER BY r.seq DESC LIMIT 1
           ) failed ON true`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as {
      todo_id: string;
      id: string;
      cli_session_id: string | null;
      ended_seq: number | string | null;
      by: string | null;
      by_person: string | null;
      parked: string | null;
      error_seq: number | string | null;
    }[];
    for (const row of rows) {
      out[row.todo_id] = {
        sessionId: row.id,
        cliSessionId: row.cli_session_id,
        ended: row.ended_seq !== null,
        by: row.by,
        byPerson: row.by_person,
        parked: row.parked,
        errored: row.error_seq !== null,
      };
    }
    return out;
  }

  /** First prompts already read: a session's opening turn never changes. */
  const firstPrompts = new Map<string, string>();

  /**
   * What each of these sessions was first asked, in full — the prompt its
   * title keeps only the first sixty characters of. A session that was never
   * sent a typed turn is absent.
   *
   * One LATERAL statement for the ids not read before, each a forward seek of
   * `(session_id, seq)` to its first `user_input` (AFK-721), from its
   * session's birth on (`BORN`, AFK-8570). A prompt found is
   * kept, since it never changes; an absent one is asked again, since the turn
   * may yet come.
   */
  async function firstPromptBySession(sessionIds: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const unread = [...new Set(sessionIds)].filter((id) => !firstPrompts.has(id));
    if (unread.length > 0) {
      const rows = (await db
        .prepare(
          `SELECT ids.value AS id, e.payload
             FROM json_array_elements_text(?::json) AS ids(value)
             JOIN sessions s ON s.id = ids.value
             CROSS JOIN LATERAL (
               SELECT payload FROM session_events
                WHERE session_id = ids.value AND type = 'user_input' AND ${BORN} ORDER BY seq LIMIT 1
             ) e`,
        )
        .all(JSON.stringify(unread))) as { id: string; payload: string }[];
      for (const row of rows) {
        const text = (JSON.parse(row.payload) as { text?: unknown } | null)?.text;
        if (typeof text === "string" && text.trim()) firstPrompts.set(row.id, text);
      }
    }
    for (const id of sessionIds) {
      const text = firstPrompts.get(id);
      if (text !== undefined) out[id] = text;
    }
    return out;
  }

  /**
   * The routing events of these sessions — answered, forwarded and
   * overridden — in one statement (AFK-721): a LATERAL seek of each
   * session's own events, where each was a round trip of its own.
   */
  async function routeEvents(sessionIds: string[]): Promise<{ session_id: string; type: string; payload: string }[]> {
    if (sessionIds.length === 0) return [];
    return (await db
      .prepare(
        `SELECT ids.value AS session_id, e.type, e.payload
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT type, payload FROM session_events
              WHERE session_id = ids.value
                AND type IN ('origin_answered', 'origin_forwarded', 'answer_overridden')
           ) e`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as { session_id: string; type: string; payload: string }[];
  }

  /**
   * What came of the questions these Do sessions routed to their origins
   * (AFK-178), each keyed to the origin its routes count towards — the
   * session that filed the todo it is on: how many they answered, how many
   * came back to the user, and how many of their answers the user overrode. The measure of whether the route
   * earns its cost, read by `read_todo` on the exploration's ref.
   *
   * Beside it, and off the same three event types in the same pass, what came
   * of the *loose ends* routed the same way (AFK-296): the finding already
   * had a home, the origin took it over, or it came back as not theirs —
   * adr/0035's three moves, in its order. The second reader is free, which is
   * why both counts go wherever either goes.
   *
   * **The two are disjoint.** A card marked `loose_end` is counted here and
   * nowhere else, so `routing` means what its name says — questions about the
   * work — and adding the two together is the whole of what was routed. A
   * loose end an origin answered in words is `homed`; one it answered `mine`
   * is `taken`; and a forward splits by the mark on each question, which is
   * why `origin_forwarded` carries the count of marked ones in its payload
   * rather than leaving this to look their specs up again.
   *
   * An override stays in `routing` whichever kind of card it reversed: the
   * event records the user's pick and the question text and never the spec,
   * and a count that guessed would be a count of guesses.
   *
   * One statement for every session (`routeEvents`), each read still bounded
   * by the `(session_id, seq)` index to that session's own events.
   */
  async function routedOutcomes(originOf: Record<string, string>): Promise<RoutedOutcomes> {
    const out: RoutedOutcomes = {
      routing: { answered: 0, forwarded: 0, overridden: 0 },
      looseEnds: { homed: 0, taken: 0, forwarded: 0 },
    };
    for (const row of await routeEvents(Object.keys(originOf))) {
      const p = JSON.parse(row.payload) as {
        originSessionId?: string;
        questions?: unknown[];
        question?: { loose_end?: boolean };
        mine?: boolean;
        looseEnds?: number;
      };
      if (p.originSessionId !== originOf[row.session_id]) continue;
      if (row.type === "answer_overridden") {
        out.routing.overridden++;
      } else if (row.type === "origin_answered") {
        if (!p.question?.loose_end) out.routing.answered++;
        else if (p.mine) out.looseEnds.taken++;
        else out.looseEnds.homed++;
      } else {
        const all = Array.isArray(p.questions) ? p.questions.length : 0;
        const findings = Math.min(p.looseEnds ?? 0, all);
        out.looseEnds.forwarded += findings;
        out.routing.forwarded += all - findings;
      }
    }
    return out;
  }

  /**
   * A todo's own outbound routing, by role (AFK-339): of the questions these
   * Do/Chat sessions asked, how many a role answered, forwarded on, or had
   * overridden — read straight off their own events, with no `originId` to
   * match, since which role (if any) picked up a given batch is exactly what
   * this is answering. `getSession` is the same lookup `answerFromOrigin`
   * uses to find a routed origin's row; here it says whether that origin was
   * a role, and which.
   *
   * Loose ends are counted apart, the same split `routedOutcomes` keeps: a
   * finding a role took or homed is adr/0035's business, not the route's, so
   * it goes in `looseEnds` (AFK-364) and never in `routing`. The two come off
   * one pass for `routedOutcomes`' reason — the second reader is free — and
   * an override stays in `routing` whichever kind of card it reversed, for
   * that function's reason too.
   */
  async function roleRoutingFor(doSessionIds: string[]): Promise<{
    routing: RoleRouting;
    looseEnds: RoleLooseEnds;
  }> {
    const routing: RoleRouting = {};
    const looseEnds: RoleLooseEnds = {};
    const bump = (job: RoleJob, key: "answered" | "forwarded" | "overridden", n = 1) => {
      if (n <= 0) return;
      (routing[job] ??= { answered: 0, forwarded: 0, overridden: 0 })[key] += n;
    };
    const bumpFinding = (job: RoleJob, key: "homed" | "taken" | "forwarded", n = 1) => {
      if (n <= 0) return;
      (looseEnds[job] ??= { homed: 0, taken: 0, forwarded: 0 })[key] += n;
    };
    const rows = await routeEvents(doSessionIds);
    const parsed = rows.map((row) => ({
      row,
      p: JSON.parse(row.payload) as {
        originSessionId?: string;
        questions?: unknown[];
        question?: { loose_end?: boolean };
        mine?: boolean;
        looseEnds?: number;
      },
    }));
    // Every origin's row in one read (AFK-721), rather than one per event.
    const origins = await sessionsByIds(parsed.flatMap(({ p }) => (p.originSessionId ? [p.originSessionId] : [])));
    for (const { row, p } of parsed) {
      const job = p.originSessionId ? origins.get(p.originSessionId)?.job : undefined;
      if (!job || !isRoleJob(job)) continue;
      if (row.type === "answer_overridden") {
        bump(job, "overridden");
      } else if (row.type === "origin_answered") {
        if (!p.question?.loose_end) bump(job, "answered");
        else bumpFinding(job, p.mine ? "taken" : "homed");
      } else {
        const all = Array.isArray(p.questions) ? p.questions.length : 0;
        const findings = Math.min(p.looseEnds ?? 0, all);
        bumpFinding(job, "forwarded", findings);
        bump(job, "forwarded", all - findings);
      }
    }
    return { routing, looseEnds };
  }

  /**
   * The route hold a session had when the last server left it (AFK-673),
   * read back off its own events for the server that adopts its runner:
   * `wokenByRoute` and `revivedBy` live only in the memory of the server that
   * set them.
   *
   * Its current life is everything since the `starting` that began it, plus
   * what was said just before that `starting`, which is where a revive's
   * first input lands (`revive` calls `first` before `start`). It was woken
   * by the route where `route_woken` (`LiveSession.wakeForRoute`) is in that
   * life and the user has not spoken since: their `user_input` clears both,
   * as `LiveSession` does. `askingTodos` are the refs of the todos whose
   * batches reached it this life since the user last spoke, newest first:
   * the Dos that may still hold it awake, for the adopter to look up live.
   *
   * Read `ROUTE_HOLD_EVENTS` of those events at a time, newest first
   * (AFK-726), and the next page only where the life runs on past it
   * (AFK-8984), so a life of a session that has rested thousands of times
   * is read to its start, a page per statement.
   */
  async function routeHoldOf(sessionId: string): Promise<{ wokenByRoute: boolean; askingTodos: string[] }> {
    const page = db.prepare(
      `SELECT seq, type, payload FROM session_events WHERE session_id = ?
        AND type IN ('route_woken', 'questions_routed', 'user_input', 'status') AND seq < ?
        ORDER BY seq DESC
        LIMIT ${ROUTE_HOLD_EVENTS}`,
    );
    const askingTodos: string[] = [];
    let started = false;
    for (let before = Number.MAX_SAFE_INTEGER; ; ) {
      const rows = (await page.all(sessionId, before)) as { seq: number | string; type: string; payload: string }[];
      for (const row of rows) {
        if (row.type === "user_input") return { wokenByRoute: false, askingTodos };
        if (row.type === "route_woken") return { wokenByRoute: true, askingTodos };
        const p = JSON.parse(row.payload) as { todo?: unknown; status?: unknown };
        if (row.type === "questions_routed") {
          if (typeof p.todo === "string" && !askingTodos.includes(p.todo)) askingTodos.push(p.todo);
        } else if (p.status === "starting") {
          if (started) return { wokenByRoute: false, askingTodos };
          started = true;
        } else if (started && (p.status === "ended" || p.status === "error")) {
          return { wokenByRoute: false, askingTodos };
        }
      }
      if (rows.length < ROUTE_HOLD_EVENTS) return { wokenByRoute: false, askingTodos };
      before = Number(rows.at(-1)!.seq);
    }
  }

  /**
   * Is this session holding a loose end it took over, with no card to the
   * user since (AFK-296)?
   *
   * The fact `guardHoldingFinding` stands on. adr/0035 named the open risk:
   * once an origin answers `mine` the Do closes, and the finding lives only
   * in the origin's own conversation until it raises a card of its own. If
   * the platform ends that session first, the finding is gone with no sign.
   *
   * Two indexed reads on the session's own events, because the taking is
   * recorded here rather than on the Do that asked — `origin_answered` sits
   * on the asker, and finding it from here would mean walking every todo this
   * session ever filed on every turn-end.
   *
   * **A card of any kind clears it — and, since AFK-344, so does a
   * `finding_discharged` event.** The obligation adr/0035 writes is to bring
   * the user the result, and on most origins that is a card: the user seeing
   * it is what makes the finding safe, whatever they then say, and an origin
   * that carded honestly and was told no must not read as still holding it
   * for ever. The cost is that a card about something else clears one
   * wrongly — taken deliberately, since this is a backstop against silence,
   * not a ledger of findings.
   *
   * A product manager on a role product has no card for this at all
   * (`roleLooseEndMoves`): it files or declines with its reason on the
   * answer itself, so the same backstop would starve on a session that did
   * exactly what it was told. `LiveSession.recordTurn` emits
   * `finding_discharged` the moment such a session calls `add_todo` or
   * `edit_doc` while holding a finding, and it clears this exactly as a card
   * does — loosely, on purpose: it is evidence the session did something
   * durable about *a* finding, not proof it was *this* one.
   */
  async function holdsTakenFinding(sessionId: string, cardTool: string): Promise<boolean> {
    const taken = (await db
      .prepare(
        `SELECT MAX(seq) AS seq FROM session_events
          WHERE session_id = ? AND type = 'finding_taken'`,
      )
      .get(sessionId)) as { seq: number | null } | undefined;
    if (taken?.seq == null) return false;
    const discharged = await db
      .prepare(`SELECT 1 FROM session_events e WHERE e.session_id = ? AND ${dischargedAfter("?")} LIMIT 1`)
      .get(sessionId, taken.seq, cardTool);
    return !discharged;
  }

  /**
   * Every session holding a finding it took over (AFK-304), by the same rule
   * `holdsTakenFinding` reads one by: its last `finding_taken`, with no card
   * and no `finding_discharged` after it. The Inbox lists those not live as
   * having ended holding one; a live one is the rest verdict's guard's.
   *
   * One scan of the takes, which `idx_events_type_at` serves, then the same
   * indexed read per take as the guard makes.
   */
  async function listHeldFindings(cardTool: string): Promise<HeldFinding[]> {
    const rows = (await db
      .prepare(
        `WITH taken AS (
           SELECT DISTINCT ON (session_id) session_id, seq, payload, created_at
             FROM session_events WHERE type = 'finding_taken'
            ORDER BY session_id, seq DESC
         )
         SELECT t.session_id, t.payload, t.created_at FROM taken t
          WHERE NOT EXISTS (
            SELECT 1 FROM session_events e WHERE e.session_id = t.session_id AND ${dischargedAfter("t.seq")}
          )`,
      )
      .all(cardTool)) as { session_id: string; payload: unknown; created_at: string | Date }[];
    return rows.map((r) => {
      const p = (typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload) as { todo?: unknown; questions?: unknown };
      const questions = Array.isArray(p?.questions) ? p.questions.filter((q): q is string => typeof q === "string") : [];
      return {
        sessionId: r.session_id,
        todo: typeof p?.todo === "string" ? p.todo : null,
        questions,
        takenAt: new Date(r.created_at).toISOString(),
      };
    });
  }

  /**
   * Every wake this session was given to review its finished work (AFK-296,
   * re-keyed on the group by AFK-305), oldest first: when, which group — the
   * epic's ref, or null for the todos it filed into none — and whether the
   * wake revived it or found it already live.
   *
   * One row per `work_review` event, which is the only record there is that a
   * review happened: the stamp in `work_reviews` holds the latest only, and
   * the sweep stamps a group it could not wake at all, so it counts attempts
   * rather than wakes.
   *
   * Every wake, not one group's, because a window closes at the next wake
   * whichever group that one was for — see `reviewsOfGroup`.
   *
   * `revived` is on the event because a card raised by an origin that was
   * already mid-grill may be nothing to do with the review, and a reader that
   * cannot tell the two apart has to trust every card equally.
   */
  async function workReviewWakes(
    sessionId: string,
  ): Promise<{ at: string; seq: number; epic: string | null; revived: boolean }[]> {
    const rows = (await db
      .prepare(
        `SELECT seq, payload, created_at FROM session_events
          WHERE session_id = ? AND type = 'work_review' ORDER BY seq`,
      )
      .all(sessionId)) as { seq: number; payload: string; created_at: string }[];
    return rows
      .map((r) => ({ ...r, p: JSON.parse(r.payload) as { epic?: string | null; revived?: boolean } }))
      .map((r) => ({
        at: r.created_at,
        seq: r.seq,
        epic: r.p.epic ?? null,
        revived: r.p.revived === true,
      }));
  }

  /**
   * How this session last ended, and when, or null — it never has (AFK-472).
   * `by` is the `session_ended` event's: `you` for the user's End, which a
   * peer's message must never overturn, `finished` for the platform's,
   * `closed` for a Do whose todo someone else closed (AFK-804), `afk` for
   * the boot sweep's and the idle hold's, which `idle` marks (AFK-8246),
   * and an idle Verify's, which `verifyIdle` marks (AFK-11200).
   * `at` is its newest event of any kind, which is when a process that
   * died without saying so stopped too.
   */
  async function lastSessionEnd(sessionId: string): Promise<{ by: string | null; idle: boolean; verifyIdle: boolean; at: string } | null> {
    const newest = (await db
      .prepare("SELECT created_at FROM session_events WHERE session_id = ? ORDER BY seq DESC LIMIT 1")
      .get(sessionId)) as { created_at: string } | undefined;
    if (!newest) return null;
    const ended = (await db
      .prepare(
        `SELECT payload FROM session_events
          WHERE session_id = ? AND type = 'session_ended' ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId)) as { payload: string } | undefined;
    const p = ended ? (JSON.parse(ended.payload) as { by?: string; idle?: boolean; verifyIdle?: boolean }) : null;
    return { by: p?.by ?? null, idle: p?.idle === true, verifyIdle: p?.verifyIdle === true, at: newest.created_at };
  }

  /**
   * Who last ended each of these sessions (AFK-3841): the `by` of its newest
   * `session_ended`, null where one names nobody, and absent where it has
   * none. One statement for the whole set, so a read that judges many rows
   * never reads them one by one.
   */
  async function sessionsEndedBy(sessionIds: string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ids.value AS id, ended.by
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT payload ->> 'by' AS by FROM session_events
              WHERE session_id = ids.value AND type = 'session_ended' ORDER BY seq DESC LIMIT 1
           ) ended`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as { id: string; by: string | null }[];
    for (const row of rows) out[row.id] = row.by ?? null;
    return out;
  }

  /**
   * Who ended this session after `since` (AFK-2837), by its newest
   * `session_ended` since then: a revive that waited out a store outage
   * reads whether a person acted meanwhile. Null where nobody ended it.
   */
  async function sessionEndedSince(sessionId: string, since: string): Promise<{ by: string | null } | null> {
    const ended = (await db
      .prepare(
        `SELECT payload FROM session_events
          WHERE session_id = ? AND type = 'session_ended' AND created_at > ?::timestamptz ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId, since)) as { payload: string } | undefined;
    if (!ended) return null;
    return { by: (JSON.parse(ended.payload) as { by?: string }).by ?? null };
  }

  /**
   * When this session's todo was last edited, where that was after the
   * session last stopped (AFK-2590): its newest end as `ENDS` in measures.ts
   * reads one, a `status` of `ended` or `error`, a `session_ended`, or the
   * boot sweep's `RESTARTED_MID_TURN` error. `rest_until`, `wait_for` and
   * `end_session` write only the status, so `session_ended` alone misses
   * them. Null where it never stopped, or the title and body are as they
   * were then.
   */
  async function todoEditedSinceStop(sessionId: string, todoId: string): Promise<{ stoppedAt: string; editedAt: string } | null> {
    const row = (await db
      .prepare(
        `SELECT s.at AS "stoppedAt", t.updated_at AS "editedAt"
           FROM (SELECT max(created_at) AS at FROM session_events
                  WHERE session_id = ?
                    AND ((type = 'status' AND payload #>> '{status}' IN ('ended', 'error'))
                         OR type = 'session_ended'
                         OR (type = 'error' AND payload #>> '{message}' = ?))) s
           JOIN todos t ON t.id = ? AND t.updated_at > s.at`,
      )
      .get(sessionId, RESTARTED_MID_TURN, todoId)) as { stoppedAt: string; editedAt: string } | undefined;
    return row ?? null;
  }

  /** How many main-thread turns one statement reads back for words, past the newest events. */
  const SAID_PAGE = 200;

  /**
   * How warm a session is for a route to revive (AFK-700): when its newest
   * top-level assistant turn was written, and the context its conversation
   * held then — input, cache reads and cache writes and
   * output, as the transcript fold's `usage.totalTokens` counts it. A Kiro
   * session's turns carry no usage (AFK-10254), so its context is its
   * newest `afk_context` share of the newest window one gave, as the fold
   * reads it into the pie, or of `KIRO_UNSAID_WINDOW` where none gave one.
   * Zero where no turn has reported; a subagent's turns carry their own
   * usage and are skipped. The time is the turn's, not the session's newest
   * event's (AFK-8246): only a turn writes the prompt cache, so an
   * adoption's `status` or an idle end's own `session_ended` read it warm
   * for an hour it never was. Both this and `lastSaidBySession` read the
   * session's newest `RECENT_EVENTS` first, backwards through
   * `(session_id, seq)` (AFK-653): asked of the whole session, the planner
   * guessed one matching row, bitmap-scanned its entire range and reparsed
   * every payload, about 40 ms a call under the real board's load. Where
   * that page holds none, the next is read, back to the session's first
   * event (AFK-8984), so a turn older than a page is found, not read as none.
   */
  async function sessionWarmth(sessionId: string): Promise<{ lastAt: string | null; contextTokens: number }> {
    const page = db.prepare(
      `WITH recent AS (
         SELECT seq, type, payload, created_at FROM session_events
          WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ${RECENT_EVENTS}
       )
       SELECT (SELECT min(seq) FROM recent) AS floor, (SELECT count(*) FROM recent) AS n, t.payload, t.created_at,
              (SELECT payload ->> 'percent' FROM recent
                WHERE type = 'sdk' AND payload ->> 'subtype' = 'afk_context'
                ORDER BY seq DESC LIMIT 1) AS percent,
              (SELECT payload ->> 'context_window' FROM recent
                WHERE type = 'sdk' AND payload ->> 'subtype' = 'afk_context' AND payload ->> 'context_window' IS NOT NULL
                ORDER BY seq DESC LIMIT 1) AS context_window
         FROM (SELECT 1) one
         LEFT JOIN LATERAL (
           SELECT payload, created_at FROM recent
            WHERE type = 'sdk'
              AND payload ->> 'type' = 'assistant'
              AND payload ->> 'parent_tool_use_id' IS NULL
            ORDER BY seq DESC LIMIT 1
         ) t ON true`,
    );
    const { turn, percent, window } = await warmthPages(page, sessionId);
    const usageTokens = usageTokensOf(turn);
    return { lastAt: turn?.created_at ?? null, contextTokens: usageTokens > 0 ? usageTokens : sharedTokensOf(percent, window) };
  }

  /**
   * What each of these sessions last said in words (AFK-685): the text of
   * its newest top-level assistant turn that has any, for the Inbox's
   * stuck-session pane. A turn that only called tools says nothing, so the
   * newest few are read and the first with text taken. Absent where none has.
   */
  /**
   * The newest few events of these types each session wrote after its own
   * moment, oldest first (AFK-861): what woke a session that was stuck, read
   * as it leaves the Inbox. `WAKES_PER_SESSION` each in one statement, and
   * where more came after the moment and those aren't `enough` for the
   * caller, as when the turn they end began before them, the next
   * `WAKES_PER_SESSION` back, a page at a time, until they are or the
   * moment is reached (AFK-8984).
   */
  async function wakesSince(asked: { sessionId: string; since: string }[], types: string[], enough: (wakes: SessionWake[]) => boolean): Promise<Map<string, SessionWake[]>> {
    type Row = { id: string; seq: number | string; type: string; payload: string | Record<string, unknown>; created_at: string | Date };
    const wakeOf = (row: Row): SessionWake => ({
      type: row.type,
      payload: typeof row.payload === "string" ? (JSON.parse(row.payload) as Record<string, unknown>) : row.payload,
      at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    });
    const out = new Map<string, SessionWake[]>();
    if (asked.length === 0 || types.length === 0) return out;
    // Every session at once (AFK-723), each a backward seek to its moment, one past a page to tell whether more came.
    const rows = (await db
      .prepare(
        `SELECT a.id, w.seq, w.type, w.payload, w.created_at
           FROM json_to_recordset(?::json) AS a(id text, since timestamptz)
           CROSS JOIN LATERAL (
             SELECT seq, type, payload, created_at FROM session_events
              WHERE session_id = a.id AND created_at > a.since
                AND type IN (SELECT json_array_elements_text(?::json))
              ORDER BY seq DESC LIMIT ${WAKES_PER_SESSION + 1}
           ) w
          ORDER BY a.id, w.seq`,
      )
      .all(JSON.stringify(asked.map((a) => ({ id: a.sessionId, since: a.since }))), JSON.stringify(types))) as Row[];
    const read = new Map<string, Row[]>();
    for (const row of rows) read.set(row.id, [...(read.get(row.id) ?? []), row]);
    const back = db.prepare(
      `SELECT ? AS id, seq, type, payload, created_at FROM session_events
        WHERE session_id = ? AND seq < ? AND created_at > ?::timestamptz
          AND type IN (SELECT json_array_elements_text(?::json))
        ORDER BY seq DESC LIMIT ${WAKES_PER_SESSION + 1}`,
    );
    for (const a of asked) {
      let got = read.get(a.sessionId);
      if (!got) continue;
      // The oldest row is one past the page: more came before the rest.
      let more = got.length > WAKES_PER_SESSION;
      if (more) got = got.slice(1);
      while (more && !enough(got.map(wakeOf))) {
        const page = ((await back.all(a.sessionId, a.sessionId, Number(got[0].seq), a.since, JSON.stringify(types))) as Row[]).reverse();
        more = page.length > WAKES_PER_SESSION;
        got = [...(more ? page.slice(1) : page), ...got];
      }
      out.set(a.sessionId, got.map(wakeOf));
    }
    return out;
  }

  /**
   * What last woke each of these explorations, for the row and Details
   * (AFK-1593), in one statement: per session, its newest wake or person's
   * turn (`WAKE_EVENTS`), its newest routed question or review, and the seq
   * of its newest rest. A wake is running only while no rest and no
   * person's turn has come after it; the caller reads that from the seqs.
   * Each seek reads from its session's birth on (`BORN`, AFK-8570), and
   * reads one type (AFK-10422): the newest event of each of `WAKE_EVENTS`,
   * one seek of `(session_id, type, seq)` that stops at its first row, the
   * types written into the statement so each is an index condition. The
   * newest of those is the wake, and the newest of the routed two, which
   * are among them, the routed one. A seek of the types together walked a
   * session's events back from its newest until a wake came, every event
   * since its last wake.
   */
  async function explorationWakes(sessionIds: string[]): Promise<Map<string, ExplorationWakeRead>> {
    const out = new Map<string, ExplorationWakeRead>();
    if (sessionIds.length === 0) return out;
    for (const t of WAKE_EVENTS) if (!/^[a-z_]+$/.test(t)) throw new Error(`not an event type: ${t}`);
    const types = WAKE_EVENTS.map((t) => `('${t}')`).join(", ");
    const rows = (await db
      .prepare(
        `SELECT ids.value AS id, w.wakes,
                (SELECT seq FROM session_events
                  WHERE session_id = ids.value AND type = 'rest' AND ${BORN} ORDER BY seq DESC LIMIT 1) AS rest_seq
           FROM json_array_elements_text(?::json) AS ids(value)
           JOIN sessions s ON s.id = ids.value
           LEFT JOIN LATERAL (
             SELECT json_agg(json_build_object('type', f.type, 'payload', f.payload, 'at', f.created_at, 'seq', f.seq)) AS wakes
               FROM (VALUES ${types}) AS t(type)
               CROSS JOIN LATERAL (
                 SELECT type, payload, created_at, seq FROM session_events
                  WHERE session_id = ids.value AND type = t.type AND ${BORN}
                  ORDER BY seq DESC LIMIT 1
               ) f
           ) w ON true`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as ({ id: string } & ExplorationWakeRow)[];
    for (const row of rows) out.set(row.id, explorationWakeOf(row));
    return out;
  }

  /**
   * What `exploration_latest` and `exploration_prompts` keep of these
   * explorations (AFK-8839) and role sessions (AFK-10422), in one statement:
   * for each with a kept row, its newest event's moment, its wakes as
   * `explorationWakes` reads them (the newest rest's seq from its standing,
   * `exploration_standings`' or `role_standings'`) and its first prompt, as
   * `lastEventAtBySession` and `firstPromptBySession` read them. An id with no
   * kept row, a Do's or a role's session older than its role's 40 newest when
   * the step filled them, is absent, and its caller seeks its events as before. Each read is a seek of a primary key, so a
   * page's rows read the same pages however many explorations there are.
   */
  async function explorationLatest(sessionIds: string[]): Promise<Map<string, ExplorationLatest>> {
    const out = new Map<string, ExplorationLatest>();
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT l.*, COALESCE(k.rest_seq, rk.rest_seq) AS rest_seq, p.prompt
           FROM exploration_latest l
           LEFT JOIN exploration_standings k ON k.session_id = l.session_id
           LEFT JOIN role_standings rk ON rk.session_id = l.session_id
           LEFT JOIN exploration_prompts p ON p.session_id = l.session_id
          WHERE l.session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as LatestRow[];
    const iso = (at: string | Date | null) => (at === null ? null : new Date(at).toISOString());
    // The payload keys `explorationWakeOf` reads, as the step keeps them.
    const payload = (todo: string | null, looseEnd: boolean | null, delivered: string | null, from: string | null) => ({
      ...(todo !== null ? { todo } : {}),
      ...(looseEnd ? { looseEnd: true } : {}),
      ...(delivered !== null ? { delivered } : {}),
      ...(from !== null ? { from } : {}),
    });
    for (const r of rows) {
      const text = r.prompt?.trim() ? r.prompt : null;
      out.set(r.session_id, {
        lastEventAt: iso(r.last_at),
        prompt: text,
        wakes: {
          latest:
            r.wake_type !== null
              ? { type: r.wake_type, payload: payload(r.wake_todo, r.wake_loose_end, r.wake_delivered, r.wake_from), at: iso(r.wake_at)!, seq: Number(r.wake_seq) }
              : null,
          routed:
            r.routed_type !== null
              ? { type: r.routed_type, payload: payload(r.routed_todo, r.routed_loose_end, r.routed_delivered, null), at: iso(r.routed_at)! }
              : null,
          restSeq: Number(r.rest_seq ?? 0),
        },
      });
    }
    return out;
  }

  async function lastSaidBySession(sessionIds: string[]): Promise<Map<string, { text: string; at: string }>> {
    const out = new Map<string, { text: string; at: string }>();
    if (sessionIds.length === 0) return out;
    // Every session at once (AFK-723): a LATERAL per id, each the same
    // backwards seek of `(session_id, seq)` the one-session read made.
    const rows = (await db
      .prepare(
        `SELECT ids.value AS id, said.payload, said.created_at
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT seq, payload, created_at FROM (
               SELECT seq, type, payload, created_at FROM session_events
                WHERE session_id = ids.value ORDER BY seq DESC LIMIT ${RECENT_EVENTS}
             ) recent
              WHERE type = 'sdk'
                AND payload ->> 'type' = 'assistant'
                AND payload ->> 'parent_tool_use_id' IS NULL
              ORDER BY seq DESC LIMIT 20
           ) said
          ORDER BY ids.value, said.seq DESC`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as {
      id: string;
      payload: string | Record<string, unknown>;
      created_at: string;
    }[];
    for (const row of rows) {
      if (out.has(row.id)) continue;
      const text = saidIn(row.payload);
      if (text) out.set(row.id, { text, at: row.created_at });
    }
    // Those that said nothing in their newest events are read on back through
    // their main-thread turns alone, on idx_events_session_type, a page of each
    // in one statement for them all, until each has words or no more (AFK-8984).
    const turns = db.prepare(
      `SELECT a.id, t.seq, t.payload, t.created_at
         FROM json_to_recordset(?::json) AS a(id text, before bigint)
         CROSS JOIN LATERAL (
           SELECT seq, payload, created_at FROM session_events
            WHERE session_id = a.id AND type = 'sdk' AND seq < a.before
              AND payload ->> 'type' = 'assistant' AND payload ->> 'parent_tool_use_id' IS NULL
            ORDER BY seq DESC LIMIT ${SAID_PAGE}
         ) t
        ORDER BY a.id, t.seq DESC`,
    );
    let left = [...new Set(sessionIds)].filter((id) => !out.has(id)).map((id) => ({ id, before: Number.MAX_SAFE_INTEGER }));
    while (left.length > 0) {
      const page = (await turns.all(JSON.stringify(left))) as { id: string; seq: number | string; payload: string | Record<string, unknown>; created_at: string }[];
      const next: typeof left = [];
      for (const a of left) {
        const mine = page.filter((r) => r.id === a.id);
        const said = mine.find((r) => saidIn(r.payload));
        if (said) out.set(a.id, { text: saidIn(said.payload)!, at: said.created_at });
        else if (mine.length === SAID_PAGE) next.push({ id: a.id, before: Number(mine.at(-1)!.seq) });
      }
      left = next;
    }
    return out;
  }

  /**
   * The request id of this session's newest card with no answer in the log,
   * or null (AFK-703). `adopt` reads it to close the card a restart took
   * from under the session: the server that held it is gone, and the runner
   * is about to ask the same call again as a new one.
   */
  /**
   * Whether the log's last word on this session's question card is a card
   * (AFK-741): a `grill` event whose payload is not null. What draws one
   * while the session is live, and so what an adopting server must close.
   */
  async function openGrill(sessionId: string): Promise<boolean> {
    const row = (await db
      .prepare("SELECT payload FROM session_events WHERE session_id = ? AND type = 'grill' ORDER BY seq DESC LIMIT 1")
      .get(sessionId)) as { payload: unknown } | undefined;
    if (!row) return false;
    const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
    return payload !== null;
  }

  async function openPermissionRequest(sessionId: string): Promise<string | null> {
    const row = (await db
      .prepare(
        `SELECT payload ->> 'requestId' AS "requestId" FROM session_events r
          WHERE r.session_id = ? AND r.type = 'permission_request'
            AND NOT EXISTS (
              SELECT 1 FROM session_events x
               WHERE x.session_id = r.session_id AND x.seq > r.seq
                 AND x.type = 'permission_resolved'
                 AND x.payload ->> 'requestId' = r.payload ->> 'requestId'
            )
          ORDER BY r.seq DESC LIMIT 1`,
      )
      .get(sessionId)) as { requestId: string | null } | undefined;
    return row?.requestId ?? null;
  }

  /**
   * The first question card this session put to anyone after `seq`, by its
   * own sequence number.
   *
   * Seq rather than time, because the caller is asking which wake a card
   * belongs to and both are events on this one session: `seq` totals them,
   * where two events written inside one millisecond share a timestamp and
   * the answer becomes a coin toss.
   */
  async function questionCardAfter(sessionId: string, seq: number, cardTool: string): Promise<number | null> {
    const row = (await db
      .prepare(
        `SELECT seq FROM session_events
          WHERE session_id = ? AND seq > ? AND type = 'permission_request'
            AND payload ->> 'toolName' = ?
          ORDER BY seq LIMIT 1`,
      )
      .get(sessionId, seq, cardTool)) as { seq: number } | undefined;
    return row?.seq ?? null;
  }

  /**
   * Store one attached file and hand back the ref that goes in the event.
   * The bytes never travel with the transcript again: everything downstream
   * carries the id and fetches them if it wants them.
   */
  async function addSessionAttachment(
    sessionId: string,
    file: { name: string; mediaType: string; bytes: Buffer; text?: string },
  ): Promise<AttachmentRef> {
    const id = randomUUID();
    // An Office file's text, as read at send (AFK-14763), kept beside its bytes so a held message or Start again sends it without reading the file again.
    await db.prepare(
      "INSERT INTO session_attachments (id, session_id, name, media_type, size, bytes, text) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(id, sessionId, file.name, file.mediaType, file.bytes.length, file.bytes, file.text ?? null);
    return { id, name: file.name, mediaType: file.mediaType, size: file.bytes.length };
  }

  /**
   * One attachment's bytes, scoped to its session — the id alone would serve
   * it, but the route addresses it by both, and asking for both here is what
   * makes a guessed id on the wrong session a 404 rather than a read.
   */
  async function getSessionAttachment(
    sessionId: string,
    id: string,
  ): Promise<(AttachmentRef & { bytes: Buffer; text?: string }) | null> {
    const row = (await db
      .prepare(
        "SELECT id, name, media_type, size, bytes, text FROM session_attachments WHERE session_id = ? AND id = ?",
      )
      .get(sessionId, id)) as
      | { id: string; name: string; media_type: string; size: number; bytes: Buffer; text: string | null }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      mediaType: row.media_type,
      size: row.size,
      bytes: row.bytes,
      text: row.text ?? undefined,
    };
  }

  /**
   * The rows nothing live claims that a boot revives rather than ends
   * (AFK-658): their runner (AFK-659) went while they still had work in hand, and a
   * resume handle means it can be picked up. Two kinds:
   *
   * - **mid-turn**: `starting`, `running`, `awaiting_permission`, `retrying`
   *   or `compacting`, which `reconcileDeadSessions` would mark `error`;
   * - **waiting on a task**: `idle`, its last rest `waiting` with a real
   *   background task live (AFK-362's clean class). The task's wake died
   *   with the process and can never come.
   *
   * Whether its job may still be revived at all is the manager's call
   * (`isResumable`); this is only what the rows say.
   */
  async function sessionsLostMidWork(
    liveIds: Iterable<string> = [],
  ): Promise<{ id: string; kind: "mid_turn" | "waiting_on_task" }[]> {
    const live = new Set(liveIds);
    const midTurn = (
      (await db
        .prepare(
          "SELECT id FROM sessions WHERE status IN ('starting','running','awaiting_permission','retrying','compacting') AND cli_session_id IS NOT NULL",
        )
        .all()) as { id: string }[]
    ).filter((r) => !live.has(r.id));
    const lastRest = db.prepare(
      "SELECT payload FROM session_events WHERE session_id = ? AND type = 'rest' ORDER BY seq DESC LIMIT 1",
    );
    const waiting: { id: string }[] = [];
    for (const r of (await db
      .prepare("SELECT id FROM sessions WHERE status = 'idle' AND cli_session_id IS NOT NULL")
      .all()) as { id: string }[]) {
      if (live.has(r.id)) continue;
      const row = (await lastRest.get(r.id)) as { payload: string } | undefined;
      if (!row) continue;
      try {
        const rest = JSON.parse(row.payload) as { state?: unknown; realTasks?: unknown };
        if (rest.state === "waiting" && typeof rest.realTasks === "number" && rest.realTasks > 0) waiting.push(r);
      } catch {
        continue;
      }
    }
    return [
      ...midTurn.map((r) => ({ id: r.id, kind: "mid_turn" as const })),
      ...waiting.map((r) => ({ id: r.id, kind: "waiting_on_task" as const })),
    ];
  }

  /**
   * The rows a boot revives that a runner's death left in `error` while afk
   * ran (AFK-4414): the pump said `error` and handed the revive to
   * `reviveDied`, which lives only in that server's memory, so a restart
   * before it ran lost it. Each is a row in `error` with a resume handle whose
   * newest `error` event is the pump's own for a runner that died with work
   * in hand (its `lost`), written after `since`. An error written after it —
   * a second OOM kill's, a revive that could not reach it — or one written
   * before `lost` was, is not.
   *
   * With each: when it died, and when it was last revived before that (its
   * newest `runner_lost`), which the quiet rule reads here rather than from
   * one server's memory. A revive held because OpenBao was out (`held`,
   * AFK-5764) is the pump's too, its `lost` the work it had in hand, and its
   * last revive none: that start never came up, so no runner died after it. Read from `(type, created_at)` (`idx_events_type_at`):
   * a few errors in the window, never a walk of every errored session.
   */
  async function sessionsDiedUnrevived(
    since: string,
  ): Promise<{ id: string; kind: "mid_turn" | "waiting_on_task"; diedAt: string; revivedAt: string | null }[]> {
    const rows = (await db
      .prepare(
        `SELECT e.session_id AS id, e.payload->>'lost' AS kind, e.created_at AS died_at,
                CASE WHEN e.payload->>'held' = 'openbao' THEN NULL ELSE
                (SELECT max(r.created_at) FROM session_events r
                  WHERE r.session_id = e.session_id AND r.type = 'runner_lost' AND r.seq < e.seq) END AS revived_at
           FROM session_events e JOIN sessions s ON s.id = e.session_id
          WHERE e.type = 'error' AND e.created_at > ?::timestamptz
            AND e.payload->>'lost' IN ('mid_turn', 'waiting_on_task')
            AND s.status = 'error' AND s.cli_session_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM session_events l WHERE l.session_id = e.session_id AND l.type = 'error' AND l.seq > e.seq)
          ORDER BY e.seq`,
      )
      .all(since)) as { id: string; kind: "mid_turn" | "waiting_on_task"; died_at: string | Date; revived_at: string | Date | null }[];
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      diedAt: new Date(r.died_at).toISOString(),
      revivedAt: r.revived_at === null ? null : new Date(r.revived_at).toISOString(),
    }));
  }

  /**
   * When this session was last revived (its newest `runner_lost`) before
   * `before` (AFK-4414): what keeps a runner that cannot stay up from being
   * revived in a loop, read from the store so a restart can't reset it.
   */
  async function lastRunnerRevive(sessionId: string, before: string): Promise<string | null> {
    const row = (await db
      .prepare(
        "SELECT max(created_at) AS at FROM session_events WHERE session_id = ? AND type = 'runner_lost' AND created_at <= ?::timestamptz",
      )
      .get(sessionId, before)) as { at: string | Date | null } | undefined;
    return row?.at ? new Date(row.at).toISOString() : null;
  }

  /**
   * The stored word of this session's pod ending between `from` and `to`
   * (AFK-4414): its newest `cell_moved` and `pod_ended` in that stretch, what
   * a boot's revive reads for a move or an OOM kill the cell told a server
   * that has since gone.
   */
  async function podEndsBetween(
    sessionId: string,
    from: string,
    to: string,
  ): Promise<{ moved: Record<string, unknown> | null; ended: Record<string, unknown> | null }> {
    const rows = (await db
      .prepare(
        `SELECT type, payload FROM session_events
          WHERE session_id = ? AND type IN ('cell_moved', 'pod_ended') AND created_at BETWEEN ?::timestamptz AND ?::timestamptz
          ORDER BY seq`,
      )
      .all(sessionId, from, to)) as { type: string; payload: string | Record<string, unknown> }[];
    const parse = (p: string | Record<string, unknown>) => (typeof p === "string" ? (JSON.parse(p) as Record<string, unknown>) : p);
    let moved: Record<string, unknown> | null = null;
    let ended: Record<string, unknown> | null = null;
    for (const r of rows) {
      if (r.type === "cell_moved") moved = parse(r.payload);
      else ended = parse(r.payload);
    }
    return { moved, ended };
  }

  /**
   * Every non-terminal row nothing live claims, corrected at boot (TODO-56).
   * `liveIds` is `liveSessions.listLive()`'s own ids — the same source the
   * global bell reads instead of this column, precisely because the column
   * alone cannot tell a live session from a dead one. A row is dead because
   * nothing live claims it, not because its status merely looks stale: at a
   * cold boot the live map is empty and every non-terminal row qualifies,
   * but `register()` can in principle run again inside one process (a dev
   * recompile is exactly the case every other clock in `instrumentation.ts`
   * guards against), and a version that trusted status alone would there
   * mark a session this process is mid-turn on as dead out from under it.
   * Filtering by the live map instead makes that call safe unconditionally,
   * with no run-once flag to maintain.
   *
   * `idle` was a turn that finished cleanly with nobody left to hear it
   * stop, so it becomes `ended` — exactly what an idle session already
   * looks like once a human presses End (AFK-1). `resume()` gates on
   * `cli_session_id` alone, never `status`, so this forecloses nothing. The
   * rest were doing something when their process vanished and become
   * `error`, the same status a stream that dies mid-turn already reaches
   * (`LiveSession.pump`).
   *
   * Each reconciled row gets the same kind of transcript line a
   * human-caused ending already gets, so reopening one later says why it
   * changed rather than presenting a silent jump.
   */
  async function reconcileDeadSessions(
    liveIds: Iterable<string> = [],
  ): Promise<{ ended: string[]; errored: string[] }> {
    const live = new Set(liveIds);
    return db.transaction(async () => {
      const idleRows = (
        (await db.prepare("SELECT id FROM sessions WHERE status = 'idle'").all()) as { id: string }[]
      ).filter((r) => !live.has(r.id));
      const midTurnRows = (
        (await db
          .prepare(
            "SELECT id FROM sessions WHERE status IN ('starting','running','awaiting_permission','retrying','compacting')",
          )
          .all()) as { id: string }[]
      ).filter((r) => !live.has(r.id));
      for (const { id } of idleRows) {
        await appendSessionEvent(id, "session_ended", { by: "afk" });
        await setSessionStatus(id, "ended");
      }
      for (const { id } of midTurnRows) {
        await appendSessionEvent(id, "error", { message: RESTARTED_MID_TURN });
        await setSessionStatus(id, "error");
      }
      return { ended: idleRows.map((r) => r.id), errored: midTurnRows.map((r) => r.id) };
    })();
  }

  /**
   * What this product's product manager did since `since` (AFK-381), for the
   * place's *Since you last answered*: what it placed on the Roadmap, what it
   * moved back, what it filed, and what it did with each loose end routed to
   * it. Read straight off the rows, not a tally — AFK-364 owns counting the
   * loose-end route; this lists it.
   *
   * - **Placed**: the `epic_placed` events `place_epic` writes on the
   *   product manager's own session (AFK-1190) that moved nothing back, an
   *   epic's or, since AFK-10210, a lone todo's an exploration filed, and
   *   the `todo_readied` events its `ready_todo` wrote before then. A row's
   *   own record keeps only its last move, and a person's drag writes it too.
   * - **Moved back**: the `epic_placed` events that moved an epic later in
   *   the order or out of it, and the rows a person moved last that one
   *   landed ahead of, each with its why.
   * - **Filed**: todos whose `creator_session_id` is one of its sessions.
   * - **Loose ends**: the `origin_answered` events a Do session on this
   *   product recorded with a product manager session as the origin, on a
   *   `loose_end` question — `taken` where it answered `mine`, homed
   *   otherwise, each with the `why` it gave.
   *
   * Both event reads start from `(type, created_at)` (`idx_events_type_at`)
   * — a few hundred rows in the whole table for these types — and check the
   * session after, never walking a session's events: a Do's transcript runs
   * to tens of thousands of rows, and one statement per session on
   * `(session_id, seq)` visited 1.55M of them on one product, blocking the
   * event loop for seconds. `(session_id || '')` keeps the planner off that
   * index, as the unary `+` did on SQLite.
   *
   * Each list is in the order its events were written, by `seq`, never by
   * `created_at` (AFK-899): the clock that stamps it can step back between
   * two writes, as a VM's does when it is resynced, and it is read when the
   * statement starts, before the append waits on its session's lock. One
   * session's appends take that lock in turn, so its `seq` is its order.
   *
   * `since` null reads everything.
   */
  async function productManagerActivity(productId: string, since: string | null): Promise<ProductManagerActivity> {
    const after = since ?? "-infinity";
    const pmIds = (
      (await db
        .prepare(
          "SELECT id FROM sessions WHERE altitude = 'product' AND attach_id = ? AND mode = 'product_manager'",
        )
        .all(productId)) as { id: string }[]
    ).map((r) => r.id);
    const out: ProductManagerActivity = { placed: [], movedBack: [], filed: [], looseEnds: [] };
    if (pmIds.length === 0) return out;
    for (const row of await pmPlacings(db, pmIds, after)) readPlacing(row, out);
    out.filed = await pmFiled(db, pmIds, after);
    out.looseEnds = await pmLooseEnds(db, productId, new Set(pmIds), after);
    return out;
  }

  return {
    productManagerActivity,
    createSession,
    recordStartLane,
    getSession,
    sessionsByIds,
    listSessionsOnTodos,
    getSessionByRef,
    sessionsByRefs,
    listSessionsFor,
    listSessionsInProduct,
    listExplorationSessions,
    sessionPage,
    sessionsInScope,
    explorationCounts,
    explorationStandings,
    explorationsMatching,
    explorationWakes,
    explorationLatest,
    setSessionStatus,
    recordSessionStatus,
    reconcileDeadSessions,
    sessionsLostMidWork,
    sessionsDiedUnrevived,
    lastRunnerRevive,
    podEndsBetween,
    setSessionCliId,
    forgetSessionCliId,
    setSessionSpawnAccount,
    recordSessionToolsByCommand,
    setSessionVerifyKind,
    sessionVerifyKindOf,
    markSessionLimited,
    clearSessionLimited,
    listLimitedSessions,
    listUnmarkedWindowRests,
    sessionSpawnAccount,
    liveSpawnAccountsByClient,
    accountLiveForClient,
    busyOnAccount,
    lastModelCallAt,
    lastDiskEvent,
    easeDiskFilling,
    lastTurnSaidNothing,
    setSessionRunner,
    clearSessionRunner,
    setSessionPresence,
    sessionPresence,
    lastRest,
    lastTaskLevel,
    peersMessaged,
    askNudgeRecord,
    markRestRead,
    openGrill,
    noteRunnerHello,
    setRunnerSeq,
    sessionMovedBytes,
    sessionPreemptions,
    sessionCellSized,
    setSessionMovedBytes,
    runnerOf,
    sessionWithRunnerToken,
    sessionsWithRunner,
    runnerCallResult,
    startRunnerCall,
    handOverRunnerCalls,
    pruneRunnerCalls,
    saveRunnerCall,
    setSessionTitle,
    setSessionOwner,
    lastOwnerChangedBy,
    ownerOfSessionWork,
    mintSessionRef,
    appendSessionEvent,
    appendRunnerDelivery,
    listSessionEvents,
    sessionEventRows,
    sessionTailRows,
    sessionEventAt,
    sessionEventKinds,
    listOriginAnswerEvents,
    originForwardedBy,
    originForwardedKinds,
    routeHolder,
    routesUnsettled,
    routedTo,
    answersKept,
    keptAnswersFor,
    lostAnswersFor,
    callToldSince,
    settledLiveSince,
    markHeard,
    tellCall,
    stampCallTells,
    markTaken,
    untellUnreceived,
    loseUnheardCalls,
    lastTurnBegun,
    lastTurnEnded,
    sessionFailedSince,
    answerEventsOf,
    listPeopleKnownEvents,
    listDialsEvents,
    listStartEvents,
    listToldEvents,
    toldEventsBetween,
    toldHeard,
    toldLostSince,
    newestGuardrailTask,
    lifeStartedBefore,
    countSessionEventsSince,
    deleteStreamDeltas,
    readPruneMarks,
    sessionsAfterRowid,
    lastEventAtBySession,
    todoHasEventOf,
    todoEventsOf,
    lastCellStartBySession,
    openRoomWaits,
    parkedEndsBySession,
    newestDoEnds,
    sessionsEndedBy,
    firstPromptBySession,
    routedOutcomes,
    roleRoutingFor,
    routedAskers,
    routeHoldOf,
    holdsTakenFinding,
    listHeldFindings,
    workReviewWakes,
    lastSessionEnd,
    sessionEndedSince,
    todoEditedSinceStop,
    sessionWarmth,
    lastSaidBySession,
    wakesSince,
    questionCardAfter,
    openPermissionRequest,
    addSessionAttachment,
    getSessionAttachment,
  };
}

export type Sessions = ReturnType<typeof makeSessions>;

/** The words in an assistant turn's payload, or null where it only called tools. */
function saidIn(payload: string | Record<string, unknown>): string | null {
  const message = (typeof payload === "string" ? JSON.parse(payload) : payload) as {
    message?: { content?: { type?: string; text?: string }[] | string };
  };
  const content = message.message?.content;
  const text = typeof content === "string"
    ? content
    : (content ?? []).filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n\n");
  return text.trim() || null;
}

/** Whether a `questions_routed` payload names the todo's ref and holds the question's exact text. */
function routesQuestion(p: Record<string, unknown> | null, todo: string, question: string): boolean {
  return p?.todo === todo && Array.isArray(p.questions) && p.questions.includes(question);
}

/** Each session's newest route, in the order the sessions first come. */
function newestBySession<T extends { sessionId: string; seq: number }>(routes: readonly T[]): T[] {
  const newest = new Map<string, T>();
  for (const r of routes) {
    if ((newest.get(r.sessionId)?.seq ?? -1) < r.seq) newest.set(r.sessionId, r);
  }
  return [...newest.values()];
}

/** The one of highest seq, the first of equals; null where there are none. */
function newestOf<T extends { seq: number }>(of: readonly T[]): T | null {
  return of.reduce<T | null>((best, r) => (best === null || best.seq < r.seq ? r : best), null);
}

/**
 * The seq after which `lastTaskLevel` reads a level: the first init of
 * the newest init's process, the one after the newest init that named
 * another process or none.
 */
async function taskLevelSince(db: PgDb, sessionId: string, init: { seq: number | string; process: string | null }): Promise<number> {
  // Where the newest init names no process, nothing places it: its own turn only.
  if (init.process === null) return Number(init.seq);
  const other = (await db
    .prepare(`SELECT MAX(seq) AS seq FROM session_events WHERE ${CLI_INIT_SQL} AND seq < ? AND ${CLI_PROCESS_SQL} IS DISTINCT FROM ?`)
    .get(sessionId, Number(init.seq), init.process)) as { seq: number | string | null } | undefined;
  const first = (await db
    .prepare(`SELECT MIN(seq) AS seq FROM session_events WHERE ${CLI_INIT_SQL} AND seq > ?`)
    .get(sessionId, Number(other?.seq ?? -1))) as { seq: number | string | null } | undefined;
  return first?.seq == null ? Number(init.seq) : Number(first.seq);
}

/** A session's newest top-level assistant turn, as `sessionWarmth` reads it. */
interface WarmthTurn {
  payload: string | Record<string, unknown>;
  created_at: string;
}

/**
 * `sessionWarmth`'s pages, newest first, until one holds a turn or the
 * session's first event is reached (AFK-8984): the turn, and a Kiro
 * session's newest context reading and window from the pages read
 * (AFK-10254).
 */
async function warmthPages(
  page: ReturnType<PgDb["prepare"]>,
  sessionId: string,
): Promise<{ turn: WarmthTurn | undefined; percent: number | null; window: number | null }> {
  let percent: number | null = null;
  let window: number | null = null;
  for (let before = Number.MAX_SAFE_INTEGER; ; ) {
    const r = (await page.get(sessionId, before)) as {
      floor: number | string | null;
      n: number | string;
      payload: string | Record<string, unknown> | null;
      created_at: string | null;
      percent: string | null;
      context_window: string | null;
    };
    percent = firstReading(percent, r.percent);
    window = firstReading(window, r.context_window);
    if (r.payload !== null && r.created_at !== null) return { turn: { payload: r.payload, created_at: r.created_at }, percent, window };
    if (Number(r.n) < RECENT_EVENTS || r.floor === null) return { turn: undefined, percent, window };
    before = Number(r.floor);
  }
}

/** The reading kept, or this page's where none is kept yet. */
function firstReading(kept: number | null, read: string | null): number | null {
  return kept ?? (read === null ? null : Number(read));
}

/** The context a turn's usage held: input, cache reads and cache writes and output. */
function usageTokensOf(turn: WarmthTurn | undefined): number {
  const message = turn ? (parseEventPayload(turn.payload) as { message?: { usage?: Record<string, number | undefined> } }) : null;
  const u = message?.message?.usage ?? {};
  return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
}

/** A Kiro session's context: its share of the window it gave, or of `KIRO_UNSAID_WINDOW`. */
function sharedTokensOf(percent: number | null, window: number | null): number {
  if (percent === null || !Number.isFinite(percent)) return 0;
  const of = Number.isFinite(window) && Number(window) > 0 ? Number(window) : KIRO_UNSAID_WINDOW;
  return Math.round((Math.max(0, Math.min(100, percent)) / 100) * of);
}

/** An asker's answer, forward or send-back event, with the questions it names in their places (AFK-9860). */
interface AnswerEvent {
  seq: number;
  at: number;
  type: string;
  p: Record<string, unknown>;
  named: string[];
}

/** An asker's tells into its calls, by the event's seq and the question's place in it. */
type CallTells = Map<string, { toldAt: number; lost: boolean }>;

/** What a holder answered that its asker never heard, with the holder that gave it. */
interface HeldAnswers {
  holderId: string;
  filedAs?: string;
  items: { question: string; [key: string]: unknown }[];
}

/**
 * The answer `lostAnswersFor` hands back for a question whose newest event
 * is `n`: none unless it is an `origin_answered` no held settle wrote, whose
 * tell into the call was lost, and which records its holder and picks.
 */
function lostAnswerOf(question: string, n: AnswerEvent, tells: CallTells): HeldAnswers[] {
  if (n.type !== "origin_answered" || n.p.held === true) return [];
  if (!tells.get(`${n.seq}:0`)?.lost) return [];
  if (typeof n.p.originSessionId !== "string" || !Array.isArray(n.p.labels)) return [];
  return [{ holderId: n.p.originSessionId, ...filedAsOf(n.p), items: [answerItem(question, n.p)] }];
}

/** An `origin_answered` payload's answer to one question: its picks, typed words, `mine` and why. */
function answerItem(question: string, p: Record<string, unknown>): { question: string; [key: string]: unknown } {
  return {
    question,
    labels: (p.labels as unknown[]).filter((l): l is string => typeof l === "string"),
    ...(typeof p.typed === "string" ? { other: p.typed } : {}),
    ...(p.mine === true ? { mine: true } : {}),
    why: typeof p.why === "string" ? p.why : "",
  };
}

/** The role a holder answered as, where it names one (AFK-9211). */
function filedAsOf(p: { filedAs?: unknown }): { filedAs?: string } {
  return typeof p.filedAs === "string" && p.filedAs ? { filedAs: p.filedAs } : {};
}

/** Whether an event's holder is a session, and the one asked for where one is. */
function fromHolder(holder: unknown, holderId: string | null): holder is string {
  return typeof holder === "string" && (holderId === null || holder === holderId);
}

/**
 * An `origin_answer_kept`'s answers, where it was written at or after
 * `since`, holds some and names only questions in `questions`.
 */
function keptOf(e: AnswerEvent, holder: string, questions: readonly string[], since: number): HeldAnswers[] {
  const items = Array.isArray(e.p.items) ? (e.p.items as { question: string }[]) : [];
  if (e.at < since || items.length === 0) return [];
  if (!items.every((i) => typeof i?.question === "string" && questions.includes(i.question))) return [];
  return [{ holderId: holder, ...filedAsOf(e.p), items }];
}

/**
 * The kept answers an answer or forward leaves unspent: it spends each
 * naming a question it told into a call the runner didn't lose.
 */
function spendKept(kept: HeldAnswers[], e: AnswerEvent, tells: CallTells): HeldAnswers[] {
  const spent = e.named.filter((_, place) => !tells.get(`${e.seq}:${place}`)?.lost);
  return kept.filter((k) => !k.items.some((item) => spent.includes(item.question)));
}

/** One wake event as `explorationWakes`'s statement aggregates it. */
interface FoundWake {
  type: string;
  payload: string | Record<string, unknown> | null;
  at: string;
  seq: number | string;
}

/** A session's row from `explorationWakes`'s statement: its newest wake events and newest rest. */
interface ExplorationWakeRow {
  wakes: string | FoundWake[] | null;
  rest_seq: number | string | null;
}

/** The event types that route a question or a review to a session. */
const ROUTED_WAKES: readonly string[] = ["questions_routed", "work_review"];

/** A session's wakes from its row: the newest wake, the newest routed one, and the newest rest's seq. */
function explorationWakeOf(row: ExplorationWakeRow): ExplorationWakeRead {
  const found = (typeof row.wakes === "string" ? JSON.parse(row.wakes) : (row.wakes ?? [])) as FoundWake[];
  const latest = newestWake(found);
  const routed = newestWake(found.filter((e) => ROUTED_WAKES.includes(e.type)));
  return {
    latest: latest ? { type: latest.type, payload: wakePayload(latest.payload), at: new Date(latest.at).toISOString(), seq: Number(latest.seq) } : null,
    routed: routed ? { type: routed.type, payload: wakePayload(routed.payload), at: new Date(routed.at).toISOString() } : null,
    restSeq: Number(row.rest_seq ?? 0),
  };
}

/** The wake of highest seq; null where there are none. */
function newestWake(of: readonly FoundWake[]): FoundWake | null {
  return of.reduce<FoundWake | null>((n, e) => (n === null || Number(e.seq) > Number(n.seq) ? e : n), null);
}

/** A wake's payload as a record, empty where it has none. */
function wakePayload(payload: string | Record<string, unknown> | null): Record<string, unknown> {
  return (typeof payload === "string" ? (JSON.parse(payload) as Record<string, unknown>) : payload) ?? {};
}

/** The `epic_placed` and `todo_readied` events these product manager sessions wrote after `after`, by `seq`. */
async function pmPlacings(db: PgDb, pmIds: string[], after: string): Promise<{ type: string; payload: string; created_at: string }[]> {
  const marks = pmIds.map(() => "?").join(", ");
  return (await db
    .prepare(
      `SELECT type, payload, created_at FROM session_events
        WHERE type IN ('epic_placed', 'todo_readied') AND created_at > ?
          AND (session_id || '') IN (${marks})
        ORDER BY seq`,
    )
    .all(after, ...pmIds)) as { type: string; payload: string; created_at: string }[];
}

/** An `epic_placed` event's payload. */
interface Placing {
  epicId?: string;
  /** A lone todo an exploration filed, placed as an item of its own (AFK-10210). */
  todoId?: string;
  at?: string;
  back?: boolean;
  why?: string;
  pushed?: { key: string; name: string }[];
}

/** What one placing event adds to `productManagerActivity`'s `placed` and `movedBack`. */
function readPlacing(row: { type: string; payload: string; created_at: string }, out: ProductManagerActivity): void {
  if (row.type === "todo_readied") {
    const p = JSON.parse(row.payload) as { todoIds?: string[] };
    for (const todoId of p.todoIds ?? []) out.placed.push({ epicId: null, todoId, where: null, at: row.created_at });
    return;
  }
  const p = JSON.parse(row.payload) as Placing;
  if (!p.epicId && !p.todoId) return;
  const ids = placingIds(p);
  out.movedBack.push(...pushedBack(p, row.created_at));
  if (p.back) out.movedBack.push({ ...ids, journey: false, name: null, why: p.why ?? "", out: p.at === "out", at: row.created_at });
  else out.placed.push({ ...ids, where: placedWhere(p.at), at: row.created_at });
}

/** The row a placing moved: its epic, or the lone todo where it names no epic. */
function placingIds(p: Placing): { epicId: string | null; todoId: string | null } {
  return { epicId: p.epicId ?? null, todoId: p.epicId ? null : (p.todoId ?? null) };
}

/** The rows a person moved last that this placing landed ahead of (AFK-1190). */
function pushedBack(p: Placing, at: string): ProductManagerActivity["movedBack"] {
  return (p.pushed ?? []).map((r) => {
    const [kind, id] = r.key.split(":");
    // A milestone row is its todo's, so its line is read as that todo's, by its own product (AFK-3786).
    return {
      epicId: kind === "epic" ? id : null,
      todoId: ["todo", "milestone"].includes(kind) ? id : null,
      journey: kind === "journey",
      name: r.name,
      why: p.why ?? "",
      out: false,
      at,
    };
  });
}

/** Where a placing put its row, where it names one. */
function placedWhere(at: string | undefined): ProductManagerActivity["placed"][number]["where"] {
  return at === "front" || at === "before" || at === "end" ? at : null;
}

/** The todos these product manager sessions filed after `after`, oldest first. */
async function pmFiled(db: PgDb, pmIds: string[], after: string): Promise<ProductManagerActivity["filed"]> {
  const marks = pmIds.map(() => "?").join(", ");
  return (
    (await db
      .prepare(
        `SELECT id, created_at FROM todos
          WHERE creator_session_id IN (${marks}) AND created_at > ?
          ORDER BY created_at`,
      )
      .all(...pmIds, after)) as { id: string; created_at: string }[]
  ).map((r) => ({ todoId: r.id, at: r.created_at }));
}

/** The loose ends a Do on this product put to one of these product manager sessions, and what each answered. */
async function pmLooseEnds(db: PgDb, productId: string, pm: Set<string>, after: string): Promise<ProductManagerActivity["looseEnds"]> {
  const answered = (await db
    .prepare(
      `SELECT s.attach_id, e.payload, e.created_at
         FROM session_events e
         JOIN sessions s ON s.id = (e.session_id || '')
        WHERE e.type = 'origin_answered' AND e.created_at > ?
          AND s.altitude = 'todo'
          AND s.attach_id IN (SELECT id FROM todos WHERE product_id = ?)
        ORDER BY e.seq`,
    )
    .all(after, productId)) as { attach_id: string; payload: string; created_at: string }[];
  return answered.flatMap((row) => looseEndOf(row, pm));
}

/** An `origin_answered` event's loose end, where a product manager session answered it. */
function looseEndOf(row: { attach_id: string; payload: string; created_at: string }, pm: Set<string>): ProductManagerActivity["looseEnds"] {
  const p = JSON.parse(row.payload) as {
    originSessionId?: string;
    question?: { question?: string; loose_end?: boolean };
    answer?: string;
    why?: string;
    mine?: boolean;
  };
  if (!pm.has(p.originSessionId ?? "") || !p.question?.loose_end) return [];
  return [
    {
      todoId: row.attach_id,
      question: p.question.question ?? "",
      answer: p.answer ?? null,
      why: p.why ?? null,
      taken: p.mine === true,
      at: row.created_at,
    },
  ];
}
