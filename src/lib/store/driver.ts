import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { log } from "../log";
import { enter, markNote, partBehind, requestNote, type RequestNote } from "../request-note";
import { inAside } from "./aside";
import { ASIDE, dispatcher, type Dispatch, type Source } from "./dispatch";
import { schemaCopyGaps, schemaCopyScript } from "./schema-copy";
import type { Driver } from "./driver-types";
export type { Result } from "./driver-types";
export type { Driver } from "./driver-types";

/**
 * The two ways the Postgres store reaches a database (AFK-654, P10 of
 * AFK-634's plan): postgres.js over the network, and PGlite in memory for the
 * suite. Everything above this file speaks only `Driver`, so the store's SQL
 * is the same on both.
 *
 * Neither is synchronous. `pg-native`'s synchronous queries were ruled out
 * by the plan: a network round trip would block afk's one thread, which is
 * already the bottleneck (*Diagnosing a slow afk*).
 *
 * **What comes back is what SQLite gave.** The store's surface predates
 * Postgres, so every value a caller reads keeps the shape it had:
 * - a `timestamptz` comes back as the ISO string SQLite's
 *   `strftime('%Y-%m-%dT%H:%M:%fZ','now')` wrote, to the millisecond;
 * - a `date` as `YYYY-MM-DD`;
 * - `json` and `jsonb` as their text, never parsed;
 * - `bigint` and `numeric` (`count(*)`, `SUM`) as numbers;
 * - `bytea` as a Buffer.
 *
 * Columns are `timestamptz(3)`, so a value read back compares equal to the
 * one stored: a cursor taken from a row finds that row again, which a
 * microsecond column read back to milliseconds would not.
 */

/**
 * Marks this process as having loaded the store (AFK-2344), which is how
 * `test-setup.ts` knows a test file reaches it: only then does it warm PGlite
 * and drop each test's stores. Set at evaluation, so a file that imports the
 * store only inside a test is marked from that test on. `open.ts` sets it
 * too, since a binding loads this module only at its connection's first
 * open (AFK-12241).
 */
(globalThis as { __afkStoreLoaded?: boolean }).__afkStoreLoaded = true;

const OID = {
  int8: 20,
  numeric: 1700,
  date: 1082,
  timestamp: 1114,
  timestamptz: 1184,
  json: 114,
  jsonb: 3802,
  bytea: 17,
} as const;

/** `2026-10-10 07:13:36.05+00` → `2026-10-10T07:13:36.050Z`. Sessions run in UTC. */
export function isoFromPg(text: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:([+-]\d{2})(?::?(\d{2}))?)?$/.exec(text);
  if (!m) return new Date(text).toISOString();
  const [, day, time, frac = "", offH, offM] = m;
  if (offH && (offH !== "+00" || (offM && offM !== "00"))) {
    return new Date(`${day}T${time}.${(frac + "000").slice(0, 3)}${offH}:${offM ?? "00"}`).toISOString();
  }
  return `${day}T${time}.${(frac + "000").slice(0, 3)}Z`;
}

function bufferFromHex(text: string): Buffer {
  return Buffer.from(text.slice(2), "hex");
}

/** One parser per type OID, shared by both drivers. */
const PARSERS: Record<number, (text: string) => unknown> = {
  [OID.int8]: Number,
  [OID.numeric]: Number,
  [OID.date]: (t) => t,
  [OID.timestamp]: isoFromPg,
  [OID.timestamptz]: isoFromPg,
  [OID.json]: (t) => t,
  [OID.jsonb]: (t) => t,
  [OID.bytea]: bufferFromHex,
};

/**
 * Refuses a parameter neither driver sends as the store reads it (AFK-8498).
 * postgres.js runs with `fetch_types: false`, so it holds no serialiser for an
 * array type and sends a JS array as `a,b,c`, which Postgres refuses as an
 * array literal, and a plain object as `[object Object]`; PGlite sends both
 * as Postgres would read them, so the suite passed what afk-pg failed
 * (AFK-1015, AFK-1061, AFK-1850). Both drivers refuse them here instead, and
 * the error names the parameter's position, never its value. A Buffer and a
 * Date pass, as `bytea` and `timestamptz`.
 */
export function refuseUnsent(params: readonly unknown[] | undefined): void {
  // A raw query with no list sends none, as postgres.js takes it.
  params?.forEach((p, i) => {
    if (p === null || typeof p !== "object" || p instanceof Date || p instanceof Uint8Array) return;
    const what = Array.isArray(p) ? "a JS array" : "an object";
    throw new TypeError(
      `parameter $${i + 1} is ${what}, which afk-pg's driver can't send: bind JSON.stringify(...) and read it ` +
        "with ANY(ARRAY(SELECT json_array_elements_text(?::json))) or json_to_recordset(?::json)",
    );
  });
}

/**
 * Refuses a row PGlite parsed a SQL array into (AFK-8980): postgres.js knows
 * no array type either way, so it hands the same column back as its literal,
 * `{a,b}`, and a reader that took a list passed the suite and read wrong on
 * afk-pg (AFK-1850, AFK-8933). The error names the column, never its value.
 */
export function refuseArrays(rows: readonly Record<string, unknown>[]): void {
  for (const row of rows) {
    for (const [column, value] of Object.entries(row)) {
      if (!Array.isArray(value)) continue;
      throw new TypeError(
        `column "${column}" is a SQL array, which afk-pg's driver hands back as its literal: ` +
          "gather it with json_agg(...), or read it as to_json(...)::text, and parse the JSON",
      );
    }
  }
}

/** A connection's settings. UTC so a timestamp's text is always `+00`. */
const SESSION = { TimeZone: "UTC", DateStyle: "ISO, YMD" };

// ---------------------------------------------------------------------------
// postgres.js

type TransactionSql = import("postgres").TransactionSql;

/**
 * A parameter as postgres.js puts it on the wire, for the types `PARSERS`
 * takes over: a type entry replaces postgres.js's own serialiser as well as
 * its parser, and the wire wants text.
 */
function toWire(x: unknown): string {
  if (Buffer.isBuffer(x)) return `\\x${x.toString("hex")}`;
  if (x instanceof Date) return x.toISOString();
  return String(x);
}

/**
 * The schemas this process made for `search_path=<prefix>*` (AFK-9231), on
 * `globalThis` so every copy of this module names from one count and the
 * drop reaches what each made: `vi.resetModules` gives a test a new copy.
 * `run` is random once a process, so a later run whose worker reuses a pid
 * names afresh, and `test-setup.ts` drops `made` once a file's tests end.
 */
export interface FreshSchemas {
  run: string;
  count: number;
  made: string[];
  /**
   * Schemas being made: a store a test opened without awaiting it can still
   * be making one as its file ends, and the drop waits for it.
   */
  making: Set<Promise<unknown>>;
  /** The database as a role that may drop them: the URL at `public`. */
  admin: string;
}

function freshSchemas(admin: string): FreshSchemas {
  const g = globalThis as { __afkFreshSchemas?: FreshSchemas };
  return (g.__afkFreshSchemas ??= { run: randomBytes(4).toString("hex"), count: 0, made: [], making: new Set(), admin });
}

function adminSql(postgres: typeof import("postgres"), url: string, connection: Record<string, string | number> = {}) {
  return postgres(url, {
    max: 1,
    onnotice: () => {},
    connection,
    ...(process.env.AFK_PG_PASSWORD_FILE ? { pass: pgPasswordFromFile(process.env.AFK_PG_PASSWORD_FILE) } : {}),
  });
}

/** Make the schema `url` asks for, and the URL that names it. */
function freshSchema(url: string, wanted: string): Promise<string> {
  const adminUrl = url.replace(/search_path=[^&]*/, "search_path=public");
  const record = freshSchemas(adminUrl);
  const schema = `${wanted.slice(0, -1)}${process.pid}_${record.run}_${++record.count}`;
  const making = (async () => {
    const { default: postgres } = await import("postgres");
    const admin = adminSql(postgres, adminUrl);
    try {
      await admin.unsafe(`CREATE SCHEMA ${schema}`);
      record.made.push(schema);
    } finally {
      await admin.end();
    }
    return url.replace(/search_path=[^&]*/, `search_path=${schema}`);
  })();
  record.making.add(making);
  void making.finally(() => record.making.delete(making)).catch(() => {});
  return making;
}

/**
 * How long a drop waits on a lock: a test that left a transaction open on
 * a table blocks its schema's drop, which is then left for a person.
 */
const DROP_LOCK_TIMEOUT_MS = 2_000;

/**
 * Drop every schema the record lists, one statement each on one connection,
 * and forget it (AFK-9231). Never one joined script: a simple query of
 * several statements is one transaction, holding a lock on every relation
 * of every schema in it, past Postgres's lock table. A schema whose lock
 * times out is left, named in one line. Drops only what this process made,
 * so a run beside it on the same database keeps its own.
 */
export async function dropFreshSchemas(): Promise<{ dropped: string[]; left: string[] }> {
  const record = (globalThis as { __afkFreshSchemas?: FreshSchemas }).__afkFreshSchemas;
  if (!record) return { dropped: [], left: [] };
  await Promise.allSettled([...record.making]);
  if (record.made.length === 0) return { dropped: [], left: [] };
  const mine = record.made.splice(0);
  const { default: postgres } = await import("postgres");
  const admin = adminSql(postgres, record.admin, { lock_timeout: DROP_LOCK_TIMEOUT_MS });
  const dropped: string[] = [];
  const left: string[] = [];
  try {
    for (const schema of mine) {
      try {
        await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        dropped.push(schema);
      } catch {
        left.push(schema);
      }
    }
  } finally {
    await admin.end();
  }
  if (left.length > 0) log.warn("suite", `left ${left.join(", ")}, whose drop waited past ${DROP_LOCK_TIMEOUT_MS} ms on a lock`);
  return { dropped, left };
}

/** The password `AFK_PG_PASSWORD_FILE` names, read once per driver. */
export function pgPasswordFromFile(file: string): string {
  return readFileSync(/*turbopackIgnore: true*/ file, "utf8").trim();
}

/**
 * How long a statement may run, and a transaction sit idle, before Postgres
 * ends it (AFK-718). A server's work is round trips of milliseconds, so
 * anything past this is stuck, and holding one of the pool's connections
 * and the transactions' lock while it is. Scripts that copy or backfill the
 * board pass `{ timeouts: false }`; migrations lift it for themselves.
 */
export const STATEMENT_TIMEOUT_MS = 30_000;

/**
 * How long a statement down the connection of its own (`aside.ts`, AFK-6139)
 * may run: a hub leader's hold past its last renewal's send, `TTL_MS -
 * RENEW_MS` in `leader.ts`, since a renewal answered later decides nothing.
 * A renewal goes every 5 s whether or not the last has answered, so one
 * stuck past this would hold the next behind it on the one connection.
 */
export const ASIDE_TIMEOUT_MS = 10_000;

/**
 * TLS to Postgres (AFK-1063), where the environment names the CA its server
 * certificate is signed by: `AFK_PG_CA_FILE`, which a hub sets to its
 * internal CA. Then the connection is verify-full, the certificate checked
 * against that CA and the URL's host, and Postgres refuses a plain one
 * anyway (`hostnossl … reject`). Unset, as on the M5's board and in the
 * suite, the connection is plain, exactly as before.
 */
export function pgTls(env: Record<string, string | undefined> = process.env): { ca: string; rejectUnauthorized: true } | undefined {
  const file = env.AFK_PG_CA_FILE?.trim();
  return file ? { ca: readFileSync(/*turbopackIgnore: true*/ file, "utf8"), rejectUnauthorized: true } : undefined;
}

export interface PostgresOptions {
  /** False for a script that runs long statements on purpose. */
  timeouts?: boolean;
  /** Every transaction read-only: a script that reads the board and must never write it. */
  readOnly?: boolean;
  /** How many connections, where not `AFK_PG_POOL`'s (`defaultPool`): a test of how statements are handed out. */
  pool?: number;
  /**
   * Settings every connection opens with, past the store's own: the
   * compaction of `session_events`' indexes names itself and bounds its
   * builds this way (`event-compaction.ts`, AFK-8755), since a session-level
   * `SET` is lost where postgres.js reconnects.
   */
  parameters?: Record<string, string | number>;
}

/**
 * A store's pool where neither its caller nor `AFK_PG_POOL` names one: ten,
 * postgres.js's own default `max`, kept since AFK-654, and from
 * {@link RESERVE_FROM} up one of them is kept for people's statements; or
 * three on database `afk_tier` (AFK-3290). A hub's chart sets `AFK_PG_POOL`
 * from `server.storePool` where an installation names one, and
 * `connection-budget.ts` holds every server pod's pool, with afk-pg's other
 * holders, under `max_connections` (AFK-8993). Every tier shares afk-pg's
 * primary with the real board, and a busy backend keeps about 30Mi of its
 * own, so role `afk_tier` was bounded at 24 connections on the M5's afk-pg.
 * A tier holds up to its pool and two more, so at three the
 * integration tier and three scratch tiers fit.
 */
export function defaultPool(url: string): number {
  return new URL(url).pathname === "/afk_tier" ? 3 : 10;
}

/**
 * A pool this large or larger keeps one connection for people's statements
 * (`dispatch.ts`, AFK-6139): the board's ten, not a tier's three.
 */
export const RESERVE_FROM = 5;

/** A statement's source, from the request it serves (`route-timings.ts` marks it): the server's own outside any. */
export function sourceOf(group: object | undefined): Source {
  return (group as RequestNote | undefined)?.source ?? "server";
}

/**
 * The session whose call a statement serves (AFK-5991), read as it is sent:
 * none inside a read other requests may join (`sharedRead`), where the note
 * marked is the read's own, so a look that joins it never waits behind the
 * session's other calls.
 */
export function sessionOf(group: object | undefined): string | undefined {
  const note = group as RequestNote | undefined;
  return note?.session && markNote() === note ? note.session : undefined;
}

/**
 * The dispatcher a board's pool of `pool` connections hands its statements
 * out by: each statement's source and session read from its request's note,
 * a connection kept for people from {@link RESERVE_FROM}, and a statement
 * that queues marked `wait` on the note `in-flight.ts` marks (`markNote`,
 * the shared read's own inside one) until it has a connection (AFK-4277).
 */
export function boardDispatcher(pool: number): Dispatch {
  return dispatcher(pool, {
    sourceOf,
    sessionOf,
    reserve: pool >= RESERVE_FROM ? 1 : 0,
    // Each also counted on the part of a read that sent it (AFK-11001).
    queued: () => (partBehind(), enter("wait")),
    pipelined: partBehind,
  });
}

/**
 * The parameters every connection of a Postgres store opens with. JIT is off
 * (AFK-5176): the store's statements are round trips of milliseconds, and a
 * recursive walk the planner costs in the millions, such as the wait chains'
 * (`openEdgesFrom` in `loops.ts`), had LLVM compile its plan for 2.9 s on every
 * run, holding each fresh Inbox read and Activity behind it.
 */
export function connectionParameters(options: PostgresOptions = {}): Record<string, string | number | boolean> {
  return {
    TimeZone: SESSION.TimeZone,
    DateStyle: SESSION.DateStyle,
    application_name: "afk",
    jit: "off",
    ...(options.readOnly ? { default_transaction_read_only: true } : {}),
    ...(options.timeouts !== false
      ? {
          statement_timeout: STATEMENT_TIMEOUT_MS,
          idle_in_transaction_session_timeout: STATEMENT_TIMEOUT_MS,
        }
      : {}),
    ...options.parameters,
  };
}

/**
 * Whether Postgres refused a prepared statement because a schema change gave
 * its result another type (0A000, `cached plan must not change result type`),
 * as a step adding a column does to a `SELECT *` the release before prepared
 * (AFK-9481). 0A000 is any feature Postgres doesn't support, so the routine
 * that raised it says which, as postgres.js's own retry reads it.
 */
export function stalePlan(error: unknown): boolean {
  const e = error as { code?: unknown; routine?: unknown } | null;
  return e?.code === "0A000" && e.routine === "RevalidateCachedQuery";
}

/** The SQL postgres.js names on a statement's error, whitespace folded: "" where it names none. */
function sqlOf(error: unknown): string {
  const query = (error as { query?: unknown } | null)?.query;
  return typeof query === "string" ? query.replace(/\s+/g, " ").trim() : "";
}

/** How much of a statement's SQL {@link staleLine} names. */
const STALE_SQL_CHARS = 500;

/**
 * The line the store logs as it runs a transaction again on a stale plan,
 * naming the statement that met it by its SQL, never its parameters, so a
 * live read can count an install's retries (AFK-9481).
 */
export function staleLine(error: unknown): string {
  const sql = sqlOf(error);
  const head = sql.length > STALE_SQL_CHARS ? `${sql.slice(0, STALE_SQL_CHARS)}…` : sql;
  return `a transaction ran again after a prepared statement's result type changed under it (0A000): ${head || "a statement"}`;
}

/**
 * Runs an outer transaction, and again on the same connection while it fails
 * on a stale plan (AFK-9481). Each connection keeps its own prepared
 * statements, so after a step adds a column every connection that prepared a
 * `SELECT *` over that table fails it once. postgres.js prepares it again by
 * itself outside a transaction; inside one its retry meets the aborted
 * transaction. Run again on another connection, the transaction would meet
 * that connection's stale copy, so it stays on the one it holds, whose failed
 * statement postgres.js has already dropped. Bounded: each run's failing
 * statement is one this connection hasn't failed on yet, so the runs are at
 * most one more than the distinct statements the transaction prepares, and a
 * statement that fails twice, as one a second schema change met, fails it.
 */
export async function unstale<T>(run: () => Promise<T>): Promise<T> {
  const failed = new Set<string>();
  for (;;) {
    try {
      return await run();
    } catch (e) {
      if (!stalePlan(e) || failed.has(sqlOf(e))) throw e;
      failed.add(sqlOf(e));
      log.warn("store", staleLine(e));
    }
  }
}

export async function postgresDriver(url: string, options: PostgresOptions = {}): Promise<Driver> {
  // `search_path=<prefix>*` asks for a schema of its own, made here as
  // `<prefix><pid>_<run>_<n>`: the suite on a real Postgres
  // (`AFK_TEST_STORE=postgres`), which opens hundreds of stores, each
  // wanting the empty board PGlite gives it, and drops them after each file
  // (`dropFreshSchemas`). Its connections close when idle, so those stores
  // do not hold the server's connection slots between tests.
  const wanted = new URL(url).searchParams.get("search_path") ?? "";
  const fresh = wanted.endsWith("*");
  if (fresh) url = await freshSchema(url, wanted);
  const { default: postgres } = await import("postgres");
  const types = {
    ...Object.fromEntries(
      Object.entries(PARSERS).map(([oid, parse]) => [
        `oid${oid}`,
        { to: Number(oid), from: [Number(oid)], serialize: toWire, parse },
      ]),
    ),
    // The store binds flags as SQLite took them, 0 and 1, and postgres.js's
    // own boolean serialiser sends anything but `true` as false: a
    // `CASE WHEN ? THEN` given 1 never took its branch. PGlite reads 1 as
    // true already.
    bool: {
      to: 16,
      from: [16],
      serialize: (x: unknown) => (x === true || x === 1 || x === "1" || x === "t" || x === "true" ? "t" : "f"),
      parse: (x: string) => x === "t",
    },
  };
  const tls = pgTls();
  const pool = fresh ? 2 : (options.pool ?? Number(process.env.AFK_PG_POOL ?? defaultPool(url)));
  const settings = {
    // A board's URL names no password: the password is a 0600 file beside
    // afk's other secrets, written by the cutover (AFK-653), and moves to
    // OpenBao with AFK-643.
    ...(process.env.AFK_PG_PASSWORD_FILE ? { pass: pgPasswordFromFile(process.env.AFK_PG_PASSWORD_FILE) } : {}),
    ...(tls ? { ssl: tls } : {}),
    idle_timeout: fresh ? 1 : undefined,
    types,
    connection: connectionParameters(options),
    onnotice: () => {},
    // A Buffer is bytea; postgres.js otherwise picks a param's type from the
    // server's inference, which is what lets an ISO string meet a
    // timestamptz column.
    fetch_types: false,
  };
  // A fresh schema's pool keeps postgres.js's own scheduling. A board's is
  // one connection an instance, `pool` of them, and the store hands each
  // statement out itself (`dispatch.ts`, AFK-3081), so none waits behind
  // another request's statement or a clock's.
  const sqls = fresh ? [postgres(url, { ...settings, max: pool })] : Array.from({ length: pool }, () => postgres(url, { ...settings, max: 1 }));
  const sql = sqls[0];
  // LISTEN goes through an instance of its own, which opens no connection
  // but the listener's, so its reconnects wait a second each (AFK-3290).
  // postgres.js grows its backoff only on a socket error, and a refusal at
  // sign-in (a role at its connection limit, a primary still starting)
  // closes cleanly, so with its own backoff the listener re-listened about
  // 74 times a second, each a fork and sign-in on the primary.
  const listener = postgres(url, { ...settings, max: 1, backoff: () => 1 });
  const lanes = fresh ? null : boardDispatcher(pool);
  type Sql = typeof sql;
  type Tx = TransactionSql;
  // The connection of its own (`aside.ts`, AFK-6139), opened at its first
  // statement: on a hub, the lease's first ask at boot.
  let asideSql: Sql | null = null;
  const alone = (): Sql =>
    (asideSql ??= postgres(url, {
      ...settings,
      max: 1,
      connection: { ...settings.connection, ...(options.timeouts !== false ? { statement_timeout: ASIDE_TIMEOUT_MS } : {}) },
    }));
  /**
   * A statement outside a transaction, on the connection the dispatcher
   * picks. Its group is the request it serves, so the shared reads inside
   * one request (each marked on a note of its own) pipeline behind each
   * other; a shared read outside any request is its own.
   */
  const sent = <T>(send: (s: Sql) => Promise<T>): Promise<T> =>
    lanes
      ? lanes.run(requestNote() ?? markNote(), (i) => send(i === ASIDE ? alone() : sqls[i]))
      : send(inAside() ? alone() : sql);

  // One channel per schema: two boards in one database (the tier's
  // rehearsals beside it, the suite's schemas) must not nudge each other.
  const schema = new URL(url).searchParams.get("search_path");
  const channel = schema && schema !== "public" ? `afk_write_${schema}` : "afk_write";

  function over(s: Sql | Tx | null, inTx: boolean): Driver {
    const on = <T>(send: (s: Sql | Tx) => Promise<T>): Promise<T> => (s ? send(s) : sent(send));
    return {
      channel,
      pool,
      async query(text, params) {
        refuseUnsent(params);
        const r = await on((c) => c.unsafe(text, params as never[], { prepare: true }));
        return { rows: r as unknown as Record<string, unknown>[], count: r.count ?? 0 };
      },
      async exec(script) {
        await on((c) => c.unsafe(script).simple());
      },
      async explain(text) {
        const rows = await on((c) => c.unsafe(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${text}`).simple());
        return (rows as unknown as Record<string, unknown>[])[0]["QUERY PLAN"];
      },
      async begin(fn) {
        if (inTx) return (await (s as Tx).savepoint((sp) => fn(over(sp, true)))) as never;
        const open = (c: Sql) => unstale(() => c.begin((tx) => fn(over(tx, true))));
        return (await (lanes ? lanes.hold((i) => open(sqls[i]), requestNote() ?? markNote()) : open(sql))) as never;
      },
      async listen(channel, onNotify, onListen) {
        const { unlisten } = await listener.listen(channel, (payload) => onNotify(payload), () => onListen?.());
        return unlisten;
      },
      async close() {
        await Promise.all([...sqls, listener, ...(asideSql ? [asideSql] : [])].map((c) => c.end({ timeout: 5 })));
      },
      ...(lanes ? { answeredAt: () => lanes.answeredAt(), bySource: () => lanes.bySource!(), marksWait: true } : {}),
    };
  }
  return over(null, false);
}

// ---------------------------------------------------------------------------
// PGlite

type PGliteQuery = <T>(text: string, params?: unknown[]) => Promise<{ rows: T[]; affectedRows?: number }>;
interface PGliteTx {
  query: PGliteQuery;
  exec(text: string): Promise<{ rows: Record<string, unknown>[] }[]>;
}
interface PGliteLike extends PGliteTx {
  transaction<T>(fn: (tx: PGliteTx) => Promise<T>): Promise<T>;
  listen(channel: string, cb: (payload: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

/**
 * One PGlite per process, and a schema per store on it.
 *
 * An instance costs about 220MB that is not given back until it closes, and
 * the suite opens hundreds of stores without closing one, so an instance
 * each does not fit. A schema each costs 45ms of DDL and next to no memory.
 * The instance has one connection, so every statement first points
 * `search_path` at its store's schema, under a lock that a transaction
 * holds from BEGIN to COMMIT so no other store's statement lands inside it.
 *
 * A store kept in a directory (`pglite:<dir>`, a scratch server's board) has
 * an instance of its own on that directory and one schema, `afk`, that it
 * finds again when the next process opens the directory. PGlite holds a
 * directory in one process at a time, so nothing else may open it while a
 * server has it; its instance closes, and lets the directory go, when the
 * last driver on it closes.
 */
interface Instance {
  pg: PGliteLike;
  /** The schema `search_path` points at now. */
  current: string | null;
  queue: Promise<unknown>;
}

let shared: Promise<Instance> | undefined;
const kept = new Map<string, { instance: Promise<Instance>; drivers: number }>();
let stores = 0;

/**
 * The suite's pool of migrated schemas (AFK-2345). Migrating a store is
 * about 1.6 s under load and the suite opens hundreds, so global setup
 * (`src/test-global-pglite.ts`) migrates `POOL` schemas once, `pool_1` to
 * `pool_<POOL>`, and hands every worker two data directories:
 * `AFK_PGLITE_POOL_ONE`, holding `pool_1` alone, which a worker's first
 * instance loads, and `AFK_PGLITE_POOL_ALL`, holding all of them, which an
 * instance started again between tests loads. Each pooled schema adds about
 * 70 ms to loading a directory, so most files, which open one store, load
 * the smaller.
 *
 * A store whose caller will run every migration (`pooled`) claims the next
 * pooled schema, and its migrations find nothing to do. Once the pool is
 * spent, as it is for every store after the first in a file that keeps one
 * (the platform's), a pooled store is a fresh schema given a copy of a migrated
 * one (`AFK_PGLITE_POOL_COPY`, AFK-3380): about 0.8 s in a cell's pod
 * where its migrations took 1.3 s, and no restart. A restart is cheaper
 * still for each store it brings, about 0.25 s over the three of the pool a
 * file uses before the next, so where nothing is kept the instance starts
 * again as before. Every other store on the shared instance is a fresh,
 * empty schema, as before: a test that migrates part of the way needs one.
 * Off wherever global setup made no pool, so a scratch server or `next
 * build` never sees it.
 */
export const POOL = 4;
const pooling = () => Boolean(process.env.AFK_PGLITE_POOL_ONE && process.env.AFK_PGLITE_POOL_ALL);
/**
 * The script that copies a migrated schema (`schema-copy.ts`, AFK-3380),
 * which global setup reads from `pool_1` and hands every worker as
 * `AFK_PGLITE_POOL_COPY`, read once a process. Empty where it made none.
 */
let copyScript: string | undefined;
const poolCopy = () => (copyScript ??= process.env.AFK_PGLITE_POOL_COPY ? readFileSync(/*turbopackIgnore: true*/ process.env.AFK_PGLITE_POOL_COPY, "utf8") : "");
/** How many pooled schemas the instance now running was loaded with: 1 at first, `POOL` once started again. */
let poolLoaded = 1;
/** How many of them it has handed out. */
let poolClaimed = 0;

/** The stores opened on the shared instance, in order: a test's are dropped after it, unless kept. */
const opened: { schema: string; keep: boolean }[] = [];

export interface PgliteOptions {
  /**
   * Its caller runs every migration on it at once, as `openConnection`
   * does, so a schema the suite migrated already will do (AFK-2345).
   */
  pooled?: boolean;
  /**
   * The suite keeps it for the file's later tests wherever it was opened:
   * the platform's store, which a file may first import inside a test. Neither
   * the drop after a test nor a restart touches it.
   */
  keep?: boolean;
}

function exclusively<T>(instance: Instance, fn: () => Promise<T>): Promise<T> {
  const run = instance.queue.then(fn, fn);
  instance.queue = run.catch(() => {});
  return run;
}

/** Start the process's shared instance without opening a store (`test-setup.ts`'s warm start). */
export async function startSharedPglite(): Promise<void> {
  await (shared ??= startPglite());
}

/** How many stores the shared instance holds now, for `dropPgliteStoresAfter`. */
export function pgliteStores(): number {
  return opened.length;
}

/** Checkpoint once this many stores have been dropped: each costs a few ms. */
const CHECKPOINT_EVERY = 8;
let unCheckpointed = 0;

/**
 * Drop every store opened after the `after`th but those kept, checkpointing
 * every `CHECKPOINT_EVERY` stores dropped (AFK-787).
 * `src/test-setup.ts` calls it after each test, so a worker holds the
 * stores of one test rather than of its whole file.
 *
 * PGlite's memory is never given back, so what it holds is what it has
 * grown to. A store's schema costs about 4 MB of relation files and its
 * migrations about 2.5 MB of WAL, and neither is freed on its own: the
 * instance has no checkpointer, so WAL segments are never recycled and a
 * dropped table's files are unlinked only at the next checkpoint. A file
 * of a hundred tests, each opening a store, grew a worker by about 700 MB.
 *
 * With the pool on, and no store left on the instance once the test's are
 * gone, the instance closes instead once fewer than two pooled schemas are
 * left, and the next store starts it again on the whole pool (AFK-2345).
 * Nothing is dropped then: the restart discards it all. A pooled schema is
 * never dropped, since none is handed out twice before a restart.
 */
export async function dropPgliteStoresAfter(after: number): Promise<void> {
  if (!shared || opened.length <= after) return;
  const instance = await shared;
  const mine = opened.splice(after);
  opened.push(...mine.filter((s) => s.keep));
  if (opened.length === 0 && pooling() && poolLoaded - poolClaimed < Math.min(2, poolLoaded)) {
    shared = undefined;
    poolLoaded = POOL;
    poolClaimed = 0;
    unCheckpointed = 0;
    await exclusively(instance, () => instance.pg.close());
    return;
  }
  const dropped = mine.filter((s) => !s.keep && !s.schema.startsWith("pool_")).map((s) => s.schema);
  if (dropped.length === 0) return;
  unCheckpointed += dropped.length;
  const checkpoint = unCheckpointed >= CHECKPOINT_EVERY;
  if (checkpoint) unCheckpointed = 0;
  await exclusively(instance, async () => {
    await instance.pg.exec(`${dropped.map((s) => `DROP SCHEMA IF EXISTS ${s} CASCADE;`).join(" ")}${checkpoint ? " CHECKPOINT;" : ""}`);
    if (instance.current && dropped.includes(instance.current)) instance.current = null;
  });
}

async function startPglite(dataDir?: string, loadDir?: string): Promise<Instance> {
  const { PGlite } = await import("@electric-sql/pglite");
  // The mention search's trigram indexes (AFK-784); CloudNativePG's images ship it in contrib.
  const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
  const parsers = Object.fromEntries(Object.entries(PARSERS).map(([oid, p]) => [Number(oid), p]));
  // The suite hands every worker a data directory made once by
  // `src/test-global-pglite.ts`, so no worker runs initdb (AFK-787): with
  // the pool on, the one holding as many pooled schemas as this instance
  // starts with (AFK-2345).
  const made = dataDir
    ? undefined
    : (loadDir ??
      (pooling()
        ? poolLoaded === 1
          ? process.env.AFK_PGLITE_POOL_ONE
          : process.env.AFK_PGLITE_POOL_ALL
        : process.env.AFK_PGLITE_DATADIR));
  const pg = (await PGlite.create({
    parsers,
    extensions: { pg_trgm },
    ...(dataDir ? { dataDir } : {}),
    ...(made ? { loadDataDir: new Blob([readFileSync(/*turbopackIgnore: true*/ made)]) } : {}),
  })) as unknown as PGliteLike;
  await pg.exec(`SET TimeZone = '${SESSION.TimeZone}'; SET DateStyle = '${SESSION.DateStyle}'`);
  return { pg, current: null, queue: Promise.resolve() };
}

/**
 * Global setup's pool (AFK-2345): an instance loaded from `from`, the
 * suite's initdb, with `POOL` schemas migrated by `migrate`, dumped once
 * after the first and once after the last, and the script that copies a
 * migrated schema (`copy`, AFK-3380), read from `pool_1` as its migrations
 * left it. `src/test-pglite-pool.ts` runs it in a child process, so vitest's
 * own never holds PGlite's peak.
 *
 * Each dump leaves out the WAL segments a checkpoint recycled for later
 * use: two of 16 MB each, unread by Postgres, which every load copied in,
 * about 70 ms of the 750 a load of the whole pool took in a cell's pod
 * (AFK-3380). The server makes a segment afresh where none was recycled.
 */
export async function pglitePool(from: string, migrate: (d: Driver) => Promise<void>): Promise<{ one: Blob; all: Blob; copy: string }> {
  const instance = await startPglite(undefined, from);
  const dump = async () => {
    await instance.pg.exec("CHECKPOINT");
    // Every segment from the checkpoint's redo point to the current one is
    // kept, since a load replays from the redo point; a segment's name sorts
    // as its place in the log, and those past the current are the recycled.
    const { rows } = await instance.pg.query<{ dir: string; redo: string; current: string }>(
      `SELECT current_setting('data_directory') AS dir, (pg_control_checkpoint()).redo_wal_file AS redo,
              pg_walfile_name(pg_current_wal_lsn()) AS current`,
    );
    const { dir, redo, current } = rows[0];
    const { FS } = (instance.pg as unknown as { Module: { FS: { readdir(p: string): string[]; unlink(p: string): void } } }).Module;
    const wal = `${dir}/pg_wal`;
    for (const name of FS.readdir(wal)) if (/^[0-9A-F]{24}$/.test(name) && (name < redo || name > current)) FS.unlink(`${wal}/${name}`);
    return (instance.pg as unknown as { dumpDataDir(c: "none"): Promise<Blob> }).dumpDataDir("none");
  };
  let one: Blob | undefined;
  let copy = "";
  for (let i = 1; i <= POOL; i++) {
    await instance.pg.exec(`CREATE SCHEMA pool_${i}`);
    const pooled = overSchema(instance, `pool_${i}`, async () => {});
    await migrate(pooled);
    if (i === 1) {
      // Where a migration makes what the copy can't yet, a store past the
      // pool is migrated, as before, and schema-copy.test.ts fails naming it.
      if ((await schemaCopyGaps(pooled, "pool_1")).length === 0) copy = await schemaCopyScript(pooled);
      one = await dump();
    }
  }
  const all = await dump();
  await instance.pg.close();
  return { one: one!, all, copy };
}

/**
 * A store on PGlite: a schema on the process's in-memory instance, fresh or,
 * with `pooled`, one the suite migrated already; or, given a directory, the
 * one store kept there (made on first open).
 */
export async function pgliteDriver(dataDir?: string, options: PgliteOptions = {}): Promise<Driver> {
  let instance: Instance;
  let schema: string;
  if (dataDir) {
    let entry = kept.get(dataDir);
    if (!entry) {
      mkdirSync(dataDir, { recursive: true });
      kept.set(dataDir, (entry = { instance: startPglite(dataDir), drivers: 0 }));
    }
    entry.drivers++;
    instance = await entry.instance;
    schema = "afk";
    await exclusively(instance, () => instance.pg.exec(`CREATE SCHEMA IF NOT EXISTS ${schema}`));
  } else {
    instance = await (shared ??= startPglite());
    if (options.pooled && pooling() && poolClaimed < poolLoaded) {
      schema = `pool_${++poolClaimed}`;
    } else {
      schema = `store_${process.pid}_${++stores}`;
      const copy = options.pooled && pooling() ? poolCopy() : "";
      await exclusively(instance, async () => {
        await instance.pg.exec(`CREATE SCHEMA ${schema}${copy ? `; SET search_path TO ${schema}; ${copy}` : ""}`);
        if (copy) instance.current = schema;
      });
    }
    opened.push({ schema, keep: options.keep === true });
  }
  let closed = false;
  return overSchema(instance, schema, async () => {
    const entry = dataDir && !closed ? kept.get(dataDir) : undefined;
    closed = true;
    if (!entry || --entry.drivers > 0) return;
    kept.delete(dataDir!);
    await exclusively(instance, () => instance.pg.close());
  });
}

function overSchema(instance: Instance, schema: string, onClose: () => Promise<void>): Driver {
  const pg = instance.pg;
  const channel = `afk_write_${schema}`;
  let savepoints = 0;

  async function pointed() {
    if (instance.current !== schema) {
      await pg.exec(`SET search_path TO ${schema}`);
      instance.current = schema;
    }
  }

  function params(values: unknown[]): unknown[] {
    refuseUnsent(values);
    return values.map((p) => (p === undefined ? null : p));
  }

  function inside(tx: PGliteTx): Driver {
    return {
      channel,
      pool: 1,
      async query(text, values) {
        const r = await tx.query<Record<string, unknown>>(text, params(values));
        refuseArrays(r.rows);
        return { rows: r.rows, count: r.affectedRows ?? 0 };
      },
      async exec(script) {
        await tx.exec(script);
      },
      async explain(text) {
        const [r] = await tx.exec(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${text}`);
        return r.rows[0]["QUERY PLAN"];
      },
      async begin(fn) {
        const name = `sp_${++savepoints}`;
        await tx.exec(`SAVEPOINT ${name}`);
        try {
          const out = await fn(inside(tx));
          await tx.exec(`RELEASE SAVEPOINT ${name}`);
          return out;
        } catch (error) {
          await tx.exec(`ROLLBACK TO SAVEPOINT ${name}`);
          throw error;
        }
      },
      listen: () => Promise.reject(new Error("listen outside a transaction")),
      close: async () => {},
    };
  }

  return {
    channel,
    // One connection, which every store on the instance shares.
    pool: 1,
    query: (text, values) =>
      exclusively(instance, async () => {
        await pointed();
        const r = await pg.query<Record<string, unknown>>(text, params(values));
        refuseArrays(r.rows);
        return { rows: r.rows, count: r.affectedRows ?? 0 };
      }),
    exec: (script) =>
      exclusively(instance, async () => {
        await pointed();
        await pg.exec(script);
      }),
    explain: (text) =>
      exclusively(instance, async () => {
        await pointed();
        const [r] = await pg.exec(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${text}`);
        return r.rows[0]["QUERY PLAN"];
      }),
    begin: (fn) =>
      exclusively(instance, () =>
        pg
          .transaction(async (tx) => {
            await tx.exec(`SET LOCAL search_path TO ${schema}`);
            return fn(inside(tx));
          })
          .finally(() => {
            instance.current = null;
          }),
      ),
    listen: (ch, onNotify) => pg.listen(ch, (payload) => onNotify(payload)),
    close: onClose,
  };
}
