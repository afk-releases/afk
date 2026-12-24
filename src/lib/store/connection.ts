import { AsyncLocalStorage } from "node:async_hooks";
import { enter, follow, inPress, notePress, requestNote, sharedRead, type RequestNote } from "../request-note";
import { randomUUID } from "node:crypto";
import type { Driver } from "./driver-types";
import { Generations, currentRecorder, noteStatement, noteTables } from "./reads";
import { countedInFlight } from "./in-flight";
import { answerTap, rowBytes } from "./answer-tap";
import { log } from "../log";

/**
 * The store's connection: better-sqlite3's shape, asynchronous.
 *
 * The table modules were the SQLite store's translated (AFK-654), and they
 * keep its idiom: `db.prepare(sql).get(...)`, `.all`, `.run`, `.pluck()`,
 * `?` and `@name` parameters, and `db.transaction(fn)`.
 *
 * **Transactions follow the call, not the handle.** `db.transaction(fn)`
 * runs `fn` on one connection, and every statement prepared anywhere —
 * another module's function called from inside `fn` included — runs on that
 * connection while `fn` is on the stack, through AsyncLocalStorage. Under
 * better-sqlite3 that was free, because the one connection was synchronous;
 * here each `await` is a round trip another request can run in, so a
 * read-decide-write that must not interleave has to sit inside one.
 *
 * **Writes nudge by NOTIFY** (ADR 0032). A statement Postgres reports as an
 * INSERT, UPDATE or DELETE sends `NOTIFY afk_write`; the server LISTENs and
 * calls `nudge()`. Inside a transaction it is sent once, after the commit
 * and only where a write changed rows (AFK-727), so a browser never
 * refetches a write that was rolled back and the lock is not held for it. It reaches every server listening
 * on the database, which is what replicas will need. `prepareQuietly` is the
 * one way past it, by name.
 *
 * **Transactions never interleave.** Each takes one transaction-scoped
 * advisory lock before its first statement, so two of them run one after the
 * other, as they did on SQLite's one synchronous connection. Under READ
 * COMMITTED alone, two transactions that read, decide and write could both
 * read the old row. A statement outside a transaction does not wait for it.
 *
 * **Every statement waits for the schema.** `openStore` is synchronous and
 * returns at once; migrations run behind `ready`, and the first statement
 * of any caller waits for them.
 */

/** The advisory lock every transaction takes. Migrations take another. */
const TRANSACTIONS = 0x61666b74; // "afkt"

interface Context {
  driver: Driver;
  /** A write in this transaction changed rows: NOTIFY once it commits. */
  notified: boolean;
  /** Tables this transaction wrote, bumped again once it commits. */
  wrote: Set<string>;
}

/** How long a cached read may stand, at most, whatever is written. */
export const CACHE_MS = 2_000;

/** Drops the reads past `CACHE_MS` from the front of a map kept oldest first, stopping at the first that stands. */
function dropExpired(cache: Map<string, { at: number }>, now: number): void {
  for (const [k, e] of cache) {
    if (now - e.at < CACHE_MS) break;
    cache.delete(k);
  }
}

/**
 * What a DELETE on a table reaches through its foreign keys: the tables
 * whose rows ON DELETE CASCADE deletes, or SET NULL or SET DEFAULT updates,
 * one step down. Read from `pg_constraint` once the migrations have run
 * (AFK-1091), so a migration that adds a foreign key needs no second edit.
 */
const REACHES = `
  SELECT c.confrelid::regclass::text AS parent, c.conrelid::regclass::text AS child
    FROM pg_constraint c JOIN pg_class k ON k.oid = c.conrelid
   WHERE c.contype = 'f' AND c.confdeltype IN ('c', 'n', 'd')
     AND c.connamespace = current_schema()::regnamespace AND NOT k.relispartition`;

/** One step of each table's delete reach, as the schema says. */
async function loadDeleteReaches(d: Driver): Promise<Map<string, string[]>> {
  const { rows } = await d.query(REACHES, []);
  const reaches = new Map<string, string[]>();
  for (const r of rows as { parent: string; child: string }[]) {
    const children = reaches.get(r.parent) ?? [];
    if (!children.includes(r.child)) children.push(r.child);
    reaches.set(r.parent, children);
  }
  return reaches;
}

/**
 * What a write to a table reaches through its triggers: the tables each
 * trigger's function inserts into or updates, as its source names them, such
 * as `exploration_standings` from `session_events` and `sessions` (AFK-8570)
 * and `todo_history` from `todos`, and what each function of the schema it
 * calls writes in turn, such as `todo_history_log` from `todo_needs`. Read
 * with the delete reach, so a read of the table a trigger keeps stands only
 * until a write that fires it.
 */
const FIRES = `
  SELECT DISTINCT k.relname AS parent, p.prosrc AS source
    FROM pg_trigger t JOIN pg_class k ON k.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE NOT t.tgisinternal AND t.tgparentid = 0 AND k.relnamespace = current_schema()::regnamespace`;

/** The schema's own functions, which a trigger's function may call. */
const FUNCTIONS = `
  SELECT p.proname AS name, p.prosrc AS source
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
   WHERE p.pronamespace = current_schema()::regnamespace AND l.lanname IN ('sql', 'plpgsql')`;

/** A function's source without its words and comments, which name no table, as `TG_OP = 'DELETE'` would seem to. */
function bareSource(source: string): string {
  return source.replace(/'(?:[^']|'')*'/g, "''").replace(/--.*$/gm, "");
}

/** Each table's trigger reach, one step, as the schema's trigger functions say. */
async function loadFires(d: Driver): Promise<Map<string, string[]>> {
  const [{ rows }, { rows: functions }] = await Promise.all([d.query(FIRES, []), d.query(FUNCTIONS, [])]);
  const sources = new Map<string, string>();
  for (const f of functions as { name: string; source: string }[]) {
    const bare = bareSource(f.source);
    sources.set(f.name, sources.has(f.name) ? `${sources.get(f.name)}\n${bare}` : bare);
  }
  // What a source writes, and what each schema function it calls writes,
  // to the bottom. A write that can't be read reaches everything it could.
  function reach(source: string): string[] {
    const called = new Set<string>();
    const out = new Set<string>();
    const todo = [source];
    while (todo.length > 0) {
      const text = todo.pop()!;
      const written = readTablesWritten(text, new Map());
      if (written === "all") return ["*"];
      for (const t of written) out.add(t);
      for (const m of text.matchAll(/\b(\w+)\s*\(/g)) {
        const name = m[1].toLowerCase();
        if (called.has(name) || !sources.has(name)) continue;
        called.add(name);
        todo.push(sources.get(name)!);
      }
    }
    return [...out];
  }
  const fires = new Map<string, string[]>();
  for (const r of rows as { parent: string; source: string }[]) {
    fires.set(r.parent, [...new Set([...(fires.get(r.parent) ?? []), ...reach(bareSource(r.source))])]);
  }
  return fires;
}

/**
 * The tables a write statement touches, by name. A DELETE reaches further,
 * through ON DELETE CASCADE and SET NULL, following `reaches` to the bottom,
 * and every write reaches what its tables' triggers write (`fires`).
 * A statement whose tables cannot be read touches everything, and so does a
 * DELETE while the schema's reach is unknown (`reaches` null), and every
 * write while its trigger reach is (`fires` null).
 */
function readTablesWritten(
  text: string,
  reaches: Map<string, string[]> | null,
  fires: Map<string, string[]> | null = new Map(),
): string[] | "all" {
  const tables = new Set(
    [...text.matchAll(/\b(?:INSERT\s+INTO|(?<!DO\s+)UPDATE)\s+"?(\w+)"?/gi)].map((m) => m[1].toLowerCase()),
  );
  const reached = new Set<string>();
  for (const m of text.matchAll(/\bDELETE\b(?:\s+FROM\s+(?:ONLY\s+)?"?(\w+)"?)?/gi)) {
    if (!m[1] || !reaches) return "all";
    const reach = [m[1].toLowerCase()];
    while (reach.length > 0) {
      const t = reach.pop()!;
      if (reached.has(t)) continue;
      reached.add(t);
      tables.add(t);
      reach.push(...(reaches.get(t) ?? []));
    }
  }
  // Unknown, any table written may fire a trigger.
  if (!fires) return tables.size > 0 ? "all" : [];
  const fired = [...tables];
  while (fired.length > 0) {
    for (const t of fires.get(fired.pop()!) ?? []) {
      if (t === "*") return "all";
      if (!tables.has(t)) fired.push(t);
      tables.add(t);
    }
  }
  return [...tables];
}

export interface RunResult {
  changes: number;
}

type Params = unknown[];

/** `?` and `@name` to `$n`, once per source. Quoted text and comments are skipped. */
export function numbered(source: string): { text: string; names: (string | null)[] } {
  const names: (string | null)[] = [];
  let text = "";
  let i = 0;
  const named = new Map<string, number>();
  while (i < source.length) {
    const c = source[i];
    if (c === "'" || c === '"') {
      const end = source.indexOf(c, i + 1);
      const stop = end === -1 ? source.length : end + 1;
      text += source.slice(i, stop);
      i = stop;
      // '' inside a string literal is an escaped quote: the loop above
      // treats it as the end and the start of another literal, which copies
      // it unchanged either way.
      continue;
    }
    if (c === "-" && source[i + 1] === "-") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      text += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      text += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === "?" && !/[?|&]/.test(source[i + 1] ?? "")) {
      names.push(null);
      text += `$${names.length}`;
      i++;
      continue;
    }
    if (c === "@" && /[A-Za-z_]/.test(source[i + 1] ?? "") && !/[\w@]/.test(source[i - 1] ?? "")) {
      const m = /^@([A-Za-z_]\w*)/.exec(source.slice(i))!;
      const name = m[1];
      let n = named.get(name);
      if (n === undefined) {
        names.push(name);
        n = names.length;
        named.set(name, n);
      }
      text += `$${n}`;
      i += m[0].length;
      continue;
    }
    text += c;
    i++;
  }
  return { text, names };
}

/**
 * A write's NOTIFY in its own statement (AFK-3417): a write that selects
 * this, once per row it stored (Postgres sends one of identical NOTIFYs in a
 * transaction), carries its nudge in its own round trip, and the store sends
 * no `SELECT pg_notify` after it. The store fills both parameters itself,
 * so the statement takes `@name` parameters, never `?`. Inside a
 * transaction, for a quiet write, or on a store that does not notify, the
 * payload is null and nothing is sent: a transaction nudges once, at its
 * commit, as before.
 */
export const NOTIFIES = "CASE WHEN @notify_payload::text IS NOT NULL THEN pg_notify(@notify_channel, @notify_payload) END";

const WRITES = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(INSERT|UPDATE|DELETE|MERGE)\b/i;
const WITH_WRITES = /^\s*WITH\b[\s\S]*\b(INSERT|UPDATE|DELETE)\b/i;

export interface Statement {
  get<T = unknown>(...args: unknown[]): Promise<T | undefined>;
  all<T = unknown>(...args: unknown[]): Promise<T[]>;
  run(...args: unknown[]): Promise<RunResult>;
  /** Return each row's first column instead of the row. */
  pluck(): Statement;
}

export interface Guard {
  /** Throw if this statement would walk a table it must not. */
  check(driver: Driver, text: string, source: string): Promise<void>;
}

export interface PgDb {
  prepare(source: string): Statement;
  /**
   * better-sqlite3's shape: hand it a function, get back one that runs it in
   * a transaction. Nested, it is a savepoint.
   *
   * `fn` may run more than once: on afk-pg an outer transaction that meets a
   * prepared statement gone stale under a newer release's step runs again on
   * its connection (`stalePlan` in `driver.ts`, AFK-9481). So it keeps every
   * effect outside the store until it returns.
   */
  transaction<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R>;
  /** Run a script of statements (no parameters). */
  exec(script: string): Promise<void>;
  /**
   * `read()`, remembered under `key` until a write to any of `tables`, and
   * for at most `CACHE_MS`. For the store's hot single-row lookups (a
   * product, a todo, a session), which callers ask for in loops: on SQLite
   * each was a function call, on Postgres each is a round trip, and under
   * the real board's load they swamped the pool (AFK-653). Inside a
   * transaction it always reads.
   */
  cached<T>(tables: string[], key: string, read: () => Promise<T>): Promise<T>;
  /** How many reads `cached` holds now, for a test. */
  cachedHeld(): number;
  /** Whether this call runs inside one of this store's transactions, whose reads no keep outside it may take. */
  inTransaction(): boolean;
  /** Resolves once the schema is migrated; read after an open that failed, it opens again. */
  readonly ready: Promise<void>;
  /**
   * Resolves once an open has first succeeded, and never opens one itself, nor
   * rejects: a lazy store's LISTEN waits on it (AFK-7068).
   */
  readonly opened: Promise<void>;
  driver: Promise<Driver>;
  /** Per table, the writes seen: what `db.cached` and the read memo (ADR 0062) check. */
  generations: Generations;
  /**
   * The tables a write statement touches, by name, and for a DELETE every
   * table its cascades reach, as `pg_constraint` says once `ready` has
   * resolved. Where that could not be read, every DELETE touches everything,
   * which only costs cached reads. `"all"` where the tables cannot be read.
   */
  tablesWritten(text: string): string[] | "all";
  /**
   * A NOTIFY heard on this store's channel: another process's write bumps
   * the tables its payload names, and one with no readable payload bumps
   * everything. This process's own writes were bumped as they ran.
   */
  heard(payload: string | undefined): void;
}

export interface OpenOptions {
  /** The migrations, run once on the root driver before anything else. */
  migrate: (driver: Driver) => Promise<void>;
  guard?: Guard;
  /** Send NOTIFY on writes. Off for a store nobody listens to. */
  notify?: boolean;
  /** Called once a write that nudges is committed, in this process, before its NOTIFY comes back. */
  onChange?: () => void;
  /**
   * Connect and migrate at the first statement rather than at once: `next
   * build`'s page-data worker imports the store and never reads it
   * (AFK-4381).
   */
  lazy?: boolean;
}

/**
 * What the store spends its time on, per statement, when `AFK_PG_PROFILE`
 * names an interval in seconds: every interval the server logs the
 * statements that took the most time in it, with their calls, mean and
 * worst. It is how a load rehearsal finds the hot path before a cutover
 * (AFK-653), and costs nothing when unset.
 */
class Profile {
  private stats = new Map<string, { calls: number; ms: number; max: number; from: Map<string, number> }>();
  private since = Date.now();

  constructor(seconds: number, private top = 15) {
    setInterval(() => this.flush(), seconds * 1000).unref();
  }

  record(text: string, ms: number, _waited: number, stack?: string) {
    const s = this.stats.get(text) ?? { calls: 0, ms: 0, max: 0, from: new Map() };
    if (stack) {
      // The calling functions' names, nearest first: enough to name the loop.
      const frames = stack
        .split("\n")
        .slice(1)
        .map((f) => /^\s*at (?:async )?([^\s(]+)/.exec(f)?.[1] ?? "")
        .filter((f) => f && !/^(run|Object\.(get|all|run)|get|all|new Promise|process\.processTicksAndRejections|<anonymous>)$/.test(f))
        .slice(0, 6)
        .join(" < ") || stack.split("\n").slice(1, 8).map((f) => f.trim()).join(" | ").slice(0, 600);
      s.from.set(frames, (s.from.get(frames) ?? 0) + 1);
    }
    s.calls++;
    s.ms += ms;
    s.max = Math.max(s.max, ms);
    this.stats.set(text, s);
  }

  flush() {
    const span = (Date.now() - this.since) / 1000;
    const rows = [...this.stats.entries()].sort((a, b) => b[1].ms - a[1].ms);
    const total = rows.reduce((n, [, s]) => n + s.ms, 0);
    const calls = rows.reduce((n, [, s]) => n + s.calls, 0);
    log.info("store-profile", `${calls} statements, ${Math.round(total)} ms of database time in ${span.toFixed(0)} s`);
    for (const [text, s] of rows.slice(0, this.top)) {
      const one = text.replace(/\s+/g, " ").slice(0, 140);
      log.info("store-profile", `  ${Math.round(s.ms).toString().padStart(7)} ms  ${String(s.calls).padStart(6)}×  mean ${(s.ms / s.calls).toFixed(1)}  max ${Math.round(s.max)}  ${one}`);
      for (const [from, n] of [...s.from.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)) {
        log.info("store-profile", `             ${n} sampled from ${from}`);
      }
    }
    this.stats.clear();
    this.since = Date.now();
  }
}

/**
 * The statements one call makes, for the suite's statement budgets
 * (AFK-720). On Postgres every statement is a round trip, so what a hot path
 * costs is how many it makes, and a loop of one-row lookups that SQLite ran
 * in microseconds is what stalled the first cutover (AFK-653).
 */
interface Counting {
  statements: string[];
  /** Each statement's start and end on `tick`, in the order they started (AFK-3341). */
  spans: Span[];
  /** A clock of this call's own, moved one on each statement's start and end: an order, never a time. */
  tick: number;
  /** Each answer a turn of the event loop later, as a round trip's (`counted`). */
  turns: boolean;
  /** `db.cached` keys this call has read: the cache is cold at its start. */
  read: Set<string>;
  /** Counted as a request is served, cache and read memo warm (AFK-729). */
  warm: boolean;
  /** How many of `statements` the clock set rather than the board (`countClocked`, AFK-9248). */
  clocked: number;
}

const counting = new AsyncLocalStorage<Counting>();

/** One statement's start and end on its count's own clock (AFK-3341). */
export interface Span {
  text: string;
  start: number;
  end: number;
}

export interface Counted<T> {
  value: T;
  /** How many statements went to the database: each a round trip. */
  count: number;
  /** Their text, in the order they were sent. */
  statements: string[];
  /** How many of them the clock set rather than the board (`countClocked`): a budget compares `count` less these. */
  clocked: number;
  /**
   * Each one's start and end, in the same order: which waited for another to
   * answer. As they stood when `fn` returned, so a statement still running
   * then has no end, and one that work left running starts afterwards is not here.
   */
  spans: Span[];
}

/**
 * Run `fn` and count every statement it sends, on any store, through
 * whatever it calls: transactions' BEGIN, lock and COMMIT included. A
 * write's NOTIFY is sent without waiting, after its commit, and is not
 * counted, unless the write carries it in its own statement (`NOTIFIES`). `db.cached` is cold at the start of the call,
 * so each key's first read counts and a repeat within the call hits, as it
 * does for a request after a nudge. Work `fn` starts and does not await is
 * counted for as long as it runs inside the call. `warm` leaves the cache
 * and the read memo as they stand, to count what a request costs as served.
 * `turns` has each answer come a turn later, for reading a chain (`counted`).
 */
export async function countStatements<T>(
  fn: () => Promise<T>,
  opts: { warm?: boolean; turns?: boolean } = {},
): Promise<Counted<T>> {
  const c: Counting = { statements: [], spans: [], tick: 0, turns: opts.turns === true, read: new Set(), warm: opts.warm === true, clocked: 0 };
  const value = await counting.run(c, fn);
  return { value, count: c.statements.length, statements: c.statements, clocked: c.clocked, spans: c.spans.map((s) => ({ ...s })) };
}

/**
 * Tell the count this call is part of that `n` statements about to be made
 * are there because of the time, not the board (AFK-9248): a part of a range
 * read that the hour or the day cuts, such as Metrics' finished hours, or the
 * keep of a day just finished. Two counted looks a turn of the hour apart
 * then make the same number of statements less these, while a part that
 * loops over its rows still makes more than the one it tells, so a budget
 * still fails it. Outside a count it does nothing.
 */
export function countClocked(n = 1): void {
  const c = counting.getStore();
  if (c) c.clocked += n;
}

/** Run `fn` outside any count this call is part of: work it starts and never waits on (AFK-1806). */
export function outsideCount<T>(fn: () => T): T {
  return counting.exit(fn);
}

/**
 * Whether this call is being counted cold: a read kept across calls starts
 * cold inside one (AFK-723), unless it is counted `warm`, which is how the
 * read memo's tests count what a request after a nudge costs (AFK-729).
 */
export function inCountedCall(): boolean {
  const c = counting.getStore();
  return c !== undefined && !c.warm;
}

/**
 * A statement on its way: counted, and its start marked on the count's clock.
 * What it returns marks its end once its answer is back, and outside a count
 * it returns nothing. Called after the answer, with nothing awaited between,
 * so a count changes nothing about when work runs.
 *
 * A count that asks for `turns` has each answer come a turn of the event
 * loop later (`setImmediate`), as a round trip's would, and then the end
 * returns that wait to be awaited: on PGlite a statement answers within the
 * microtasks of the one turn, so a branch that awaits a few steps before its
 * first statement started after another branch's answered, and read as a
 * link it isn't (AFK-3341). Only the route budgets' measures ask, since the
 * wait moves what runs beside a call: an action that starts work it doesn't
 * await read 2 statements more under it.
 */
function counted(text: string): (() => Promise<void> | undefined) | null {
  const c = counting.getStore();
  // The request being served, for its route's timings (AFK-1745).
  const note = requestNote();
  if (note) note.statements++;
  if (!c) return null;
  c.statements.push(text);
  const span: Span = { text, start: ++c.tick, end: Infinity };
  c.spans.push(span);
  const end = () => void (span.end = ++c.tick);
  if (!c.turns) return () => (end(), undefined);
  return () => new Promise<void>((answer) => setImmediate(() => (end(), answer())));
}

/** A transaction's own statement, run inside `begin`: counted, and ended as it starts. */
function countedAlong(text: string): void {
  const c = counting.getStore();
  const note = requestNote();
  if (note) note.statements++;
  if (!c) return;
  c.statements.push(text);
  const at = ++c.tick;
  c.spans.push({ text, start: at, end: ++c.tick });
}

const profileSeconds = Number(process.env.AFK_PG_PROFILE ?? 0);
const profile = profileSeconds > 0 ? new Profile(profileSeconds) : null;

/** How a statement is run: whether it nudges, is checked by the guard, and evicts cached reads. */
interface How {
  quiet: boolean;
  guarded: boolean;
  evicts: boolean;
}

const LOUD: How = { quiet: false, guarded: true, evicts: true };

export interface QuietOptions {
  /** False where the write changes nothing a `db.cached` read reads. */
  evicts?: boolean;
}

/**
 * The ways past a connection's own `prepare`, by connection, on `globalThis`:
 * the platform keeps its connection across evaluations of this module (a hot
 * reload, Next's per-bundle copies — AFK-1092), and a map this evaluation made
 * would not know a connection an earlier one opened.
 */
const g = globalThis as unknown as {
  __afkStatementSources?: {
    quiet: WeakMap<PgDb, (source: string, evicts: boolean) => Statement>;
    unguarded: WeakMap<PgDb, (source: string) => Statement>;
  };
};
const { quiet: quietSources, unguarded: unguardedSources } = (g.__afkStatementSources ??= {
  quiet: new WeakMap(),
  unguarded: new WeakMap(),
});

export function openPgDb(connect: () => Promise<Driver>, options: OpenOptions): PgDb {
  const als = new AsyncLocalStorage<Context>();
  // Its statements counted in flight against the pool, so a request's wait
  // for a connection is read (AFK-2213, `in-flight.ts`).
  // Opened at once, or, where the store is `lazy`, by the first statement.
  let opened: Promise<Driver> | null = null;
  const driver = (): Promise<Driver> => (opened ??= connect().then(countedInFlight));
  // The schema's delete reach, read once the migrations have run (AFK-1091).
  // Null until then, or where it could not be read: a DELETE then bumps
  // everything, which over-invalidates and is never stale.
  let reaches: Map<string, string[]> | null = null;
  // Its trigger reach (AFK-8570), read beside it; null until then, or where
  // it could not be read, when every write bumps everything.
  let fires: Map<string, string[]> | null = null;
  // `tablesWritten`, once per statement text: every write asks (ADR 0062).
  const written = new Map<string, string[] | "all">();
  // The open runs once at a time, and one that fails is forgotten, so the
  // next statement opens again: a server that boots while the database has
  // no primary would otherwise rethrow that first failure at every
  // statement for as long as it runs (AFK-1871).
  let opening: Promise<void> | null = null;
  let markOpened!: () => void;
  const firstOpen = new Promise<void>((resolve) => (markOpened = resolve));
  const ready = (): Promise<void> =>
    (opening ??= driver()
      .then(async (d) => {
        await options.migrate(d);
        // Side by side, so the open waits one statement's time for both.
        [fires, reaches] = await Promise.all([
          loadFires(d).catch((err: unknown) => {
            log.error("store", "the schema's trigger reach could not be read; every write bumps every table", err);
            return null;
          }),
          loadDeleteReaches(d).catch((err: unknown) => {
            log.error("store", "the schema's delete reach could not be read; every DELETE bumps every table", err);
            return null;
          }),
        ]);
        written.clear();
        markOpened();
      })
      .catch((err: unknown) => {
        opening = null;
        throw err;
      }));
  function tablesWritten(text: string): string[] | "all" {
    let known = written.get(text);
    if (known === undefined) {
      known = readTablesWritten(text, reaches, fires);
      if (written.size > 10_000) written.clear();
      written.set(text, known);
    }
    return known;
  }
  // An open that fails is reported by the first statement that waits on it,
  // not as an unhandled rejection at boot.
  if (!options.lazy) ready().catch(() => {});
  const notify = options.notify !== false;
  // `counts`: the statement is itself the write, so its row count is the
  // rows it changed.
  // `carries`: the statement selects `NOTIFIES`, so sends its own NOTIFY.
  const shapes = new Map<string, { text: string; names: (string | null)[]; writes: boolean; counts: boolean; carries: boolean }>();
  // Per table, a count of the writes seen; a cached read stands only while
  // every table it read from has the count it had when the read began.
  const generations = new Generations();
  // Who this store is, in its NOTIFY payloads, so it does not bump twice
  // for its own writes when they come back.
  const me = randomUUID();
  const cache = new Map<string, { at: number; tables: string[]; seen: number[]; all: number; value: unknown }>();
  // Reads on their way, by key, so concurrent misses share one (AFK-718).
  const pending = new Map<string, { tables: string[]; seen: number[]; all: number; value: Promise<unknown>; note: RequestNote }>();
  const generationOf = (table: string) => generations.of(table);
  // Outer transactions, one at a time in this process: each waits for the
  // one before it to end.
  let last: Promise<void> = Promise.resolve();
  function turn(): Promise<() => void> {
    let done!: () => void;
    const ended = new Promise<void>((resolve) => (done = resolve));
    const before = last;
    last = ended;
    return before.then(() => done);
  }
  function bump(tables: string[] | "all") {
    generations.bump(tables);
    if (tables === "all") {
      cache.clear();
      pending.clear();
    }
  }
  // A NOTIFY names the tables written (ADR 0062), so a server that did not
  // write them still knows what changed. Postgres caps a payload at 8000
  // bytes; past that it says everything.
  // A person's press says so (AFK-9105), so the other replica's settled
  // answers break for it too; a payload from the release before has no
  // `press`, and reads as none.
  function payload(tables: string[] | "all"): string {
    const press = inPress() ? { press: true } : {};
    const text = JSON.stringify({ from: me, tables, ...press });
    return text.length < 7900 ? text : JSON.stringify({ from: me, tables: "all", ...press });
  }
  function sendNotify(d: Driver, tables: string[] | "all") {
    d.query("SELECT pg_notify($1, $2)", [d.channel, payload(tables)]).catch(() => {});
  }
  const checked = new Set<string>();

  function shapeOf(source: string) {
    let shape = shapes.get(source);
    if (!shape) {
      const { text, names } = numbered(source);
      const counts = WRITES.test(source);
      shape = { text, names, writes: counts || WITH_WRITES.test(source), counts, carries: names.includes("notify_payload") };
      shapes.set(source, shape);
    }
    return shape;
  }

  function bind(names: (string | null)[], args: unknown[]): Params {
    if (names.length === 0) return [];
    if (names.some((n) => n !== null)) {
      const values = (args[0] ?? {}) as Record<string, unknown>;
      return names.map((n) => {
        if (n === null) throw new Error("a statement cannot mix ? and @name parameters");
        if (!(n in values)) throw new Error(`Missing named parameter "${n}"`);
        return normalise(values[n]);
      });
    }
    // better-sqlite3 accepts an array as the positional list too.
    const flat = args.length === 1 && Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    if (flat.length < names.length) throw new RangeError("Too few parameter values were provided");
    return flat.slice(0, names.length).map(normalise);
  }

  async function run(source: string, args: unknown[], how: How) {
    const shape = shapeOf(source);
    const context = als.getStore();
    // Its NOTIFY rides in the statement (`NOTIFIES`), where it would be sent at all.
    const carried = shape.carries && shape.writes && notify && !how.quiet && !context;
    const asked = profile ? performance.now() : 0;
    // Taken before the first await, while the caller is still on the stack.
    const stack = profile && Math.random() < 0.02 ? new Error().stack : undefined;
    await ready();
    const waited = profile ? performance.now() - asked : 0;
    const d = context?.driver ?? (await driver());
    const params = shape.carries
      ? bind(shape.names, [
          {
            ...(args[0] as Record<string, unknown>),
            notify_channel: d.channel,
            notify_payload: carried ? payload(tablesWritten(shape.text)) : null,
          },
        ])
      : bind(shape.names, args);
    if (how.guarded && options.guard && !checked.has(source)) {
      await options.guard.check(d, shape.text, source);
      checked.add(source);
    }
    const started = profile ? performance.now() : 0;
    const answered = counted(shape.text);
    noteStatement(generations, shape.text);
    const sent = d.query(shape.text, params).catch((e: unknown) => {
      const line = cancelledLine(shape.text, e);
      if (line) log.error("store", line);
      throw e;
    });
    const result = await sent;
    const later = answered?.();
    if (later) await later;
    if (profile) profile.record(shape.text, performance.now() - started, waited, stack);
    // While a new leader is profiled (`stall-profile.ts`, AFK-6139): what each answer read.
    const tap = answerTap();
    if (tap) tap({ text: shape.text, rows: result.rows.length, bytes: rowBytes(result.rows) });
    // A write that changed no rows changed nothing anyone reads: an
    // `ON CONFLICT DO NOTHING` that met its row, an UPDATE whose WHERE found
    // none, a prune with nothing to prune (AFK-718). Only a statement that
    // is itself the write can say so; `WITH … SELECT` counts what it selects.
    const wrote = shape.writes && !(shape.counts && result.count === 0);
    if (wrote && how.evicts) {
      const tables = tablesWritten(shape.text);
      bump(tables);
      if (context) for (const t of tables === "all" ? ["*"] : tables) context.wrote.add(t);
      // Committed already outside a transaction; inside one, the press is marked at its commit (AFK-9105).
      else if (inPress()) notePress();
    }
    if (wrote && !how.quiet) {
      if (context) {
        // Sent once the transaction has committed (AFK-727), and only where
        // one of its writes changed a row: awaited here, it was a round trip
        // made while every other transaction waited on the lock.
        if (result.count > 0) context.notified = true;
      } else {
        // Outside a transaction the write is already committed; the NOTIFY
        // need not hold up the caller. This process hears of it at once
        // (AFK-723), its NOTIFY a round trip later.
        if (notify && !carried) sendNotify(d, tablesWritten(shape.text));
        options.onChange?.();
      }
    }
    return result;
  }

  function statement(source: string, how: How, pluck = false): Statement {
    const first = (row: Record<string, unknown> | undefined) =>
      pluck && row ? Object.values(row)[0] : row;
    return {
      async get<T>(...args: unknown[]) {
        const r = await run(source, args, how);
        return first(r.rows[0]) as T | undefined;
      },
      async all<T>(...args: unknown[]) {
        const r = await run(source, args, how);
        return (pluck ? r.rows.map((row) => Object.values(row)[0]) : r.rows) as T[];
      },
      async run(...args: unknown[]) {
        const r = await run(source, args, how);
        return { changes: r.count };
      },
      pluck() {
        return statement(source, how, true);
      },
    };
  }

  const db: PgDb = {
    prepare: (source) => statement(source, LOUD),
    transaction(fn) {
      return async (...args) => {
        await ready();
        const outer = als.getStore();
        const d = outer?.driver ?? (await driver());
        const wrote = outer?.wrote ?? new Set<string>();
        // An outer transaction waits its turn here, in this process, before
        // `begin` reserves a connection. Queued on the advisory lock instead,
        // ten of them held the pool's ten connections while they waited, and
        // every plain read queued behind them (AFK-718). The lock stays, for
        // transactions in other processes.
        // The wait for its turn is the request's `turn` (AFK-2213): no
        // larger pool shortens it.
        let done: (() => void) | null = null;
        if (!outer) {
          const left = enter("turn");
          try {
            done = await turn();
          } finally {
            left();
          }
        }
        try {
          countedAlong(outer ? "SAVEPOINT" : "BEGIN");
          let notified = false;
          const out = await d.begin((tx) => {
            const context: Context = { driver: tx, notified: false, wrote };
            return als.run(context, async () => {
              if (!outer) {
                countedAlong("SELECT pg_advisory_xact_lock($1)");
                // A turn too, behind transactions in other processes.
                const left = enter("turn");
                try {
                  await tx.query("SELECT pg_advisory_xact_lock($1)", [TRANSACTIONS]);
                } finally {
                  left();
                }
              }
              const out = await fn(...args);
              notified = context.notified;
              return out;
            });
          });
          countedAlong(outer ? "RELEASE" : "COMMIT");
          // A savepoint's writes nudge with the transaction around it; a
          // savepoint rolled back threw, and never gets here.
          if (outer) {
            if (notified) outer.notified = true;
            return out;
          }
          // A read outside the transaction may have cached the old rows while
          // it ran; once it has committed, they go.
          if (wrote.size > 0) {
            bump(wrote.has("*") ? "all" : [...wrote]);
            if (inPress()) notePress();
          }
          // The commit has happened, so the nudge need not hold up the caller
          // or the lock (AFK-727).
          if (notified) {
            // Every table the transaction wrote, quiet writes' included: a
            // server hearing it bumps them all, as this one did at the commit.
            if (notify) sendNotify(d, wrote.has("*") || wrote.size === 0 ? "all" : [...wrote]);
            options.onChange?.();
          }
          return out;
        } finally {
          done?.();
        }
      };
    },
    async exec(script) {
      await ready();
      const d = als.getStore()?.driver ?? (await driver());
      const answered = counted(script);
      await d.exec(script);
      const later = answered?.();
      if (later) await later;
      bump("all");
    },
    async cached<T>(tables: string[], key: string, read: () => Promise<T>): Promise<T> {
      if (als.getStore()) return read();
      // A hit sends no statement, so the read memo is told what it read.
      noteTables(currentRecorder(), generations, tables);
      const now = Date.now();
      const current = (entry: { tables: string[]; seen: number[]; all: number }) =>
        entry.all === generations.everything && entry.tables.every((t, i) => generationOf(t) === entry.seen[i]);
      const hit = cache.get(key);
      // A counted call starts cold (AFK-720): its first read of each key
      // goes to the database whatever an earlier call left here.
      const c = counting.getStore();
      const cold = c !== undefined && !c.warm && !c.read.has(key);
      if (c) c.read.add(key);
      if (!cold && hit && now - hit.at < CACHE_MS && current(hit)) return structuredClone(hit.value) as T;
      // A miss joins a read of the same key already on its way, so long as
      // nothing it read was written since that read began: a `Promise.all`
      // over a hundred rows naming one product is one read, not a hundred.
      const flying = pending.get(key);
      // Its wait is the read's, so the request follows the read's own split (AFK-2213, AFK-2277).
      if (!cold && flying && current(flying)) return structuredClone(await follow(flying.note, flying.value)) as T;
      const seen = tables.map(generationOf);
      const all = generations.everything;
      // On a note of its own, which this request follows as a joiner does (AFK-2277).
      const { note, done: value } = sharedRead(read);
      const entry = { tables, seen, all, value, note };
      pending.set(key, entry);
      try {
        const got = await follow(note, value);
        // Set again at the back, so the map runs oldest first and the
        // expired go from its front, a few at a time (AFK-15042): a key that
        // never comes back, such as a minute's `pools:weeks:<since>`, held
        // its rows until 5,000 more had come.
        cache.delete(key);
        cache.set(key, { at: now, tables, seen, all, value: got });
        dropExpired(cache, Date.now());
        if (cache.size > 5_000) cache.delete(cache.keys().next().value!);
        return structuredClone(got);
      } finally {
        if (pending.get(key) === entry) pending.delete(key);
      }
    },
    cachedHeld: () => cache.size,
    get ready() {
      return ready();
    },
    opened: firstOpen,
    get driver() {
      return driver();
    },
    generations,
    tablesWritten,
    inTransaction: () => als.getStore() !== undefined,
    heard(text) {
      let said: { from?: unknown; tables?: unknown; press?: unknown } | null = null;
      try {
        said = text ? JSON.parse(text) : null;
      } catch {
        said = null;
      }
      if (said?.from === me) return;
      const tables = said?.tables;
      if (Array.isArray(tables) && tables.every((t) => typeof t === "string")) bump(tables);
      else bump("all");
      if (said?.press === true) notePress();
    },
  };
  quietSources.set(db, (source, evicts) => statement(source, { quiet: true, guarded: true, evicts }));
  unguardedSources.set(db, (source) => statement(source, { ...LOUD, guarded: false }));
  return db;
}

/**
 * A statement whose writes do not nudge the browser (AFK-503). See `quiet.ts`.
 * `evicts: false` says it also writes nothing a cached read reads, so it
 * leaves `db.cached` alone: the runner's bookkeeping on `sessions`, which
 * `getSession` never reads (AFK-718). A cached read added later over those
 * columns would go stale, so name the columns where it is used.
 */
export function prepareQuietly(db: PgDb, source: string, options: QuietOptions = {}): Statement {
  return quietSources.get(db)!(source, options.evicts !== false);
}

/** A statement that walks `session_events` by design (ADR 0048). Never in the server. */
export function prepareScanning(db: PgDb, source: string): Statement {
  return unguardedSources.get(db)!(source);
}

/** What better-sqlite3 would have bound: `undefined` is null, a boolean is 0 or 1. */
function normalise(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  return value;
}

/**
 * JSON text with every NUL character in its strings made U+FFFD. Postgres
 * stores a `\u0000` escape in `json`, but `->>` on that value then throws
 * ("unsupported Unicode escape sequence") whatever key it asks for, which
 * fails every statement and index that reads into the payload (AFK-653).
 * Text holding no such escape is returned as it was, byte for byte.
 */
export function jsonWithoutNul(text: string): string {
  if (!text.includes("\\u0000")) return text;
  return JSON.stringify(JSON.parse(text), (_key, value: unknown) =>
    typeof value === "string" ? value.replaceAll("\u0000", "\ufffd") : value,
  );
}

/**
 * LIKE-escape a term, so a % or _ inside it is literal and not a wildcard.
 * Every caller pairs it with `LIKE ? ESCAPE '\'`.
 *
 * Here rather than in one of the table modules because two of them narrow
 * with it — searching todos, and finding the docs and todos that name a ref
 * — and this is the store's one module about SQL itself.
 */
export function likeContains(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** How much of a cancelled statement's SQL its log line carries. */
const CANCELLED_SQL_CHARS = 500;

/**
 * The line the store logs beside a statement Postgres cancelled (57014), a
 * statement timeout's or a cancel's, naming the statement by its SQL, never
 * its parameters, since the error alone names nothing (AFK-8041, AFK-8118):
 * null for any other failure.
 */
export function cancelledLine(text: string, error: unknown): string | null {
  if ((error as { code?: unknown } | null)?.code !== "57014") return null;
  const sql = text.replace(/\s+/g, " ").trim();
  const head = sql.length > CANCELLED_SQL_CHARS ? `${sql.slice(0, CANCELLED_SQL_CHARS)}…` : sql;
  return `Postgres cancelled a statement (${(error as Error).message}): ${head}`;
}
