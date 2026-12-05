import { subscribe } from "node:diagnostics_channel";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isAutomated } from "./automated";
import type { ClockSpec } from "./clock";
import type { RouteTally } from "./domain/delivery-chains";
import type { RoleJob } from "./domain/jobs";
import type { Product } from "./domain/products";
import { arrived } from "./door-traffic";
import { isPlatformProduct } from "./history/reach";
import { log } from "./log";
import { behindNote, requestNote, splitTime, stageMs, withRequestNote, type KeptWaitTime, type PartTime, type RequestNote } from "./request-note";
import type { QualityTargets } from "./quality-target-types";
import { BUCKETS, bucketOf, TARGETS } from "./route-judge";
import { REFETCH_HEADER } from "./refetch-mark";
import { routePattern } from "./route-manifest";
import { STORED_FILE_HEADER } from "./stored-file-headers";
import { threadHeld } from "./thread-held";
import { noteHeldLook } from "./thread-share";

/**
 * Each route's timings by install (AFK-1745, T4 of AFK-1676's plan): what
 * the quality register's Q1, Q2 and Q5 are read by in production, and what
 * AFK-1752's measured gate reads over a window.
 *
 * - **Every request the board's server answers** is timed from the moment
 *   Node hands it over to the moment its answer has gone (a stored file's,
 *   its head), and its status kept, keyed by the route as the app names it
 *   (`routePattern`), never the raw path. A path that is no route (a static
 *   asset) is not kept.
 * - **Statements and bytes** ride beside, from the request's note
 *   (`request-note.ts`): the store counts each statement it sends, so
 *   statements are kept for every timed request (AFK-2133), and `readRoute`
 *   notes its answer's size, so bytes are kept for the requests it
 *   rendered. An event stream sends statements for its whole life, so its
 *   statements are kept as none. An answer held open by design that ends,
 *   as a runner's hello, an outbox post or a tool call does, keeps its
 *   statements and processes like any other (AFK-10953), so the line's
 *   share of the store splits by route, though nothing times it.
 * - **The store's time for every noted request** (AFK-10953): its time in
 *   flight behind a full pool, in another transaction's turn, and in
 *   statements of its own (`splitTime`), summed per row as `storeWait`,
 *   `storeTurn` and `storeQuery`, the slow requests' among them.
 * - **Tallied in memory**, an hour's histogram per install, route and
 *   method, and added to `route_readings` once a minute by the flush clock,
 *   never a statement per request: timing a route must not cost it. A hub's
 *   two replicas each flush, into the same rows.
 * - **What a slow request waited on** (AFK-2213): each timed request
 *   slower than its target has its time split, from its note, into a
 *   statement of its own in flight behind a full pool, waiting its turn
 *   behind another transaction, statements of its own otherwise, and the
 *   rest (`request-note.ts`), summed per row. The target is the register's, as the check last read it
 *   (`setSlowTargets`), and AFK-1745's until it has.
 * - **Where a slow request's time went, by stage** (AFK-7934): the same
 *   requests' time split again, by where it was spent rather than what it
 *   waited on, summed per row beside the store's split: the proxy, the
 *   render up to the answer's first byte, and the answer from there to its
 *   last, which sum to its time; the wait on the issuer's keys inside the
 *   proxy and on kept readings (`keep`) inside the render, each marked on
 *   the note by the code that waits (`enterStage`); and how long the
 *   thread was held while it ran (`thread-held.ts`), which overlaps them
 *   all. Each such request of a person's also writes one `slow look` line
 *   to the log, with its route pattern and request id, never its path, and
 *   the kept readings it waited on, by kind and why each had nothing fresh
 *   to serve (`keepsWords`, AFK-13204).
 * - **A warm-up tallied apart** (AFK-1805): what the server answers in its
 *   first `WARM_UP_MS` is tallied into rows of its own, flagged `warm`. The
 *   route check and the read judge them like any others (`byPeople`,
 *   AFK-4642), since afk warms before the door sends anyone to it
 *   (AFK-4636) and the cold start counts against the same targets. AFK-1752's
 *   targets gate still reads past them (`judged`), and the read hands them
 *   back on their own too, to read a slow start by.
 * - **A prefetch kept apart** (AFK-2211): Next fetches the page behind
 *   every `<Link>` the rail draws, whether or not anyone opens it, and marks
 *   each such fetch `Next-Router-Prefetch` (`isPrefetch`). Nobody waits on
 *   one, so it is tallied into `route_prefetches`, and nothing judges it
 *   (`judged`). A navigation's own fetch of the page carries no such header,
 *   and is a page load.
 * - **Software's requests kept apart** (AFK-2470): a request from a script
 *   or a session's browser (`isAutomated`, by its user agent) is tallied
 *   into `route_automated`, its prefetches included, and nothing judges it
 *   (`judged`). Nobody waits on one, and a loopback probe of a kept read
 *   answers fast, so either way it would misstate a person's wait. A route
 *   held open by design (`HELD`) is called by software alone, so its
 *   requests stay where they were, for Q5 to judge.
 * - **A refetch kept apart** (AFK-6307): a person's tab fetching again an
 *   answer it already draws, at a nudge, a poll, a return to the tab or a
 *   kept answer's remount, marks the fetch `REFETCH_HEADER`
 *   (`client-data.ts`), and its request is tallied into `route_refetches`,
 *   statements, bytes, forks and split as any other. Nobody waits on one, so
 *   Q1's and Q2's speeds and the slower rule leave it out (`speedWindows`
 *   and `judgeSlowerAtLikeHours` in `route-judge.ts`), while Q5 counts its
 *   5xx, since a failure is a failure whoever asked. A view's first look,
 *   with nothing drawn yet, carries no mark, whatever the browser
 *   revalidates, nor does a fetch a press awaits (`refresh()`).
 * - **A 503 meant to be tried again is no error** (AFK-4982): an answer a
 *   route gives while it holds its caller by design, such as a boot trade
 *   waiting for its gateway's route, carries `RETRY_HEADER`, and is tallied
 *   as a request with no error, in the hour's row and the running totals
 *   alike. Any other 5xx still counts toward Q5, the same route's included,
 *   and so does an answer marked `FAILED_HEADER` (AFK-8041).
 * - **A stored file timed to its head** (AFK-7575): an answer serving a
 *   stored file's bytes (`storedFileHeaders`, which marks it
 *   `STORED_FILE_HEADER`) is timed to the moment its headers go, not its
 *   last byte, and the thread held is read over the same span. The store's
 *   read of the file and the handler's work stay in its time; the transfer
 *   after the head, as fast as the door and the person's own link take it,
 *   and a Range route's read from disk as it streams, are judged by no
 *   route target. A thread held during the transfer still shows in the
 *   stall readings; a person's slow link shows nowhere.
 * - **The processes each forks** (AFK-2271): every `child_process` spawn
 *   made in a timed request's context, git or not, counted by Node's
 *   `child_process` channel (`countForks`), summed and the most in one
 *   request kept as statements are. A process forked by work the request
 *   began behind it (`behindRequest`, a kept read's flight) is counted
 *   apart, as its row's `processesBehind`, when it is forked. The channel
 *   sees no `execFileSync` or `spawnSync`; none is on a request's path.
 * - **Judged on the leader** by `route-check-sweep.ts`, against the
 *   register's targets, by `route-judge.ts`.
 *
 * The hook is one patch of `http.Server`'s `emit`, made once, which acts
 * only for the server on `PORT`: the terminal's, the pod listener's and the
 * design origin's listeners are servers too, and none of them is the board.
 */

// What a reading is judged by moved to `route-judge.ts` (AFK-2214); its
// callers still read it here.
export {
  BUCKETS,
  bucketMs,
  bucketOf,
  DAY_MS,
  hourly,
  judge,
  judged,
  judgeSlowerAtLikeHours,
  MIN_FOR_HOUR,
  MIN_FOR_SLOWER,
  MIN_FOR_TARGET,
  MIN_OTHERS,
  percentile,
  SLOWER_MS,
  SLOWER_P50_MS,
  SLOWER_SHARE,
  summarise,
  TARGETS,
  type HourFigures,
  type RouteCondition,
  type RouteFigures,
  type RouteSummary,
  type SlowerFits,
} from "./route-judge";

/** An install: the version the server was built as. */
export function runningVersion(): string {
  return process.env.NEXT_PUBLIC_AFK_VERSION || "unknown";
}

/**
 * How long after this process started its answers are its warm-up. Both
 * restarts on 22 Oct 2026 were slow for about nine minutes: the journey's
 * 21 slow requests ran to minute nine after 08:51.
 */
export const WARM_UP_MS = 10 * 60_000;

/**
 * The readings the route check and the read judge (AFK-4642): a person's own,
 * the warm-up's among them, with Next's prefetches and software's requests
 * left out as `judged` leaves them. Nobody waits on a prefetch or a script,
 * but a person meets the first minutes after a start as they meet any other.
 * A person's refetches stay in, marked `refetch` (AFK-6307), for Q5 to count:
 * the speeds read past them.
 */
export function byPeople<R extends Pick<RouteTally, "prefetch" | "automated">>(readings: R[]): R[] {
  return readings.filter((r) => !r.prefetch && !r.automated);
}

/** Whether a moment falls in the warm-up of a process started at `started`. */
export function inWarmUp(at: number, started = performance.timeOrigin): boolean {
  return at - started < WARM_UP_MS;
}

/**
 * Next's prefetch header, as `app-router-headers` names it. Next 16 sends
 * it on every prefetch, `1` for a segment's or a route's tree, `2` or `3`
 * for a full or partial one, and never on a navigation's own fetch.
 */
export const PREFETCH_HEADER = "next-router-prefetch";


/**
 * What a route sets on a 503 its caller is meant to try again (AFK-4982):
 * the answer is a hold by design, not a failure, so route timings count no
 * error for it. Read as the answer finishes, as its content type is.
 */
export const RETRY_HEADER = "x-afk-retry";

/**
 * What a route sets on an answer that says in words that it failed, which
 * counts toward Q5 as a 5xx would (AFK-8041): Metrics answers a part whose
 * read failed as `{ unread: true }` for its page to word, and the fault
 * stays in the route's readings. Read as the answer finishes.
 */
export const FAILED_HEADER = "x-afk-failed";

/** Whether an answer counts toward Q5: a 5xx but a 503 marked to be tried again, or any marked failed. */
export function countsAsError(status: number, retry: boolean, failed = false): boolean {
  return failed || (status >= 500 && !(status === 503 && retry));
}

/** Whether a request is a person's tab fetching again an answer it already draws (AFK-6307). */
export function isRefetch(headers: IncomingMessage["headers"]): boolean {
  const v = headers[REFETCH_HEADER];
  return (Array.isArray(v) ? v.join("") : (v ?? "")) !== "";
}

/** Whether a request is Next prefetching a page behind a link, which nobody waits on. */
export function isPrefetch(headers: IncomingMessage["headers"]): boolean {
  const v = headers[PREFETCH_HEADER];
  return (Array.isArray(v) ? v.join("") : (v ?? "")) !== "";
}

/* ---------------------------------------------------------------------------
 * Which routes are timed.
 * ------------------------------------------------------------------------- */

/**
 * Routes whose answer is held open by design, so how long it took is not a
 * speed: a session's tool call (`/api/mcp`, which may wait on a person), a
 * runner's or an agent's poll and calls, a Mac job, git over HTTP, and a
 * session's event stream. Their status still counts toward Q5.
 */
const HELD = [
  /^\/api\/mcp$/,
  /^\/api\/runner\//,
  /^\/api\/macs\/agent\//,
  /^\/api\/cells\/agent\//,
  /^\/api\/macs\/jobs\//,
  /^\/api\/sessions\/\[id\]\/stream$/,
  /^\/git\//,
];

/** Whether a route's answer is held open by design, whoever asks. */
export function heldRoute(route: string): boolean {
  return HELD.some((r) => r.test(route));
}

export function heldOpen(route: string, contentType: string | undefined): boolean {
  return heldRoute(route) || streamed(contentType);
}

/** Whether an answer is an event stream, which sends statements for its whole life (AFK-10953). */
export function streamed(contentType: string | undefined): boolean {
  return (contentType ?? "").includes("text/event-stream");
}

/* ---------------------------------------------------------------------------
 * The tally.
 * ------------------------------------------------------------------------- */

interface Timings {
  tallies: Map<string, RouteTally>;
  hooked: boolean;
  /** Whether this process counts forks: both bundles load this module, and two subscribers would count each twice. */
  forking?: boolean;
  /** The targets past which a request's time is split, as the check last read them. */
  slowAt?: QualityTargets;
  /** Each route's running totals since this process started, for the health metrics (AFK-2223). */
  running?: Map<string, RouteRunning>;
}

/** On `globalThis`, as the request note is: the hook and the flush must share one tally. */
const g = globalThis as unknown as { __afkRouteTimingsV1?: Timings };
const timings = (): Timings => (g.__afkRouteTimingsV1 ??= { tallies: new Map(), hooked: false });

/** The hour a moment falls in, as an instant. */
export function hourOf(at: number): string {
  return new Date(Math.floor(at / 3_600_000) * 3_600_000).toISOString();
}

/** What keys a tally: its install, method, route, hour, whether it is the warm-up's, prefetches, software's and refetches. */
type TallyKey = Pick<RouteTally, "version" | "method" | "route" | "hour" | "warm" | "prefetch" | "automated" | "refetch">;

/** A tally's key, as a string. */
const keyOf = (t: TallyKey) =>
  `${t.version}\u0000${t.method}\u0000${t.route}\u0000${t.hour}\u0000${t.warm ? "warm" : ""}\u0000${t.prefetch ? "prefetch" : ""}\u0000${t.automated ? "automated" : ""}\u0000${t.refetch ? "refetch" : ""}`;

/** The targets the route check judged by last (AFK-2213): a request slower than its method's has its time split. */
export function setSlowTargets(targets: QualityTargets): void {
  timings().slowAt = targets;
}

/** The ms past which a request of `method` is slow: its target, Q1 for a GET and Q2 for anything else. */
export function slowAfter(method: string): number {
  const t = timings().slowAt ?? TARGETS;
  return method === "GET" ? t.Q1 : t.Q2;
}

/** A slow request's time, split by what it waited on (AFK-2213). */
export interface SlowSplit {
  wait: number;
  turn: number;
  query: number;
  other: number;
}

/**
 * A slow request's time split by stage (AFK-7934), in ms. `proxy`, `render`
 * and `answer` sum to its time; `keys` is inside `proxy`, `kept` mostly
 * inside `render`; `held` is the thread held over all of it, by anything.
 */
export interface SlowStages {
  proxy: number;
  keys: number;
  kept: number;
  render: number;
  answer: number;
  held: number;
}

/**
 * A slow request's stages, `ms` long in all, from its note, when its
 * answer's first byte went (`headAt`, null where it never did) and where
 * its time began, and the thread held at its start and now.
 */
export function stagesOf(
  note: RequestNote,
  t: { started: number; headAt: number | null; ms: number; heldAtStart: number | null; heldNow: number | null },
): SlowStages {
  const end = t.started + t.ms;
  const proxy = Math.min(t.ms, stageMs(note, "proxy", end));
  const head = Math.min(t.ms, Math.max(0, (t.headAt ?? end) - t.started));
  const render = Math.max(0, head - proxy);
  return {
    proxy,
    keys: Math.min(proxy, stageMs(note, "keys", end)),
    kept: Math.min(t.ms, stageMs(note, "kept", end)),
    render,
    answer: t.ms - proxy - render,
    // A sum begun during the look began at nothing.
    held: t.heldNow === null ? 0 : Math.min(t.ms, Math.max(0, t.heldNow - (t.heldAtStart ?? 0))),
  };
}

const whole = (n: number) => Math.round(n).toLocaleString("en-GB");

/**
 * The log line a slow request writes (AFK-7934): its route pattern and request id, never its path, and its time by stage and by what it waited on.
 * Where the read named its parts (`timePart`, AFK-11001), they follow, as `partsWords` gives them.
 */
export function slowLookLine(r: {
  method: string;
  route: string;
  id: string | undefined;
  ms: number;
  status: number;
  split: SlowSplit;
  stages: SlowStages;
  statements: number;
  parts?: ReadonlyMap<string, PartTime>;
  keeps?: ReadonlyMap<string, KeptWaitTime>;
}): string {
  const { split: w, stages: st } = r;
  const parts = r.parts && r.parts.size > 0 ? `; parts: ${partsWords(r.parts)}` : "";
  const keeps = r.keeps && r.keeps.size > 0 ? `; keeps: ${keepsWords(r.keeps)}` : "";
  return (
    `slow look ${r.method} ${r.route} ${r.status} in ${whole(r.ms)} ms, request ${r.id ?? "unknown"}: ` +
    `proxy ${whole(st.proxy)} (keys ${whole(st.keys)}), render ${whole(st.render)} (kept ${whole(st.kept)}), answer ${whole(st.answer)}; ` +
    `thread held ${whole(st.held)}; store: wait ${whole(w.wait)}, turn ${whole(w.turn)}, query ${whole(w.query)} over ${r.statements} statements, other ${whole(w.other)}` +
    parts +
    keeps
  );
}

/**
 * A look's waits on kept readings as a log line gives them (AFK-13204),
 * longest first: the reading's kind and why it had nothing fresh, then
 * `cold` where it had nothing at all, `joined` where the look joined a read
 * another began, `behind` where a read behind the look waited, and how
 * many such waits there were with the longest.
 */
export function keepsWords(keeps: ReadonlyMap<string, KeptWaitTime>): string {
  return [...keeps.values()]
    .sort((a, b) => b.ms - a.ms)
    .map((k) => `${k.kind} ${k.why}${k.cold ? " cold" : ""}${k.joined ? " joined" : ""}${k.behind ? " behind" : ""} ${k.count}× longest ${whole(k.ms)} ms`)
    .join(", ");
}

/**
 * A read's parts as a log line gives them (AFK-11001), in the order they
 * started: each one's wall time, then its own statements, their summed time
 * in flight and how many waited, for a connection or behind the look's own
 * on one; `running` for a part with no answer yet.
 */
export function partsWords(parts: ReadonlyMap<string, PartTime>): string {
  return [...parts]
    .map(
      ([name, p]) =>
        `${name} ${Number.isNaN(p.ms) ? "running" : `${whole(p.ms)} ms`} (${p.statements} statement${p.statements === 1 ? "" : "s"}, ${whole(p.queryMs)} ms in flight, ${p.behind} behind)`,
    )
    .join(", ");
}

/** The tally of a key, made empty where there is none yet. */
function rowOf(key: TallyKey, started: number): RouteTally {
  const tallies = timings().tallies;
  const k = keyOf(key);
  let t = tallies.get(k);
  if (!t) {
    t = {
      ...key,
      prefetch: key.prefetch === true,
      automated: key.automated === true,
      refetch: key.refetch === true,
      started: new Date(started).toISOString(),
      requests: 0,
      errors: 0,
      timed: 0,
      histogram: new Array<number>(BUCKETS).fill(0),
      noted: 0,
      counted: 0,
      statements: 0,
      statementsMax: 0,
      bytes: 0,
      bytesMax: 0,
      slow: 0,
      slowWait: 0,
      slowTurn: 0,
      slowQuery: 0,
      slowOther: 0,
      slowProxy: 0,
      slowKeys: 0,
      slowKept: 0,
      slowRender: 0,
      slowAnswer: 0,
      slowHeld: 0,
      processes: 0,
      processesMax: 0,
      processesBehind: 0,
      storeWait: 0,
      storeTurn: 0,
      storeQuery: 0,
    };
    tallies.set(k, t);
  }
  return t;
}

/**
 * The bounds, in ms, of the latency histogram the health metrics send
 * (AFK-2223): a dozen buckets a collector forwards as they are, where the
 * reading's 80 are for the register's judging.
 */
export const RUNNING_BOUNDS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000] as const;

/**
 * A route's running totals since this process started (AFK-2223): what the
 * health metrics send as cumulative counts, beside the hourly tallies the
 * flush hands to the store and forgets. Every request is counted, by
 * outcome; the latency histogram and the slow split take the requests the
 * readings judge, a person's own, timed, outside warm-up, prefetches and refetches.
 */
export interface RouteRunning {
  method: string;
  route: string;
  requests: number;
  errors: number;
  /** One count per bound in `RUNNING_BOUNDS_MS`, and one past the last. */
  buckets: number[];
  timed: number;
  sumMs: number;
  slowWait: number;
  slowTurn: number;
  slowQuery: number;
  slowOther: number;
}

function runningOf(method: string, route: string): RouteRunning {
  const running = (timings().running ??= new Map());
  const k = `${method}\u0000${route}`;
  let r = running.get(k);
  if (!r) {
    r = { method, route, requests: 0, errors: 0, buckets: new Array<number>(RUNNING_BOUNDS_MS.length + 1).fill(0), timed: 0, sumMs: 0, slowWait: 0, slowTurn: 0, slowQuery: 0, slowOther: 0 };
    running.set(k, r);
  }
  return r;
}

/** Each route's running totals, copied: the health metrics' read, which forgets nothing. */
export function routeRunning(): RouteRunning[] {
  return [...(timings().running?.values() ?? [])].map((r) => ({ ...r, buckets: [...r.buckets] }));
}

/** One answered request, as route timings tally it. */
export interface Answered {
  method: string;
  route: string;
  status: number;
  /** It carried `RETRY_HEADER`, which makes a 503 no error. */
  retry?: boolean;
  /** It carried `FAILED_HEADER`, which makes any answer an error. */
  failed?: boolean;
  ms: number;
  timed: boolean;
  note: RequestNote | null;
  at: number;
  warm: boolean;
  prefetch?: boolean;
  /** It came from software (`isAutomated`), not a person's browser. */
  automated?: boolean;
  /** A person's tab fetching again an answer it already draws (`isRefetch`). */
  refetch?: boolean;
  /** Its time split, where it was timed and slower than its target. */
  split?: SlowSplit | null;
  /**
   * Its store's split, wherever its statements are kept: every answer but
   * an event stream's, a held one that ended among them (AFK-10953).
   */
  store?: SlowSplit | null;
  /** Its time split by stage, beside `split` (AFK-7934). */
  stages?: SlowStages | null;
}

/** One answered request, into its hour's tally, or its hour's warm-up, prefetch, software's or refetch tally. */
export function tally(
  r: Answered,
  version = runningVersion(),
  started = performance.timeOrigin,
): void {
  const t = rowOf({ version, method: r.method, route: r.route, hour: hourOf(r.at), warm: r.warm, prefetch: r.prefetch === true, automated: r.automated === true, refetch: r.refetch === true }, started);
  const error = countsAsError(r.status, r.retry === true, r.failed === true);
  t.requests++;
  if (error) t.errors++;
  tallyRunning(r, error);
  if (r.timed) {
    t.timed++;
    t.histogram[bucketOf(r.ms)]++;
  }
  if (r.note && (r.timed || r.store)) tallyNoted(t, r.note, r.store);
  if (r.timed && r.split) tallySlow(t, r.split, r.stages);
  if (r.note && r.note.bytes !== null) {
    t.counted++;
    t.bytes += r.note.bytes;
    t.bytesMax = Math.max(t.bytesMax, r.note.bytes);
  }
}

/** A request into its route's running totals, the health metrics' read: only a person's look past the warm-up is timed there. */
function tallyRunning(r: Answered, error: boolean): void {
  const run = runningOf(r.method, r.route);
  run.requests++;
  if (error) run.errors++;
  if (!r.timed || r.warm || r.prefetch || r.automated || r.refetch) return;
  run.timed++;
  run.sumMs += r.ms;
  const i = RUNNING_BOUNDS_MS.findIndex((b) => r.ms <= b);
  run.buckets[i === -1 ? RUNNING_BOUNDS_MS.length : i]++;
  if (!r.split) return;
  run.slowWait += r.split.wait;
  run.slowTurn += r.split.turn;
  run.slowQuery += r.split.query;
  run.slowOther += r.split.other;
}

/** A noted request's statements and processes into its tally, and the store's split where it kept one (AFK-10953). */
function tallyNoted(t: RouteTally, note: RequestNote, store: SlowSplit | null | undefined): void {
  t.noted = (t.noted ?? 0) + 1;
  t.statements += note.statements;
  t.statementsMax = Math.max(t.statementsMax, note.statements);
  const forked = note.processes ?? 0;
  t.processes = (t.processes ?? 0) + forked;
  t.processesMax = Math.max(t.processesMax ?? 0, forked);
  if (store) addStore(t, store.wait, store.turn, store.query);
}

/** A slow request's split, by what it waited on and by stage, into its tally (AFK-2213, AFK-7934). */
function tallySlow(t: RouteTally, split: SlowSplit, stages: SlowStages | null | undefined): void {
  t.slow = (t.slow ?? 0) + 1;
  t.slowWait = (t.slowWait ?? 0) + split.wait;
  t.slowTurn = (t.slowTurn ?? 0) + split.turn;
  t.slowQuery = (t.slowQuery ?? 0) + split.query;
  t.slowOther = (t.slowOther ?? 0) + split.other;
  if (!stages) return;
  t.slowProxy = (t.slowProxy ?? 0) + stages.proxy;
  t.slowKeys = (t.slowKeys ?? 0) + stages.keys;
  t.slowKept = (t.slowKept ?? 0) + stages.kept;
  t.slowRender = (t.slowRender ?? 0) + stages.render;
  t.slowAnswer = (t.slowAnswer ?? 0) + stages.answer;
  t.slowHeld = (t.slowHeld ?? 0) + stages.held;
}

/**
 * A process forked behind a request (AFK-2271), into the tally of the
 * hour it was forked in, under the request's route: the request may have
 * answered and been tallied already.
 */
export function tallyBehind(
  r: { method: string; route: string; prefetch?: boolean; automated?: boolean; refetch?: boolean; at: number },
  version = runningVersion(),
  started = performance.timeOrigin,
): void {
  const t = rowOf({ version, method: r.method, route: r.route, hour: hourOf(r.at), warm: inWarmUp(r.at, started), prefetch: r.prefetch === true, automated: r.automated === true, refetch: r.refetch === true }, started);
  t.processesBehind = (t.processesBehind ?? 0) + 1;
}

/** A process forked: the request's own, or one behind the request that began the work. */
function forked(): void {
  const behind = behindNote();
  if (behind) {
    behind.behind?.();
    return;
  }
  const note = requestNote();
  if (note) note.processes = (note.processes ?? 0) + 1;
}

/** Count each process forked in a request's context (AFK-2271), once per process. */
export function countForks(): void {
  const t = timings();
  if (t.forking) return;
  t.forking = true;
  subscribe("child_process", forked);
}

/** Everything tallied since the last call, handed over and forgotten. */
export function takeTallies(): RouteTally[] {
  const tallies = timings().tallies;
  const out = [...tallies.values()];
  tallies.clear();
  return out;
}

/** What a request is as a reading: its method and route, or null where it is kept as none. */
export function readingKey(method: string | undefined, url: string | undefined): { method: string; route: string } | null {
  const m = (method ?? "GET").toUpperCase();
  if (m === "OPTIONS") return null;
  const path = (url ?? "/").split("?")[0];
  if (path.startsWith("/_next/")) return null;
  const route = routePattern(path);
  return route ? { method: m === "HEAD" ? "GET" : m, route } : null;
}

/** An incoming id afk adopts (AFK-2224): the door's, where Envoy set one, so its access log and afk's lines share it. */
const REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

/** The id a request's log lines and response carry: a well-formed incoming `x-request-id`, else a fresh one. */
export function requestId(incoming: string | string[] | undefined): string {
  return typeof incoming === "string" && REQUEST_ID.test(incoming) ? incoming : randomUUID();
}

/** Time one request on its way through `serve`, which hands it to the app. */
export function timeRequest(req: IncomingMessage, res: ServerResponse, serve: () => boolean): boolean {
  const key = readingKey(req.method, req.url);
  if (!key) return serve();
  const prefetch = isPrefetch(req.headers);
  const automated = !heldRoute(key.route) && isAutomated(req.headers["user-agent"]);
  // A prefetch's or software's mark comes first: each is kept in a table of its own.
  const refetch = !prefetch && !automated && isRefetch(req.headers);
  const started = performance.now();
  const heldAtStart = threadHeld();
  const note: RequestNote = {
    id: requestId(req.headers["x-request-id"]),
    route: `${key.method} ${key.route}`,
    source: heldRoute(key.route) || automated ? "line" : "person",
    statements: 0,
    bytes: null,
  };
  res.setHeader("x-request-id", note.id!);
  note.behind = () => tallyBehind({ ...key, prefetch, automated, refetch, at: Date.now() });
  // When the answer's first byte goes (AFK-7934): Node writes every head through `writeHead`, an implicit one too.
  let headAt: number | null = null;
  let heldAtHead: number | null = null;
  const writeHead = res.writeHead;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    if (headAt === null) {
      headAt = performance.now();
      heldAtHead = threadHeld();
    }
    return (writeHead as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as typeof res.writeHead;
  res.once("finish", function answered() {
    const at = Date.now();
    // A stored file is timed to its head, and the thread held over the same span (AFK-7575).
    const toHead = headAt !== null && res.getHeader(STORED_FILE_HEADER) !== undefined;
    const ms = (toHead ? headAt! : performance.now()) - started;
    const contentType = String(res.getHeader("content-type") ?? "");
    const timed = !heldOpen(key.route, contentType);
    // A held answer that ended keeps its statements and the store's split too (AFK-10953); an event stream's run for its whole life.
    const store = streamed(contentType) ? null : splitTime(note, ms);
    const split = timed && ms > slowAfter(key.method) ? store : null;
    const stages = split ? stagesOf(note, { started, headAt, ms, heldAtStart, heldNow: toHead ? heldAtHead : threadHeld(at) }) : null;
    // A person's own, as the readings judge: software's and prefetches would bury them.
    if (split && stages && !prefetch && !automated) {
      log.info("route-timings", slowLookLine({ ...key, id: note.id, ms, status: res.statusCode, split, stages, statements: note.statements, parts: note.parts, keeps: note.keeps }));
      // A person's look held for most of its time may be a spell of short holds, which the thread's shares name (AFK-9105).
      noteHeldLook(at, ms, stages.held);
    }
    tally({
      ...key,
      status: res.statusCode,
      retry: res.getHeader(RETRY_HEADER) !== undefined,
      failed: res.getHeader(FAILED_HEADER) !== undefined,
      ms,
      timed,
      note,
      at,
      warm: inWarmUp(at),
      prefetch,
      automated,
      refetch,
      split,
      stages,
      store,
    });
  });
  return withRequestNote(note, serve);
}

/** The port the board answers on, as Next's standalone server takes it. */
function boardPort(): number {
  return Number(process.env.PORT || 3000);
}

/** Hook the board's server, once per process. */
export function startRouteTimings(): void {
  const t = timings();
  if (t.hooked) return;
  t.hooked = true;
  countForks();
  const emit = http.Server.prototype.emit as (this: http.Server, event: string | symbol, ...args: unknown[]) => boolean;
  const boards = new WeakMap<http.Server, boolean>();
  const isBoard = (server: http.Server): boolean => {
    let known = boards.get(server);
    if (known === undefined) {
      const address = server.address();
      known = typeof address === "object" && address !== null && address.port === boardPort();
      // Only once it listens: a server not yet bound has no port to judge by.
      if (address) boards.set(server, known);
    }
    return known;
  };
  http.Server.prototype.emit = function (this: http.Server, event: string | symbol, ...args: unknown[]): boolean {
    if (event !== "request" || !isBoard(this)) return emit.call(this, event, ...args);
    const [req, res] = args as [IncomingMessage, ServerResponse];
    // What reaches the board, for a stopping leader's drain (AFK-8527): a stream or a long poll isn't waited for.
    res.once("close", arrived(() => heldOpen(readingKey(req.method, req.url)?.route ?? "", String(res.getHeader("content-type") ?? ""))));
    return timeRequest(req, res, () => emit.call(this, event, ...args));
  } as typeof http.Server.prototype.emit;
}

/** The product the board's routes are read for: afk's own (`isPlatformProduct`), active. */
export function afkOf(products: Product[]): Product | null {
  return products.find((p) => isPlatformProduct(p) && p.status === "active") ?? null;
}

/* ---------------------------------------------------------------------------
 * The flush.
 * ------------------------------------------------------------------------- */

/** How often a minute's tallies go to the store. */
export const FLUSH_MS = 60_000;

/**
 * The flush clock: started from `instrumentation.ts` before a hub's lease,
 * as the stall log is, since a standby serves requests too. A flush that
 * fails puts its tallies back, to go with the next.
 */
export const routeTimingsClock: ClockSpec = {
  name: "route timings flush",
  everyMs: FLUSH_MS,
  first: FLUSH_MS,
  tick: async () => {
    const tallies = takeTallies();
    if (tallies.length === 0) return;
    const { addRouteTallies } = await import("./store/bound/route-readings");
    try {
      await addRouteTallies(tallies);
    } catch (e) {
      for (const t of tallies) putBack(t);
      throw e;
    }
  },
};

/** A tally the store refused, back into memory beside whatever came since. */
function putBack(t: RouteTally): void {
  const key = keyOf(t);
  const tallies = timings().tallies;
  const now = tallies.get(key);
  if (!now) {
    tallies.set(key, t);
    return;
  }
  if (t.started && (!now.started || t.started < now.started)) now.started = t.started;
  now.requests += t.requests;
  now.errors += t.errors;
  now.timed += t.timed;
  t.histogram.forEach((n, i) => (now.histogram[i] += n));
  now.noted = (now.noted ?? 0) + (t.noted ?? 0);
  now.counted += t.counted;
  now.statements += t.statements;
  now.statementsMax = Math.max(now.statementsMax, t.statementsMax);
  now.bytes += t.bytes;
  now.bytesMax = Math.max(now.bytesMax, t.bytesMax);
  now.slow = (now.slow ?? 0) + (t.slow ?? 0);
  now.slowWait = (now.slowWait ?? 0) + (t.slowWait ?? 0);
  now.slowTurn = (now.slowTurn ?? 0) + (t.slowTurn ?? 0);
  now.slowQuery = (now.slowQuery ?? 0) + (t.slowQuery ?? 0);
  now.slowOther = (now.slowOther ?? 0) + (t.slowOther ?? 0);
  now.slowProxy = (now.slowProxy ?? 0) + (t.slowProxy ?? 0);
  now.slowKeys = (now.slowKeys ?? 0) + (t.slowKeys ?? 0);
  now.slowKept = (now.slowKept ?? 0) + (t.slowKept ?? 0);
  now.slowRender = (now.slowRender ?? 0) + (t.slowRender ?? 0);
  now.slowAnswer = (now.slowAnswer ?? 0) + (t.slowAnswer ?? 0);
  now.slowHeld = (now.slowHeld ?? 0) + (t.slowHeld ?? 0);
  now.processes = (now.processes ?? 0) + (t.processes ?? 0);
  now.processesMax = Math.max(now.processesMax ?? 0, t.processesMax ?? 0);
  now.processesBehind = (now.processesBehind ?? 0) + (t.processesBehind ?? 0);
  addStore(now, t.storeWait, t.storeTurn, t.storeQuery);
}

/** The store's split of a noted request, or of a tally put back, added into a tally (AFK-10953). */
function addStore(t: RouteTally, wait: number | null | undefined, turn: number | null | undefined, query: number | null | undefined): void {
  t.storeWait = (t.storeWait ?? 0) + (wait ?? 0);
  t.storeTurn = (t.storeTurn ?? 0) + (turn ?? 0);
  t.storeQuery = (t.storeQuery ?? 0) + (query ?? 0);
}
