/**
 * The server's own record of its stalls (AFK-514). The server is one Node
 * thread serving the board and every session's harness tools, so whatever
 * holds that thread — a transcript fold, a large payload serialised, GC under
 * memory pressure, a machine starved or swapping — makes every request wait.
 * Nothing recorded that, so a stall could only be diagnosed by someone who
 * happened to be measuring while it happened ("Diagnosing a slow afk").
 *
 * Once a second this reads the window just gone. Its max is the larger of
 * two readings: `perf_hooks.monitorEventLoopDelay`'s histogram, and a 20 ms
 * beat of the stall log's own (`stallMeter`, AFK-2295). The histogram's reset
 * forgets when it last ticked, so a hold it had not yet ticked through was
 * lost whenever the read ran first after it. The read counts as a beat, so
 * the beat counts every hold in exactly one window, whichever timer runs
 * first after it. So a window whose max is far above its p99 is a hold the
 * histogram missed. A window whose max reaches `AFK_STALL_MS` (500ms) writes
 * one `[afk] stall: …` line, timestamped so it can be matched against
 * `session_events.created_at`, with what the machine and this process looked
 * like. At most one line a minute: the stalls inside that minute are counted,
 * and the next line says how many and the worst. A long stall (below)
 * always writes its line, whatever the minute before wrote (AFK-13609), and
 * the line says what the container waited on across it, read from its
 * cgroup (`waited=`, `stall-pressure.ts`).
 *
 * **The tally** (AFK-2295). Every stalled window is also tallied, whether
 * its line is written or held back: per hour, install and process role, how
 * many, the longest and the time held, added to `stall_readings` once a
 * minute by the flush clock, as route timings are. A server's warm-up counts:
 * a freeze is no less one for falling in the first ten minutes. A window held
 * past `AFK_STALL_TELL_MS` (5 s) is a long stall, kept in `stall_spells` by
 * its holder, the clock whose own code was on the thread for at least half
 * of it (`clockHolding`, AFK-2338), or `none`, and the stall check
 * (`stall-check.ts`) tells the owner of Q1 once per spell. A clock whose
 * tick was only in flight, awaiting, is never the holder: a stall line says
 * it apart as `inflight=`, beside `held=`.
 *
 * It measures from `register`'s first line, before the hub's lease, since a
 * standby serves requests too. `role=` says which this process is, so a
 * standby's `live=0` doesn't read as a quiet board; on a hub's pod `load` and
 * `free` are the node's, and `rss`/`heap` are this process's own.
 *
 * **What collections took** (AFK-6912). Each stalled window also reads the
 * time V8's collections took inside it, by kind (`stall-gc.ts`), onto its
 * line as `gc=`, its hour's tally and a long stall's spell, read at the
 * next window's read, since Node hands a collection's entry over only after
 * the loop turns; and the windows
 * a line held back carry theirs into the next one's `(+N since last …)`. A
 * hold past `UNEXPLAINED_MS` (2 s) that collections took less than half of,
 * on any process but a standby, opens the stall profile's window
 * (`profileUnexplainedHold`), so the next hold of the burst is named by its
 * frames: one no clock held, or a long one whoever held it (`profileAfter`,
 * AFK-13609).
 *
 * **What the container spent** (AFK-13692). A stall whose thread waited for
 * CPU (`waited=`) was starved by something in its container or on its node.
 * So the window's read also takes the container's CPU reading on its
 * cadence (`containerTick`, `container-cpu.ts`), and a stall line says, as
 * `cpu=`, what the container spent by part from the reading before the
 * stall began to one taken as the line is written: the main thread, the
 * server's other threads, and each child by its command and starter.
 *
 * To see a line on a server of your own, start it with `AFK_STALL_TRIGGER=1`
 * and send it SIGUSR2: a clock named `stall trigger` busy-waits the thread
 * for two seconds, or `AFK_STALL_TRIGGER_MS`. Without the variable the
 * signal is not handled.
 */
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { freemem, loadavg } from "node:os";
import { clockHolding, clocksAcross, startClock, type ClockSpec } from "./clock";
import { containerSince, containerTick } from "./container-cpu";
import type { StallTally } from "./domain/delivery-chains";
import { log } from "./log";
import { gcAcross, gcWords, startGcWatch, type GcTime } from "./stall-gc";
import { noteProfiledHold, profileUnexplainedHold } from "./stall-profile";
import { pressureAcross, pressureWords, readPressure, type Pressure } from "./stall-pressure";
import { noteBeat } from "./thread-held";

export const WINDOW_MS = 1_000;
export const RATE_MS = 60_000;
/** How often the stall log's own beat runs, as the histogram's resolution. */
export const BEAT_MS = 20;
const TRIGGER_HOLD_MS = 2_000;
/** How many of the container's parts a stall line names. */
const CPU_NAMED = 6;

const positive = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function stallThresholdMs(env: Record<string, string | undefined> = process.env): number {
  return positive(env.AFK_STALL_MS, 500);
}

/** How long a stall holds before it is a long one, told to the owner of Q1 once per spell (AFK-2295). */
export function stallTellMs(env: Record<string, string | undefined> = process.env): number {
  return positive(env.AFK_STALL_TELL_MS, 5_000);
}

/**
 * The stall log's own beat (AFK-2295): how late each beat ran, and the worst
 * since the last read. The read is a beat too: it counts the time since the
 * last beat, and then stands as the last beat, so a hold is counted in the
 * window it ended in and in no other, whether the beat or the read runs
 * first after it.
 */
export function stallMeter(startedAt: number, beatMs = BEAT_MS) {
  let last = startedAt;
  let worst = 0;
  let worstEndedAt = startedAt;
  const beat = (now: number) => {
    const late = now - last - beatMs;
    if (late > worst) {
      worst = late;
      worstEndedAt = now;
    }
    last = now;
  };
  return {
    beat,
    /** The worst lateness since the last read, in ms, and when it ended; then forgotten. */
    read(now: number): { maxMs: number; endedAt: number } {
      beat(now);
      const out = { maxMs: Math.max(0, worst), endedAt: worstEndedAt };
      worst = 0;
      worstEndedAt = now;
      return out;
    },
  };
}

/** One window read off the histogram, in milliseconds, and what collections took inside its hold. */
export interface StallWindow {
  maxMs: number;
  p99Ms: number;
  gc?: GcTime | null;
  /** What the container waited on across it (`stall-pressure.ts`, AFK-13609), where the cgroup was read. */
  pressure?: Pressure | null;
}

/**
 * Who was on the thread through a stall (AFK-2338): the clock whose code
 * held it, or `none`, and the other clocks whose ticks were in flight then.
 */
export interface StallHeld {
  held: string;
  inFlight: string[];
}

/** What a stall line was written for: the window, who held it where it was read, and what the minute before it held back. */
export interface StallReport extends StallWindow, Partial<StallHeld> {
  suppressed: number;
  worstSuppressedMs: number;
  /** The time the held-back windows' holds took, and collections inside them, where they read it. */
  suppressedHeldMs?: number;
  suppressedGcMs?: number;
}

/**
 * Whether a window is a stall, and whether it is written or held back: the
 * first stall writes, any other within `RATE_MS` of the last line written is
 * counted for the next. A long stall, past `tellMs`, always writes, with
 * what the minute before it held back (AFK-13609): a takeover's hold came
 * 20 s after the standby's boot had written one, and left no line.
 */
export function stallGate(thresholdMs: number, rateMs = RATE_MS, tellMs = Infinity) {
  let lastAt: number | null = null;
  let suppressed = 0;
  let worstSuppressedMs = 0;
  let heldMs = 0;
  let gcMs: number | undefined;
  return (w: StallWindow, now: number): StallReport | null => {
    if (w.maxMs < thresholdMs) return null;
    const inMinute = lastAt !== null && now - lastAt < rateMs;
    if (inMinute && w.maxMs < tellMs) {
      suppressed++;
      worstSuppressedMs = Math.max(worstSuppressedMs, w.maxMs);
      heldMs += w.maxMs;
      if (w.gc) gcMs = (gcMs ?? 0) + w.gc.ms;
      return null;
    }
    const report: StallReport = { ...w, suppressed, worstSuppressedMs };
    if (gcMs !== undefined) Object.assign(report, { suppressedHeldMs: heldMs, suppressedGcMs: gcMs });
    lastAt = now;
    suppressed = 0;
    worstSuppressedMs = 0;
    heldMs = 0;
    gcMs = undefined;
    return report;
  };
}

/** The context a line carries beside its window. */
export interface StallContext {
  role: string;
  live: number;
  midTurn: number;
  load: number[];
  freeMb: number;
  rssMb: number;
  heapMb: number;
  /** What the container spent across the stall, by part (`container-cpu.ts`), where it reads. */
  cpu?: string | null;
}

/** The container's spend across a stall as the line's `cpu=`, where it was read. */
const cpuField = (cpu: string | null | undefined) => (cpu ? ` cpu=${JSON.stringify(cpu)}` : "");

export function stallLine(at: Date, r: StallReport, c: StallContext): string {
  const sinceGc = r.suppressedGcMs === undefined ? "" : `, gc ${Math.round(r.suppressedGcMs)}ms of ${Math.round(r.suppressedHeldMs ?? 0)}ms held`;
  const since = r.suppressed > 0 ? ` (+${r.suppressed} since last, worst ${Math.round(r.worstSuppressedMs)}ms${sinceGc})` : "";
  // `held="none"` is a route, GC, a starved machine, or a clock's timer or stream callback, which aren't timed: `gc=` says what collections took of it.
  const held = r.held === undefined ? "" : ` held=${JSON.stringify(r.held)} inflight=${JSON.stringify((r.inFlight ?? []).join(", "))}`;
  const gc = r.gc ? ` ${gcWords(r.gc)}` : "";
  const waited = pressureWords(r.pressure);
  return (
    `${at.toISOString()} max=${Math.round(r.maxMs)}ms p99=${Math.round(r.p99Ms)}ms${held}${gc}${waited ? ` ${waited}` : ""}${cpuField(c.cpu)}` +
    ` role=${c.role} live=${c.live} midTurn=${c.midTurn}` +
    ` load=${c.load.map((l) => l.toFixed(1)).join("/")} free=${c.freeMb}MB rss=${c.rssMb}MB heap=${c.heapMb}MB${since}`
  );
}

/** Which this process is: a hub's leader or standby where the lease is on, else a hub or the dev server. */
export async function processRole(): Promise<string> {
  const { leaseOn, leadership } = await import("./leader");
  const { onHub } = await import("./hub");
  return leaseOn() ? (leadership()?.leading() ? "leader" : "standby") : onHub() ? "hub" : "dev";
}

async function context(): Promise<StallContext> {
  const role = await processRole();
  let live = 0;
  let midTurn = 0;
  try {
    const { liveSessions } = await import("./live-sessions");
    const { isLiveStatus, isMidTurn } = await import("./domain/sessions");
    const sessions = liveSessions.listLive();
    live = sessions.filter((s) => isLiveStatus(s.status)).length;
    midTurn = sessions.filter((s) => isMidTurn(s.status)).length;
  } catch {
    // The counts are context; a line without them still says when and how long.
  }
  const mem = process.memoryUsage();
  const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
  return { role, live, midTurn, load: loadavg(), freeMb: mb(freemem()), rssMb: mb(mem.rss), heapMb: mb(mem.heapUsed) };
}

/* ---------------------------------------------------------------------------
 * The tally and the long stalls (AFK-2295).
 * ------------------------------------------------------------------------- */

/** A long stall, as the flush adds it to its holder's spell. */
export interface LongStall {
  holder: string;
  at: string;
  ms: number;
  /** What collections took inside it, where the window read it (AFK-6912). */
  gcMs?: number | null;
  version: string;
  role: string;
}

interface Stalls {
  tallies: Map<string, StallTally>;
  long: LongStall[];
}

/** On `globalThis`, as route timings' tally is: the stall log and the flush must share one. */
const g = globalThis as unknown as { __afkStallLog?: boolean; __afkStallsV1?: Stalls };
const stalls = (): Stalls => (g.__afkStallsV1 ??= { tallies: new Map(), long: [] });

/** The hour a moment falls in, as an instant. */
const hourOf = (at: number) => new Date(Math.floor(at / 3_600_000) * 3_600_000).toISOString();

/**
 * A long stall's holder: the clock whose own code held the thread, or `none`
 * (a route, GC, a starved machine, or a clock's timer or stream callback).
 * A single clock's name, as the release before keyed a stall only one tick
 * spanned, so it reads these rows as its own (AFK-2338).
 */
export function holderOf(clock: string | null): string {
  return clock ?? "none";
}

/**
 * A stall, handed to the stall profile's window (`profileUnexplainedHold`)
 * where no clock held it, or where it is long whatever held it, since a
 * clock's name says whose tick it was and not which of its calls
 * (AFK-13609). Whether it was handed over.
 */
export function profileAfter(
  hold: { ms: number; endedAt: number; gcMs: number | null; role: string; held: string },
  tellMs: number,
  profile: (hold: { ms: number; endedAt: number; gcMs: number | null; role: string }) => unknown = profileUnexplainedHold,
): boolean {
  if (hold.held !== "none" && hold.ms < tellMs) return false;
  profile({ ms: hold.ms, endedAt: hold.endedAt, gcMs: hold.gcMs, role: hold.role });
  return true;
}

/** The stall log's gate, by the process's thresholds: `AFK_STALL_MS`, and `AFK_STALL_TELL_MS` past which a stall always writes. */
export function stallLogGate(env: Record<string, string | undefined> = process.env) {
  return stallGate(stallThresholdMs(env), RATE_MS, stallTellMs(env));
}

/** Who held the thread across `[fromMs, toMs]`, read straight after it, before any clock ticks again. */
export function heldAcross(fromMs: number, toMs: number): StallHeld {
  const held = holderOf(clockHolding(fromMs, toMs));
  return { held, inFlight: clocksAcross(fromMs, toMs).filter((c) => c !== held) };
}

/** The install: the version the server was built as. */
const runningVersion = () => process.env.NEXT_PUBLIC_AFK_VERSION || "unknown";

/**
 * One stalled window, into its hour's tally; and where it held past
 * `tellMs`, a long stall named by its holder. The holder is read here,
 * straight after the stall, unless the caller read it already.
 */
export function noteStall(
  w: { ms: number; endedAt: number; role: string; gcMs?: number | null },
  opts: { thresholdMs: number; tellMs: number; version?: string; started?: number; holder?: (from: number, to: number) => string },
): void {
  if (w.ms < opts.thresholdMs) return;
  const version = opts.version ?? runningVersion();
  const hour = hourOf(w.endedAt);
  const key = `${version}\u0000${hour}\u0000${w.role}`;
  const s = stalls();
  let t = s.tallies.get(key);
  if (!t) {
    t = { version, hour, role: w.role, started: new Date(opts.started ?? performance.timeOrigin).toISOString(), stalls: 0, longestMs: 0, heldMs: 0, gcMs: null };
    s.tallies.set(key, t);
  }
  t.stalls++;
  t.longestMs = Math.max(t.longestMs, w.ms);
  t.heldMs += w.ms;
  // Unread stays null, so an hour no stall was measured in never reads as one with no collections.
  if (w.gcMs != null) t.gcMs = (t.gcMs ?? 0) + w.gcMs;
  if (w.ms < opts.tellMs) return;
  const holder = (opts.holder ?? ((from, to) => holderOf(clockHolding(from, to))))(w.endedAt - w.ms, w.endedAt);
  s.long.push({ holder, at: new Date(w.endedAt).toISOString(), ms: w.ms, gcMs: w.gcMs ?? null, version, role: w.role });
}

/** Everything tallied since the last call, handed over and forgotten. */
export function takeStalls(): { tallies: StallTally[]; long: LongStall[] } {
  const s = stalls();
  const out = { tallies: [...s.tallies.values()], long: s.long };
  s.tallies.clear();
  s.long = [];
  return out;
}

/** What the store refused, back into memory beside whatever came since. */
function putBack(taken: { tallies: StallTally[]; long: LongStall[] }): void {
  const s = stalls();
  for (const t of taken.tallies) {
    const key = `${t.version}\u0000${t.hour}\u0000${t.role}`;
    const now = s.tallies.get(key);
    if (!now) {
      s.tallies.set(key, t);
      continue;
    }
    now.stalls += t.stalls;
    now.longestMs = Math.max(now.longestMs, t.longestMs);
    now.heldMs += t.heldMs;
    if (t.gcMs != null) now.gcMs = (now.gcMs ?? 0) + t.gcMs;
  }
  s.long = [...taken.long, ...s.long];
}

/**
 * The flush clock: started from `instrumentation.ts` before a hub's lease,
 * as the stall log is, since a standby stalls too. Each minute's tallies go
 * to `stall_readings` and its long stalls to their holders' spells; the
 * leader's stall check tells. A flush that fails puts them back.
 */
export const stallFlushClock: ClockSpec = {
  name: "stall tally flush",
  everyMs: 60_000,
  first: 60_000,
  tick: async () => {
    const taken = takeStalls();
    if (taken.tallies.length === 0 && taken.long.length === 0) return;
    const db = { ...(await import("./store/bound/stall-readings")) };
    try {
      await db.addStallTallies(taken.tallies);
      for (const l of taken.long) await db.noteStallSpell(l);
    } catch (e) {
      putBack(taken);
      throw e;
    }
  },
};

/**
 * The stall trigger's hold: a busy-wait of `ms` on the thread. Collections
 * take next to none of it: `Date.now()`'s numbers, scavenged about every
 * 25 ms, cost about 0.1 ms each under Node 24 (AFK-6912).
 */
export function busyHold(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Busy-wait on purpose: this is the stall.
  }
}

/** Starts measuring, once per process however often it is called. */
export function startStallLog(): void {
  if (g.__afkStallLog) return;
  g.__afkStallLog = true;
  startGcWatch();
  const histogram = monitorEventLoopDelay({ resolution: BEAT_MS });
  histogram.enable();
  const meter = stallMeter(Date.now());
  // The last beat, on `globalThis`: a hold `lose()` exits straight after is read from it (`stall-profile.ts`, AFK-6139).
  const g2 = globalThis as unknown as { __afkStallLastBeat?: number };
  const beat = (now: number) => {
    meter.beat(now);
    // Summed for route timings, which read how long the thread was held over a look (AFK-7934).
    noteBeat(now, BEAT_MS);
    g2.__afkStallLastBeat = now;
  };
  setInterval(() => beat(Date.now()), BEAT_MS).unref();
  const thresholdMs = stallThresholdMs();
  const tellMs = stallTellMs();
  const gate = stallLogGate();
  // The cgroup's counters at the last window's read, so a stall's are the change since (AFK-13609).
  let counters = readPressure();
  // The container's first CPU reading, so a stall in the server's first seconds has one before it (AFK-13692).
  containerTick();
  /** A stall found at one window's read, finished at the next's. */
  let waiting: { w: StallWindow & Partial<StallHeld>; endedAt: number; now: number; at: Date } | null = null;
  const finish = ({ w, endedAt, now, at }: NonNullable<typeof waiting>) => {
    w.gc = gcAcross(endedAt - w.maxMs, endedAt);
    const held = w.held!;
    const gcMs = w.gc?.ms ?? null;
    void processRole()
      .then((role) => {
        noteStall({ ms: w.maxMs, endedAt, role, gcMs }, { thresholdMs, tellMs, holder: () => held });
        profileAfter({ ms: w.maxMs, endedAt, gcMs, role, held }, tellMs);
      })
      .catch((e) => log.error("stall", "a stall could not be tallied", e));
    const report = gate(w, now);
    if (!report) return;
    void Promise.all([context(), containerSince(endedAt - w.maxMs, CPU_NAMED)])
      .then(([c, cpu]) => log.info("stall", stallLine(at, report, { ...c, cpu })))
      .catch((e) => log.error("stall", "a stall line could not be written", e));
  };
  setInterval(() => {
    const now = Date.now();
    const read = meter.read(now);
    noteBeat(now, BEAT_MS);
    g2.__afkStallLastBeat = now;
    const histMax = histogram.max / 1e6;
    const w: StallWindow & Partial<StallHeld> = { maxMs: Math.max(histMax, read.maxMs), p99Ms: histogram.percentile(99) / 1e6 };
    histogram.reset();
    containerTick(now);
    const countersNow = readPressure();
    const since = counters;
    counters = countersNow;
    // The window before's stall, its collections handed over by now (AFK-6912).
    const due = waiting;
    waiting = null;
    if (due) finish(due);
    if (w.maxMs < thresholdMs) return;
    // Who held it is read now, before any clock ticks again.
    const endedAt = read.maxMs >= histMax ? read.endedAt : now;
    Object.assign(w, heldAcross(endedAt - w.maxMs, endedAt));
    w.pressure = pressureAcross(since, countersNow);
    // A profile's window reads its worst (AFK-6139).
    noteProfiledHold(endedAt - w.maxMs, endedAt, w.pressure);
    // Node hands a collection's `gc` entry over by a native immediate and then a JS one after it ends, so a hold's are read at the next window's read.
    waiting = { w, endedAt, now, at: new Date() };
  }, WINDOW_MS).unref();
  if (process.env.AFK_STALL_TRIGGER === "1") {
    const holdMs = positive(process.env.AFK_STALL_TRIGGER_MS, TRIGGER_HOLD_MS);
    process.on("SIGUSR2", () => {
      log.info("stall", `holding the event loop for ${holdMs}ms (SIGUSR2, AFK_STALL_TRIGGER)`);
      // A clock's tick, so the stall it makes is held by a clock, as a sweep's would be.
      startClock({
        name: "stall trigger",
        everyMs: 24 * 3_600_000,
        first: "now",
        tick: () => busyHold(holdMs),
      });
    });
  }
}
