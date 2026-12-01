/**
 * One way to run a background clock (AFK-1102). Every sweep the server runs
 * on its own — a day surfacing, a role woken on schedule, a stale branch
 * pruned — is a spec: its name, how often, when its first tick runs, which
 * kind of server runs it, and its tick. `startClock` owns everything around
 * the tick that each sweep used to write again for itself:
 *
 * - **One tick at a time, across every copy of the module.** Instrumentation
 *   and the routes are bundled apart, and a dev server reloads modules, so a
 *   guard in a module `let` exists once per copy: AFK-800's double starts.
 *   The guard lives on the clock's entry in a registry on `globalThis`.
 * - **Started twice, it runs once.** A second start of the same name (a
 *   second `register()`, a reload) clears the first one's timers and takes its
 *   tick over; a tick still running from the first holds the next off.
 * - **The first tick is spread** over the first few seconds (AFK-726), so a
 *   dozen sweeps don't land on the pool together as the server comes up.
 * - **So is every tick after it** (AFK-2342). The interval starts from the
 *   first tick, not from the start, at the phase in its period farthest from
 *   every other clock's ticks (`trainStart`), so clocks of one period never
 *   tick in the same instant, as the five- and ten-minute herds did.
 * - **Never what keeps a process alive** (`unref`), and a failing tick is
 *   logged and recorded, never thrown.
 * - **Which server runs it:** the dev server, a hub, or both (`onHub`).
 *
 * `clockStatus()` says what each did last, for `/api/status/clocks`;
 * `clockHolding()` says whose own code held the thread across a moment, and
 * `clocksAcross()` whose tick was merely in flight then, for the stall log;
 * and `setScheduler` puts fake timers under all of it for tests.
 *
 * **Whose code is on the thread** (AFK-2338). Each tick runs in a store of
 * its own (`AsyncLocalStorage`), live until that tick settles. `run()` times
 * the tick's first synchronous stretch itself, and V8's promise hooks time
 * each later resume, an `await` coming back, while the store is live. The
 * hooks are on only while some tick is running, so a request between ticks
 * pays nothing, and one beside a tick pays a store read per resume. Work a
 * tick starts and doesn't await keeps its store after the tick ends, such as
 * a session's pump started inside the ready sweep, so a store that is no
 * longer live counts for nobody. A tick's callbacks handed to a timer or a
 * stream are not promise resumes and are not timed: a hold there is held by
 * no clock. The hook, the count of running ticks and the spans live on
 * `globalThis`, so a second bundle's copy of this module never installs a
 * second hook (Verification standard rule 2.15).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { promiseHooks } from "node:v8";
import { BOOT_JITTER_MS } from "./boot-jitter";
import { onHub } from "./hub";
import { log } from "./log";

export interface ClockSpec {
  /** Unique; the log and the status read say it ("the surface sweep failed"). */
  name: string;
  everyMs: number;
  /** When the first tick runs: somewhere in the boot jitter (the default), at once, or after this many ms. */
  first?: "jitter" | "now" | number;
  /** Which server runs it (default both): the dev server (not a hub), a hub's leader, or either. */
  on?: "dev" | "hub" | "both";
  /** Whether this server runs it at all, beyond `on`: a feature off, or a test run. Read at start. */
  enabled?: () => boolean;
  /**
   * A run asked for while a tick is running: dropped (the default), or run
   * once more this many ms after it ends, however many were asked for.
   */
  coalesce?: number;
  /**
   * Its tick only carries a person's or a Do's act forward (AFK-2459): words
   * a role is owed, a release review a delivery asked for. On the
   * integration tier a role wake from any other clock's tick starts no
   * session (`tierWakeQuiet`); this one's still do. A tick that carries an
   * act for some of its work wraps that work in `carryingActs`.
   */
  carriesActs?: boolean;
  /** Wiring the clock's module needs once it runs here, done on each start before any tick. */
  onStart?: () => void;
  /**
   * The work. It may ask for one more run by returning `{ againInMs }`;
   * anything else it returns is ignored, so a tick that returns a count never
   * reschedules itself by accident.
   */
  tick: (now: Date) => unknown;
}

export interface ClockHandle {
  /** A run in `delayMs` (default at once), unless one is already due sooner. */
  nudge(delayMs?: number): void;
  stop(): void;
}

export interface ClockStatus {
  name: string;
  everyMs: number;
  startedAt: string;
  /** A tick is running now. */
  running: boolean;
  lastRanAt: string | null;
  lastMs: number | null;
  lastError: string | null;
  /** When the next run is due, nudged or on the interval. */
  nextDueAt: string | null;
  runs: number;
}

type Handle = unknown;

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): Handle;
  clearTimeout(h: Handle): void;
  setInterval(fn: () => void, ms: number): Handle;
  clearInterval(h: Handle): void;
  now(): number;
  random(): number;
}

function unref(h: Handle): Handle {
  (h as { unref?: () => void } | null)?.unref?.();
  return h;
}

const realScheduler: Scheduler = {
  setTimeout: (fn, ms) => unref(setTimeout(fn, ms)),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => unref(setInterval(fn, ms)),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  now: () => Date.now(),
  random: () => Math.random(),
};

/** What outlives a restart of one name: the guard and the record. */
interface Track {
  running: boolean;
  again: boolean;
  lastRanAt: number | null;
  lastMs: number | null;
  lastError: string | null;
  runs: number;
  /** When the tick running now began, or null between ticks. */
  tickStartedAt: number | null;
}

interface Entry {
  spec: ClockSpec;
  track: Track;
  startedAt: number;
  interval: Handle | null;
  /** The timer that starts the interval, until it has. */
  train: Handle | null;
  intervalDue: number;
  /** Where in its period every interval tick falls: the scheduler's ms, modulo `everyMs`. */
  phase: number;
  nudge: Handle | null;
  nudgeDue: number | null;
}

interface Registry {
  clocks: Map<string, Entry>;
  tracks: Map<string, Track>;
  scheduler: Scheduler;
}

const g = globalThis as unknown as { __afkClocks?: Registry; __afkClockThread?: OnThread };

function registry(): Registry {
  return (g.__afkClocks ??= { clocks: new Map(), tracks: new Map(), scheduler: realScheduler });
}

/* ---------------------------------------------------------------------------
 * Whose code is on the thread (AFK-2338).
 * ------------------------------------------------------------------------- */

/** A tick's store: its clock, and whether that tick is still running. */
interface TickStore {
  clock: string;
  live: boolean;
  carriesActs: boolean;
}

/** A stretch of one clock's code on the thread, in the scheduler's ms. */
interface Span {
  clock: string;
  from: number;
  to: number;
}

interface OnThread {
  store: AsyncLocalStorage<TickStore>;
  /** Ticks running now; the hooks are on while this is above zero. */
  running: number;
  stopHooks: (() => void) | null;
  /** The resume running now, where it is a live tick's. */
  current: { clock: string; since: number } | null;
  /** Each clock's latest stretch, still growing while its resumes come close together. */
  open: Map<string, Span>;
  /** Stretches long enough to matter, oldest first. */
  spans: Span[];
}

/** Resumes of one clock this close together are one stretch: a loop of awaits that never waits on anything. */
const MERGE_MS = 5;
/** A stretch shorter than this is kept only while it can still grow. */
const KEEP_SPAN_MS = 10;
/** How long a stretch is kept: the stall log reads within a second of the stall. */
const SPAN_KEEP_MS = 60_000;
const MAX_SPANS = 500;

function onThread(): OnThread {
  return (g.__afkClockThread ??= { store: new AsyncLocalStorage(), running: 0, stopHooks: null, current: null, open: new Map(), spans: [] });
}

function keep(o: OnThread, span: Span): void {
  if (span.to - span.from < KEEP_SPAN_MS) return;
  o.spans.push(span);
  const floor = span.to - SPAN_KEEP_MS;
  while (o.spans.length > MAX_SPANS || (o.spans.length > 0 && o.spans[0].to < floor)) o.spans.shift();
}

/** One stretch of `clock`'s code on the thread, joined to its last where they nearly touch. */
function noteOnThread(clock: string, from: number, to: number): void {
  const o = onThread();
  const last = o.open.get(clock);
  if (last && from - last.to < MERGE_MS) {
    last.to = to;
    return;
  }
  if (last) keep(o, last);
  o.open.set(clock, { clock, from, to });
}

function endResume(o: OnThread): void {
  if (!o.current) return;
  noteOnThread(o.current.clock, o.current.since, registry().scheduler.now());
  o.current = null;
}

function tickBegan(): void {
  const o = onThread();
  if (o.running++ > 0) return;
  const before = () => {
    endResume(o);
    const s = o.store.getStore();
    if (s?.live) o.current = { clock: s.clock, since: registry().scheduler.now() };
  };
  const after = () => endResume(o);
  const stops = [promiseHooks.onBefore(before), promiseHooks.onAfter(after)];
  o.stopHooks = () => stops.forEach((stop) => stop());
}

function tickEnded(): void {
  const o = onThread();
  if (--o.running > 0) return;
  o.running = 0;
  o.stopHooks?.();
  o.stopHooks = null;
  endResume(o);
}

/** Every stretch kept dropped. For tests. */
function forgetSpans(): void {
  const o = onThread();
  o.current = null;
  o.open.clear();
  o.spans = [];
}

/** Tests' timers in place of the process's; returns what puts the real ones back. Forgets every clock either way. */
export function setScheduler(scheduler: Partial<Scheduler>): () => void {
  forgetClocks();
  const r = registry();
  r.scheduler = { ...realScheduler, ...scheduler };
  return () => {
    forgetClocks();
    r.scheduler = realScheduler;
  };
}

/** Every clock stopped and its record dropped. For tests. */
export function forgetClocks(): void {
  const r = registry();
  for (const name of [...r.clocks.keys()]) stopClock(name);
  r.tracks.clear();
  forgetSpans();
}

function stopClock(name: string): void {
  const r = registry();
  const e = r.clocks.get(name);
  if (!e) return;
  if (e.interval !== null) r.scheduler.clearInterval(e.interval);
  if (e.train !== null) r.scheduler.clearTimeout(e.train);
  if (e.nudge !== null) r.scheduler.clearTimeout(e.nudge);
  e.interval = null;
  e.train = null;
  e.nudge = null;
  e.nudgeDue = null;
  r.clocks.delete(name);
}

function live(e: Entry): boolean {
  return registry().clocks.get(e.spec.name) === e;
}

function schedule(e: Entry, delayMs: number): void {
  const s = registry().scheduler;
  const wait = Math.max(0, delayMs);
  const due = s.now() + wait;
  if (e.nudge !== null && e.nudgeDue !== null && e.nudgeDue <= due) return;
  if (e.nudge !== null) s.clearTimeout(e.nudge);
  e.nudgeDue = due;
  e.nudge = s.setTimeout(() => {
    e.nudge = null;
    e.nudgeDue = null;
    void run(e);
  }, wait);
}

async function run(e: Entry): Promise<void> {
  const t = e.track;
  if (t.running) {
    if (e.spec.coalesce !== undefined) t.again = true;
    return;
  }
  const s = registry().scheduler;
  t.running = true;
  const t0 = s.now();
  t.tickStartedAt = t0;
  const store: TickStore = { clock: e.spec.name, live: true, carriesActs: !!e.spec.carriesActs };
  tickBegan();
  let next: unknown;
  try {
    // The tick's first stretch runs inside this call, before its first await.
    let first: unknown;
    try {
      first = onThread().store.run(store, () => e.spec.tick(new Date(t0)));
    } finally {
      noteOnThread(e.spec.name, t0, s.now());
    }
    next = await first;
    t.lastError = null;
  } catch (err) {
    t.lastError = err instanceof Error ? err.message : String(err);
    log.error("clock", `the ${e.spec.name} failed`, err);
  } finally {
    store.live = false;
    tickEnded();
    t.running = false;
    t.tickStartedAt = null;
    t.runs += 1;
    t.lastRanAt = t0;
    t.lastMs = s.now() - t0;
  }
  // A restart while this tick ran: the new start's clock asks for its own runs.
  const now = registry().clocks.get(e.spec.name);
  if (!now) return;
  if (t.again) {
    t.again = false;
    schedule(now, now.spec.coalesce ?? 0);
  }
  const again = (next as { againInMs?: unknown } | null | undefined)?.againInMs;
  if (now === e && typeof again === "number" && Number.isFinite(again)) schedule(e, again);
}

/** Whether this server runs the clock: its kind of server, and its own switch. */
export function runsHere(spec: ClockSpec): boolean {
  const on = spec.on ?? "both";
  if (on !== "both" && (on === "hub") !== onHub()) return false;
  return spec.enabled?.() ?? true;
}

/** How many phases `trainStart` weighs across one period. */
const PHASES = 240;

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function gcd(a: number, b: number): number {
  a = Math.round(a);
  b = Math.round(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

/**
 * When a clock's interval starts (AFK-2342): one period after its first
 * tick, moved by up to half a period either way to the phase that sits
 * farthest from every other clock's interval ticks. Two clocks' ticks come
 * closest at the distance between their phases modulo the gcd of their
 * periods, so a five-minute clock is kept from a ten-minute one's ticks as
 * well as from its own kind's. Each distance is read as a share of that gcd,
 * since a clock of a few seconds is never more than a second or two from
 * anything, and at raw distance those would decide every comparison and
 * leave the long clocks in clumps. The farthest is the candidate whose
 * nearest clocks are farthest, then the next nearest, and so on; a tie goes
 * to the one nearest a period after the first tick, so a clock alone ticks
 * every `everyMs` from its first tick.
 */
function trainStart(everyMs: number, firstAt: number, others: Entry[]): number {
  const step = everyMs / PHASES;
  let best: { at: number; near: number[] } | null = null;
  for (let i = 0; i < PHASES; i++) {
    // 0, +1, -1, +2, -2, …: nearest a period after the first tick first.
    const k = i % 2 === 0 ? i / 2 : -(i + 1) / 2;
    if (k <= -PHASES / 2) continue;
    const at = Math.round(firstAt + everyMs + k * step);
    const near = others
      .map((o) => {
        const g = gcd(everyMs, o.spec.everyMs);
        const d = mod(at - o.phase, g);
        return Math.min(d, g - d) / g;
      })
      .sort((a, b) => a - b);
    if (!best || farther(near, best.near)) best = { at, near };
  }
  return best!.at;
}

/** Whether `a`'s distances, nearest first, beat `b`'s at the first place they differ. */
function farther(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/**
 * Start a clock, or restart it under the same name: what an earlier start
 * left is cleared, and a tick it is still running holds the next one off.
 * A clock this kind of server doesn't run returns a handle that does nothing.
 */
export function startClock(spec: ClockSpec): ClockHandle {
  if (!runsHere(spec)) return { nudge: () => {}, stop: () => {} };
  const r = registry();
  stopClock(spec.name);
  const s = r.scheduler;
  let track = r.tracks.get(spec.name);
  if (!track) {
    track = { running: false, again: false, lastRanAt: null, lastMs: null, lastError: null, runs: 0, tickStartedAt: null };
    r.tracks.set(spec.name, track);
  }
  const first = spec.first ?? "jitter";
  const firstIn = first === "now" ? 0 : first === "jitter" ? Math.floor(s.random() * BOOT_JITTER_MS) : first;
  const due = trainStart(spec.everyMs, s.now() + Math.max(0, firstIn), [...r.clocks.values()]);
  const e: Entry = {
    spec,
    track,
    startedAt: s.now(),
    interval: null,
    train: null,
    intervalDue: due,
    phase: mod(due, spec.everyMs),
    nudge: null,
    nudgeDue: null,
  };
  spec.onStart?.();
  r.clocks.set(spec.name, e);
  schedule(e, firstIn);
  e.train = s.setTimeout(() => {
    e.train = null;
    e.interval = s.setInterval(() => {
      e.intervalDue = s.now() + spec.everyMs;
      void run(e);
    }, spec.everyMs);
    e.intervalDue = s.now() + spec.everyMs;
    void run(e);
  }, due - s.now());
  return {
    nudge: (delayMs = 0) => {
      if (live(e)) schedule(e, delayMs);
    },
    stop: () => {
      if (live(e)) stopClock(spec.name);
    },
  };
}

/** Nudge a clock by name, from any copy of any module: a run in `delayMs`, unless one is due sooner. Nothing where it isn't started. */
export function nudgeClock(name: string, delayMs = 0): void {
  const e = registry().clocks.get(name);
  if (e) schedule(e, delayMs);
}

/** Whether a clock by this name is started in this process. */
export function clockStarted(name: string): boolean {
  return registry().clocks.has(name);
}

/** Each clock this process started, by name, and what it did last. */
export function clockStatus(): ClockStatus[] {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return [...registry().clocks.values()]
    .map((e) => {
      const next = e.nudgeDue !== null ? Math.min(e.nudgeDue, e.intervalDue) : e.intervalDue;
      return {
        name: e.spec.name,
        everyMs: e.spec.everyMs,
        startedAt: iso(e.startedAt)!,
        running: e.track.running,
        lastRanAt: iso(e.track.lastRanAt),
        lastMs: e.track.lastMs,
        lastError: e.track.lastError,
        nextDueAt: iso(next),
        runs: e.track.runs,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The clocks whose tick ran across any of `[fromMs, toMs]`, by name: one
 * running now that began by `toMs`, or one whose last tick overlapped it.
 * What the stall log lists as in flight beside a long stall (AFK-2295): a
 * tick in flight may only have been awaiting I/O, so this never names the
 * holder (`clockHolding` does, AFK-2338). Only each clock's last tick is
 * kept, so read it straight after the stall, before the clock ticks again.
 */
export function clocksAcross(fromMs: number, toMs: number): string[] {
  const out: string[] = [];
  for (const e of registry().clocks.values()) {
    const t = e.track;
    const running = t.tickStartedAt !== null && t.tickStartedAt <= toMs;
    const last = t.lastRanAt !== null && t.lastMs !== null && t.lastRanAt <= toMs && t.lastRanAt + t.lastMs >= fromMs;
    if (running || last) out.push(e.spec.name);
  }
  return out.sort();
}

/** A clock's tick, as `tickingNow` names it. */
export interface Ticking {
  clock: string;
  carriesActs: boolean;
}

/**
 * The clock whose tick the calling code is part of, while that tick runs, or
 * null: a request, a session's pump, or work a tick left behind it once the
 * tick has settled (AFK-2459). Read from the tick's own store, so it is the
 * caller's clock, never merely one running beside it.
 */
export function tickingNow(): Ticking | null {
  const s = onThread().store.getStore();
  return s?.live ? { clock: s.clock, carriesActs: s.carriesActs } : null;
}

/**
 * Run `fn` as part of the calling tick, marked as carrying a person's or a
 * Do's act forward (AFK-2459), for a clock whose tick does that for some of
 * its work and not the rest, or work run inside another clock's tick. The
 * clock is still the caller's for the stall log; outside a tick it is `fn`.
 */
export async function carryingActs<T>(fn: () => Promise<T>): Promise<T> {
  const o = onThread();
  const s = o.store.getStore();
  if (!s?.live) return await fn();
  const store: TickStore = { ...s, carriesActs: true };
  try {
    return await o.store.run(store, fn);
  } finally {
    store.live = false;
  }
}

/**
 * The clock whose own code was on the thread for at least half of
 * `[fromMs, toMs]`, or null: a long stall's holder (AFK-2338). A clock whose
 * tick was in flight but awaiting is not it, and nor is one whose stale
 * store ran work its tick left behind. Half, so that a hold made of one
 * clock's stretch and a little of anything else is still that clock's, and
 * at most one clock can be named.
 */
export function clockHolding(fromMs: number, toMs: number): string | null {
  const o = onThread();
  const span = toMs - fromMs;
  if (span <= 0) return null;
  const held = new Map<string, number>();
  const add = (s: Span) => {
    const overlap = Math.min(s.to, toMs) - Math.max(s.from, fromMs);
    if (overlap > 0) held.set(s.clock, (held.get(s.clock) ?? 0) + overlap);
  };
  o.spans.forEach(add);
  o.open.forEach(add);
  if (o.current) add({ clock: o.current.clock, from: o.current.since, to: registry().scheduler.now() });
  for (const [clock, ms] of held) if (ms * 2 >= span) return clock;
  return null;
}
