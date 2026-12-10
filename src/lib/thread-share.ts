/**
 * What held the server's thread through a spell of short holds (AFK-9105).
 * People's looks on a hub's leader were held for most of their time in
 * spells of a minute or more, every hold under the stall log's 500 ms, so
 * the stall log named no clock and opened no profile (AFK-6912), and the
 * read memo counts computations, not the thread time they take. Nothing
 * said how much of a spell was people's refetches, the line's posts, a
 * clock or collections.
 *
 * **The trigger.** Route timings tell this of every slow look of a person's
 * (`noteHeldLook`, from `timeRequest`): only a slow look has its `held`
 * worked out, past Q1 or Q2, and every spell AFK-9105 read was past Q1. A
 * look held for half its time or more is a held look, and `SPELL_LOOKS` of
 * them within `SPELL_MS` open a window of `WINDOW_MS`, at most once in
 * `EVERY_MS`, and never while the stall profile's window is open, whose
 * sampler would be in every resume. Once in ten minutes is per process: a
 * restart forgets it, as it forgets the stall profile's.
 *
 * **The window.** V8's promise hooks, as `clock.ts` installs them, are on
 * only while it is open, and time each resume (an `await` coming back) to
 * whichever is innermost of: the memoised read it computes (the shared
 * read's note, `sharedRead`), the clock whose tick it is part of
 * (`tickingNow`), and the route of the request it serves (`note.route`), or
 * `other resumes` for none of them. A memo read inside a clock's tick is
 * the read's; a tick inside another (`carryingActs`) is the innermost
 * clock's; work a tick started and left behind is no clock's once the tick
 * has settled, so the request it serves, if any, or `other resumes`. Work
 * that outlives whatever started it runs under a holder of its own
 * (`asHolder`), such as a session's pump (`session <job>`, AFK-12766), which
 * a runner's hello, a person's press or a clock's tick starts: a resume's
 * context is the one its `await` was written in, so without one the pump's
 * every resume was the starter's. A holder is inner to a clock and a route,
 * and a memo read inside it is the read's. Each
 * name's time is summed as it comes, with no list kept, bar the resumes of
 * `SPAN_MS` or more, at most `MAX_SPANS`, which collections are taken out
 * of. At the end it writes one `[afk] thread-share:` line:
 *
 * - the thread busy over the window, `performance.eventLoopUtilization()`'s
 *   active time;
 * - each name's time and share of that busy time, the most first, with the
 *   collections that fell inside its long resumes taken out;
 * - collections apart (`stall-gc.ts`), read after a `setImmediate`, since
 *   Node hands a collection's entry over only once the loop has turned;
 * - the hooks' own time, measured around each call;
 * - and what is left, `untimed callbacks`: a timer's or a socket's callback
 *   is no resume, such as postgres.js parsing rows, so it is busy time no
 *   name holds, and the collections no long resume held are taken out of it.
 *
 * **On CPU** (AFK-11714). A resume's time is the wall clock's, so it counts
 * the time the kernel had the thread off its CPU as the name's: a runner's
 * call cost the hub's leader four to six times what it cost a build on
 * a Do's pod, and nothing said whether the leader's code was slower or
 * the leader was waiting for a CPU. So the line also gives the thread's own
 * CPU time over the window (`process.threadCpuUsage()`, read at its open and
 * close), what the server's container waited for CPU, off its cgroup
 * (`readCgroupCpuWaits`, as a runner reads its pod's), and what the node's
 * tasks waited, off `/proc/pressure/cpu`, which is the host's in a
 * container: each left out where it can't be read, as off Linux. Busy time
 * well past the CPU time is time the thread was off its CPU. Only the window
 * reads them, and a hook only for a request's parts, below: reading the CPU
 * time in each hook took the hooks' own time from about 0.08 to 0.4 µs a
 * resume.
 *
 * **A request's parts** (AFK-13770). A runner's outbox post cost the hub's
 * leader about 12 ms of thread where a Do's pod measured under 1 ms, and the
 * route's one name couldn't say which of its work that was. So a request's
 * code can mark its parts (`threadPart`, and `threadPartNow` for synchronous
 * work, timed in place and taken out of the resume around it): each resume
 * of the request inside a part, and of work the part starts, is timed to it,
 * with the thread's own CPU time read at the resume's ends, so a part's
 * figure on a starved server is still its own. A resume of work a part
 * started, once the part has settled, is named apart (`<part> later`), so
 * a listener's work a fan-out woke never reads as the fan-out's. The line
 * gives each such route's parts after the names, over the requests that ran
 * one, with what no part held as the rest. Runners' outbox posts reach only
 * the serving leader and come every few seconds, so a post also opens a
 * window where the process has gone `UNASKED_EVERY_MS` without one
 * (`noteRunnerPost`): a spell of held looks came about once in two days
 * from 8 to 10 Dec 2026, and every install took the log with it.
 *
 * **Beyond the thread** (AFK-13692). The thread's CPU time and the
 * container's waits said the thread was starved, not by whom. So the line
 * ends with what the whole container spent over the window, by part
 * (`container-cpu.ts`): the main thread, the server's other threads, each
 * child by its command and starter, and what the cgroup counts beyond them.
 * It runs from the reading before the window opened to one taken as it
 * closes, read every second between them (`holdFast`).
 *
 * State on `globalThis`, as the clocks' hook is (Verification standard
 * 2.15): route timings run in instrumentation's bundle and in a route's.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { promiseHooks } from "node:v8";
import { tickingNow } from "./clock";
import { holdFast, markAtOrBefore, markContainer } from "./container-cpu";
import { containerSpent, containerWords, type ContainerSpent, type Mark } from "./container-tracker";
import { log } from "./log";
import type { CpuWaitReading } from "./domain/resource-use";
import { readCgroupCpuWaits, readNodeCpuSome } from "./pod-peaks";
import { markNote, requestNote } from "./request-note";
import { collectionsAcross, gcWithin } from "./stall-gc";
import { profiling } from "./stall-profile";

/** How many held looks within `SPELL_MS` make a spell. */
export const SPELL_LOOKS = 3;
export const SPELL_MS = 60_000;
/** How long a window times the thread. */
export const WINDOW_MS = 60_000;
/** At most one window in this long, per process. */
export const EVERY_MS = 600_000;
/** A resume this long is kept as a span, so collections inside it can be taken out of its name. */
export const SPAN_MS = 2;
/** How many such spans a window keeps, at most: the rest count without their collections taken out. */
export const MAX_SPANS = 5_000;
/** A runner's outbox post opens a window where none has opened for this long (AFK-13770). */
export const UNASKED_EVERY_MS = 6 * 3_600_000;
/** How many names the line gives, the most first; the rest are summed. */
const NAMED = 12;

interface Span {
  name: string;
  /** The request's part it was, where it was one. */
  part?: string;
  from: number;
  to: number;
}

/** What one part of a route's requests held, summed over a window. */
interface PartSum {
  ms: number;
  cpuMs: number;
}

/** The resume running now, and where it is a request's part, which and the thread's CPU time as it began. */
interface Current {
  name: string;
  since: number;
  part?: string;
  cpuFrom?: number;
}

/** What the server's container and its node had waited for CPU, in microseconds, as their counters hold it: null where unread. */
interface CpuWaits {
  own: CpuWaitReading | null;
  node: number | null;
}

interface Window {
  /** On `Date.now()`'s clock. */
  from: number;
  elu: ReturnType<typeof performance.eventLoopUtilization>;
  byName: Map<string, number>;
  spans: Span[];
  hooksMs: number;
  /** The thread's CPU time at the window's open, in ms. */
  cpuFrom: number;
  waitsFrom: CpuWaits;
  /** The container's CPU reading as the window opened, null where none reads. */
  cpuMark: Mark | null;
  current: Current | null;
  /** By route, each part's time and CPU time (AFK-13770). */
  parts: Map<string, Map<string, PartSum>>;
  /** By route, how many requests ran a part in the window. */
  parted: Map<string, number>;
  /** The requests already counted in `parted`. */
  partedSeen: WeakSet<object>;
  /** Takes the hooks off, and the window's end off the timers. */
  stop: () => void;
}

interface State {
  /** When the held looks of the last `SPELL_MS` ended, oldest first. */
  looks: number[];
  /** When the last window opened. */
  openedAt: number | null;
  window: Window | null;
  /** When this state was made, as good as when the process began: a runner's post opens no window until `UNASKED_EVERY_MS` after it. */
  bornAt: number;
}

const g = globalThis as unknown as { __afkThreadShareV1?: State; __afkThreadHolderV1?: AsyncLocalStorage<string>; __afkThreadPartV1?: AsyncLocalStorage<Part> };
const state = (): State => (g.__afkThreadShareV1 ??= { looks: [], openedAt: null, window: null, bornAt: Date.now() });
const holders = (g.__afkThreadHolderV1 ??= new AsyncLocalStorage<string>());
/** The part of a request running now (AFK-13770). */
const parts = (g.__afkThreadPartV1 ??= new AsyncLocalStorage<Part>());

/** A part of a request's work (AFK-13770): settled once the work it was given has. */
interface Part {
  name: string;
  settled: boolean;
}

/** Run `fn` under a holder named `name`, which every resume of the work it starts is timed to, whatever started it, bar a memoised read inside it (AFK-12766). */
export function asHolder<T>(name: string, fn: () => T): T {
  return holders.run(name, fn);
}

/** The wall clock in ms, to a fraction, on `Date.now()`'s clock: what collections are kept on. */
const wallNow = () => performance.timeOrigin + performance.now();

/** Who the code resuming now is for, innermost first: a memoised read, a holder of its own, a clock's tick, a request's route and the tool it calls. */
export function holderNow(): string {
  const read = markNote()?.read;
  if (read) return `read ${read}`;
  const holder = holders.getStore();
  if (holder) return holder;
  const tick = tickingNow();
  if (tick) return `clock ${tick.clock}`;
  const note = requestNote();
  if (!note?.route) return "other resumes";
  return note.tool ? `${note.route} ${note.tool}` : note.route;
}

/**
 * The part of the request a resume now is for, where it is the request's
 * own and inside one (AFK-13770): `name` is `holderNow()`'s, so a read, a
 * holder or a clock inside the request has none. A part that has settled
 * names the work it left behind `<part> later`.
 */
function partNow(name: string): string | undefined {
  const part = parts.getStore();
  if (!part || name !== routeName(requestNote())) return undefined;
  return part.settled ? `${part.name} later` : part.name;
}

/** The name a request's own resumes take, as `holderNow` gives it. */
const routeName = (note: ReturnType<typeof requestNote>) => (note?.route ? (note.tool ? `${note.route} ${note.tool}` : note.route) : undefined);

/**
 * Run `work` as the part `name` of the request being served (AFK-13770):
 * while a window is open, each resume of the request inside it, and of
 * what it starts, is timed to the part, with its CPU time. Outside a
 * request it marks nothing that is read.
 */
export async function threadPart<T>(name: string, work: () => Promise<T>): Promise<T> {
  const part: Part = { name, settled: false };
  countParted();
  try {
    return await parts.run(part, work);
  } finally {
    part.settled = true;
  }
}

/**
 * Run `fn`, synchronous work inside a resume of a request's part, as a part
 * of its own (AFK-13770), timed in place: its time and CPU time are taken
 * out of the part around it, and what it starts is the new part's.
 */
export function threadPartNow<T>(name: string, fn: () => T): T {
  const part: Part = { name, settled: false };
  const open = partResume();
  if (!open) {
    try {
      return parts.run(part, fn);
    } finally {
      part.settled = true;
    }
  }
  const { w, around } = open;
  countParted();
  endResume(w, wallNow());
  w.current = { name: around.name, part: name, cpuFrom: threadCpu(), since: wallNow() };
  try {
    return parts.run(part, fn);
  } finally {
    part.settled = true;
    endResume(w, wallNow());
    w.current = { name: around.name, part: around.part, cpuFrom: threadCpu(), since: wallNow() };
  }
}

/** The open window and its resume now, where that resume is a request's part: what `threadPartNow` splits. */
function partResume(): { w: Window; around: Current & { part: string } } | null {
  const w = state().window;
  const around = w?.current;
  if (around?.part === undefined) return null;
  return { w: w!, around: around as Current & { part: string } };
}

/** Count the request being served once among its route's requests that ran a part, while a window is open. */
function countParted(): void {
  const w = state().window;
  if (!w) return;
  const note = requestNote();
  const route = routeName(note);
  if (!route || w.partedSeen.has(note!)) return;
  w.partedSeen.add(note!);
  w.parted.set(route, (w.parted.get(route) ?? 0) + 1);
}

/**
 * A runner's outbox post arrived at `at` (AFK-13770): where no window has
 * opened in this process for `UNASKED_EVERY_MS`, nor the stall profile's
 * is open, it opens one, so the leader's posts are read at least that
 * often whether or not people's looks are held.
 */
export function noteRunnerPost(at = Date.now()): void {
  const s = state();
  if (s.window || profiling()) return;
  const last = s.openedAt ?? s.bornAt;
  if (at - last < UNASKED_EVERY_MS) return;
  openWindow(at, `no window for ${UNASKED_EVERY_MS / 3_600_000} h, and a runner's outbox post came`);
}

/**
 * A person's slow look ended at `at`, `ms` long, its thread held `held` of
 * it: where it was held for half its time or more, the spell it makes may
 * open a window.
 */
export function noteHeldLook(at: number, ms: number, held: number): void {
  if (held * 2 < ms) return;
  const s = state();
  s.looks = [...s.looks.filter((t) => at - t < SPELL_MS), at].slice(-SPELL_LOOKS);
  if (s.looks.length < SPELL_LOOKS || s.window || profiling()) return;
  if (s.openedAt !== null && at - s.openedAt < EVERY_MS) return;
  openWindow(at, `${SPELL_LOOKS} people's looks held for half their time within ${SPELL_MS / 1000} s`);
}

/** Whether a window is open: read by `promote-profile.ts`, which starts no profile beside one (AFK-13771), and by tests. */
export function sharing(): boolean {
  return state().window !== null;
}

/** The thread's own CPU time, user and system, in ms: Node 23.9's `threadCpuUsage`, which @types/node doesn't declare yet. */
const threadCpu = () => {
  const u = (process as NodeJS.Process & { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage();
  return (u.user + u.system) / 1000;
};

const cpuWaitsNow = (): CpuWaits => ({ own: readCgroupCpuWaits(), node: readNodeCpuSome() });

function endResume(w: Window, now: number): void {
  const c = w.current;
  if (!c) return;
  w.current = null;
  const ms = now - c.since;
  w.byName.set(c.name, (w.byName.get(c.name) ?? 0) + ms);
  if (c.part !== undefined) addToPart(w, c as Current & { part: string }, ms);
  if (ms >= SPAN_MS && w.spans.length < MAX_SPANS) w.spans.push({ name: c.name, part: c.part, from: c.since, to: now });
}

/** A resume of a request's part, ended now after `ms`: its time, and its CPU time since it began, added to the part's. */
function addToPart(w: Window, c: Current & { part: string }, ms: number): void {
  const byPart = w.parts.get(c.name) ?? new Map<string, PartSum>();
  w.parts.set(c.name, byPart);
  const sum = byPart.get(c.part) ?? { ms: 0, cpuMs: 0 };
  byPart.set(c.part, { ms: sum.ms + ms, cpuMs: sum.cpuMs + Math.max(0, threadCpu() - (c.cpuFrom ?? threadCpu())) });
}

function openWindow(at: number, why: string): void {
  const s = state();
  s.openedAt = at;
  const w: Window = {
    from: Date.now(),
    elu: performance.eventLoopUtilization(),
    byName: new Map(),
    spans: [],
    hooksMs: 0,
    cpuFrom: threadCpu(),
    waitsFrom: cpuWaitsNow(),
    cpuMark: markAtOrBefore(Date.now()),
    current: null,
    parts: new Map(),
    parted: new Map(),
    partedSeen: new WeakSet(),
    stop: () => {},
  };
  const before = () => {
    const t0 = wallNow();
    endResume(w, t0);
    const name = holderNow();
    const part = partNow(name);
    w.current = part === undefined ? { name, since: wallNow() } : { name, part, cpuFrom: threadCpu(), since: wallNow() };
    w.hooksMs += w.current.since - t0;
  };
  const after = () => {
    const t0 = wallNow();
    endResume(w, t0);
    w.hooksMs += wallNow() - t0;
  };
  const stops = [promiseHooks.onBefore(before), promiseHooks.onAfter(after)];
  // Armed inside the request whose look opened the window, and runs in its
  // context, but closeWindow reads no request note, clock or read: only the
  // window's own sums (Verification standard 2.44).
  const end = setTimeout(() => void closeWindow(), WINDOW_MS);
  end.unref?.();
  holdFast(true);
  w.stop = () => {
    stops.forEach((stop) => stop());
    clearTimeout(end);
    holdFast(false);
  };
  s.window = w;
  log.info("thread-share", `${why}: timing the thread for ${WINDOW_MS / 1000} s`);
}

/** What a window found, as its line says it. */
export interface ThreadShare {
  from: number;
  to: number;
  busyMs: number;
  /** The thread's own CPU time over the window, collections included. */
  cpuMs: number;
  names: { name: string; ms: number }[];
  gcMs: number;
  hooksMs: number;
  untimedMs: number;
  /** What the server's container and its node waited for CPU over the window, in ms, each where both ends could be read. */
  waits: { throttledMs?: number; someMs?: number; fullMs?: number; nodeSomeMs?: number };
  /** What the whole container spent over the window, by part, where its `/proc` reads. */
  cpu?: ContainerSpent | null;
  /** Each route whose requests ran parts (AFK-13770): how many did, and each part's time and CPU time, the most first, collections out. */
  routeParts?: RouteParts[];
}

/** One route's requests by part over a window (AFK-13770). */
export interface RouteParts {
  route: string;
  /** Its requests that ran a part. */
  requests: number;
  parts: { name: string; ms: number; cpuMs: number }[];
  /** What none of its parts held of the route's time. */
  restMs: number;
}

/**
 * End the open window now: its hooks come off at once, and its line is
 * written once the loop has turned, when the window's collections are in.
 * Answers what the line says, or null where no window was open.
 */
export function closeWindow(): Promise<ThreadShare | null> {
  const s = state();
  const w = s.window;
  if (!w) return Promise.resolve(null);
  w.stop();
  const cpuTo = threadCpu();
  endResume(w, wallNow());
  s.window = null;
  const to = Date.now();
  const busyMs = performance.eventLoopUtilization(w.elu).active;
  const cpuMs = Math.max(0, cpuTo - w.cpuFrom);
  const waits = waitsOver(w.waitsFrom, cpuWaitsNow());
  return new Promise((resolve) => {
    setImmediate(() => {
      void markContainer().then((cpuTo) => {
        try {
          const share = shareOf(w, { to, busyMs, cpuMs, waits });
          share.cpu = w.cpuMark && cpuTo && cpuTo.at > w.cpuMark.at ? containerSpent(w.cpuMark, cpuTo) : null;
          log.info("thread-share", threadShareLine(share));
          resolve(share);
        } catch (e) {
          log.error("thread-share", "the thread's shares could not be read", e);
          resolve(null);
        }
      });
    });
  });
}

/** Each counter's rise over the window in ms, where both ends read it and it never went back, as a restarted container's would. */
function waitsOver(from: CpuWaits, to: CpuWaits): ThreadShare["waits"] {
  const rise = (a: number | null | undefined, b: number | null | undefined) => (a == null || b == null || b < a ? undefined : (b - a) / 1000);
  const waits = {
    someMs: rise(from.own?.cpuSomeS, to.own?.cpuSomeS),
    fullMs: rise(from.own?.cpuFullS, to.own?.cpuFullS),
    throttledMs: rise(from.own?.throttledS, to.own?.throttledS),
    nodeSomeMs: rise(from.node, to.node),
  };
  return Object.fromEntries(Object.entries(waits).filter(([, ms]) => ms !== undefined));
}

function shareOf(w: Window, { to, busyMs, cpuMs, waits }: Pick<ThreadShare, "to" | "busyMs" | "cpuMs" | "waits">): ThreadShare {
  const collections = collectionsAcross(w.from, to);
  const gcMs = gcWithin(collections, w.from, to).ms;
  // The collections inside each name's long resumes are the collections', not the name's.
  const inside = new Map<string, number>();
  for (const span of w.spans) {
    const ms = gcWithin(collections, span.from, span.to).ms;
    if (ms > 0) inside.set(span.name, (inside.get(span.name) ?? 0) + ms);
  }
  const names = [...w.byName]
    .map(([name, ms]) => ({ name, ms: Math.max(0, ms - (inside.get(name) ?? 0)) }))
    .sort((a, b) => b.ms - a.ms);
  const named = names.reduce((sum, n) => sum + n.ms, 0);
  const untimedMs = Math.max(0, busyMs - named - gcMs - w.hooksMs);
  const share: ThreadShare = { from: w.from, to, busyMs, cpuMs, names, gcMs, hooksMs: w.hooksMs, untimedMs, waits };
  if (w.parts.size > 0) share.routeParts = routePartsOf(w, collections, names);
  return share;
}

/** Each route's parts, the collections inside their long resumes taken out as they are of the route's name. */
function routePartsOf(w: Window, collections: ReturnType<typeof collectionsAcross>, names: ThreadShare["names"]): RouteParts[] {
  const inside = new Map<string, number>();
  for (const span of w.spans) {
    if (span.part === undefined) continue;
    const ms = gcWithin(collections, span.from, span.to).ms;
    const key = `${span.name}\u0000${span.part}`;
    if (ms > 0) inside.set(key, (inside.get(key) ?? 0) + ms);
  }
  return [...w.parts].map(([route, byPart]) => {
    const parts = [...byPart]
      .map(([name, sum]) => ({ name, ms: Math.max(0, sum.ms - (inside.get(`${route}\u0000${name}`) ?? 0)), cpuMs: sum.cpuMs }))
      .sort((a, b) => b.ms - a.ms);
    const routeMs = names.find((n) => n.name === route)?.ms ?? 0;
    return { route, requests: w.parted.get(route) ?? 0, parts, restMs: Math.max(0, routeMs - parts.reduce((sum, p) => sum + p.ms, 0)) };
  });
}

const whole = (n: number) => Math.round(n).toLocaleString("en-GB");
const share = (ms: number, of: number) => (of > 0 ? `${Math.round((ms / of) * 100)}%` : "0%");

/**
 * The line a window writes: the thread busy over it and its CPU time, then each name, collections, the hooks
 * and the untimed rest, by share of busy, then what the server's container and its node waited for CPU,
 * then what the container spent beyond the thread.
 */
export function threadShareLine(r: ThreadShare): string {
  const part = (name: string, ms: number) => `${name} ${whole(ms)} ms (${share(ms, r.busyMs)})`;
  const shown = r.names.slice(0, NAMED).map((n) => part(n.name, n.ms));
  const rest = r.names.slice(NAMED);
  if (rest.length > 0) shown.push(part(`${rest.length} more`, rest.reduce((sum, n) => sum + n.ms, 0)));
  const w = r.waits;
  const own = [
    w.someMs === undefined ? null : `${whole(w.someMs)} ms with some of it waiting`,
    w.fullMs === undefined ? null : `${whole(w.fullMs)} ms with all of it waiting`,
    w.throttledMs === undefined ? null : `${whole(w.throttledMs)} ms throttled`,
  ].filter((p): p is string => p !== null);
  const waits = [
    own.length === 0 ? null : `the server's container waited for CPU ${own.join(", ")}`,
    w.nodeSomeMs === undefined ? null : `the node's tasks waited for CPU ${whole(w.nodeSomeMs)} ms`,
  ].filter((p): p is string => p !== null);
  return (
    `${new Date(r.from).toISOString()} for ${whole((r.to - r.from) / 1000)} s, thread busy ${whole(r.busyMs)} ms (${share(r.busyMs, r.to - r.from)}), ${whole(r.cpuMs)} ms on CPU: ` +
    [...shown, part("collections", r.gcMs), part("untimed callbacks", r.untimedMs), part("the hooks", r.hooksMs)].join(", ") +
    partsTail(r.routeParts) +
    (waits.length === 0 ? "" : `; ${waits.join("; ")}`) +
    cpuTail(r.cpu)
  );
}

/** Each route's requests by part, where any ran one, each after a `; ` (AFK-13770). */
const partsTail = (routeParts: RouteParts[] | undefined) => (routeParts ?? []).map((p) => `; ${routePartsWords(p)}`).join("");

/** A route's requests by part (AFK-13770): how many, their time and CPU time each, then each part's, then the rest. */
export function routePartsWords(p: RouteParts): string {
  const ms = p.parts.reduce((sum, part) => sum + part.ms, 0) + p.restMs;
  const cpuMs = p.parts.reduce((sum, part) => sum + part.cpuMs, 0);
  const each = (n: number) => (p.requests > 0 ? (n / p.requests).toFixed(2) : "0");
  return (
    `${p.route} by part, over ${whole(p.requests)} requests ${each(ms)} ms each, ${each(cpuMs)} ms of it on CPU: ` +
    [...p.parts.map((part) => `${part.name} ${whole(part.ms)} ms (${whole(part.cpuMs)} ms on CPU)`), `the rest ${whole(p.restMs)} ms`].join(", ")
  );
}

/** What the container spent beyond the thread, where it was read, after a `; `. */
const cpuTail = (cpu: ContainerSpent | null | undefined) => (cpu ? `; ${containerWords(cpu, NAMED)}` : "");

/** Forget every look and window, its hooks off: for tests. */
export function forgetThreadShare(): void {
  const s = state();
  s.window?.stop();
  g.__afkThreadShareV1 = { looks: [], openedAt: null, window: null, bornAt: Date.now() };
}
