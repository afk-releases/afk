/**
 * Running totals of the server's container's CPU by part (AFK-13692), read
 * by reading (`container-reading.ts`), for `container-cpu.ts`. Each
 * reading's rise since the one before goes to a part, so any two readings
 * give what was spent between them:
 *
 * - the server's threads: `main thread`, `V8 workers` (the collector's and
 *   the compiler's helpers), `libuv pool`, and any other by its own name,
 *   such as a worker_thread's;
 * - each child by its command and its starter: the clock, the route (and
 *   tool) or the lander whose work spawned it, noted where it was spawned
 *   (`spawn-holds.ts`), or for a relayed `execFile` where the relay sent its
 *   pid back (`exec-relay.ts`). A process no starter was noted for takes its
 *   nearest tracked ancestor's, so pack-objects under git's http-backend is
 *   the route's. A starter waits keyed by pid until a reading binds it to
 *   that pid's start, and is forgotten once its process has exited, so a
 *   reused pid never takes an old one;
 * - `the exec relay` itself;
 * - what ended between readings: a process's whole CPU reaches its parent's
 *   reaped count once it is reaped, so a process that ended gives back what
 *   its own part was credited, and the rest (its CPU since it was last seen,
 *   or all of it, where it lived and ended between two readings) stays with
 *   whoever reaped it: `children ended unseen` for the server's own,
 *   `relayed commands ended unseen` for the relay's, and a child's own
 *   `<command>'s children` part for any other's. A child reaped while a
 *   reading reads is missing from it before its reaper's count holds it,
 *   so what is given back waits one reading for that count to rise
 *   (`owed`), rather than a stall line reading a long-lived child's whole
 *   CPU as one span's;
 * - a process outside the server's tree, as `<command>, not the server's`;
 * - and what is left of the cgroup's figure, `unseen`, said by the words.
 *
 * Beside them, how long the main thread waited for a CPU, so a line tells a
 * thread starved of CPU from one busy with its own work.
 */
import { TICK_MS, type ProcStat, type Reading } from "./container-reading";

/**
 * Starters noted and not yet bound or forgotten, at most, so a child whose
 * exit is never heard can't grow the map without end. A starter waits at
 * most one reading, 5 s apart: in the leader's busiest hour of 10 Dec 2026
 * (12:00 UTC) `spawn_readings` held 1,402 spawns and 11,944 relayed calls,
 * about 3.7 a second, so about 19 wait at once, and 2,000 is a hundred
 * times that. Past it the oldest is dropped, and its child reads as its
 * nearest tracked ancestor's starter, or `an unnamed starter`.
 */
const MAX_WAITING = 2_000;

export const SERVER_ENDED = "children ended unseen";
export const RELAY = "the exec relay";
export const RELAY_ENDED = "relayed commands ended unseen";
/** A child of the server's or the relay's that no spawn noted, such as a sync spawn's. */
export const UNNAMED = "an unnamed starter";

/** The part a server's thread's CPU goes to. */
export function threadPart(t: { tid: number; name: string }, selfPid: number): string {
  if (t.tid === selfPid) return "main thread";
  if (t.name === "V8Worker") return "V8 workers";
  if (t.name === "libuv-worker") return "libuv pool";
  return `thread ${t.name}`;
}

interface Seen {
  start: number;
  ppid: number;
  ticks: number;
  reaped: number;
  /** Its own CPU's part. */
  part: string;
  /** The part its reaped children's CPU goes to. */
  ended: string;
  /** Whose work it is, its children's too; null outside the server's tree. */
  starter: string | null;
}

/** What was spent between two marks. */
export interface ContainerSpent {
  spanMs: number;
  /** The cgroup's own figure, where both marks read it. */
  totalMs: number | null;
  /** How long the main thread waited for a CPU, where both marks read it. */
  mainWaitMs: number | null;
  /** Each part's CPU, the most first, those that spent any. */
  parts: { name: string; ms: number }[];
}

/** The running totals at one reading. */
export interface Mark {
  at: number;
  spent: Map<string, number>;
  cgroupMs: number | null;
  mainWaitMs: number | null;
}

/** Running totals of each part's CPU, read by reading. */
export class ContainerTracker {
  private seen = new Map<number, Seen>();
  private threads = new Map<number, { start: number; ticks: number }>();
  private self: { start: number; reaped: number } | null = null;
  private spent = new Map<string, number>();
  private usageUs: number | null = null;
  private cgroupMs: number | null = null;
  private at: number | null = null;
  private waiting = new Map<number, string>();
  /** What the reading before gave back of ended processes that their reapers' counts didn't yet hold, by part, in ticks. */
  private owed = new Map<string, number>();
  private mainWait: { start: number; ns: number } | null = null;
  private mainWaitMs: number | null = null;

  constructor(
    private readonly selfPid: number,
    private readonly relayPid: () => number | null = () => null,
  ) {}

  /** A child of the server's started for `starter`'s work: answers its forgetting, once the child has exited. */
  noteStarter(pid: number, starter: string): () => void {
    if (this.waiting.size >= MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value!);
    this.waiting.set(pid, starter);
    return () => {
      if (this.waiting.get(pid) === starter) this.waiting.delete(pid);
    };
  }

  /** Whether a reading already has this process's command. */
  knows(pid: number, start: number): boolean {
    return this.seen.get(pid)?.start === start;
  }

  /** Add one reading's rise. The first reading is the baseline, and credits nothing. */
  take(r: Reading): void {
    const credit = this.at === null ? () => {} : (part: string, ticks: number) => this.credit(part, ticks);
    // What ended goes to its reaper's part once this reading's rises and give-backs are summed.
    const ended = new Map<string, number>();
    const end = (part: string, ticks: number) => ended.set(part, (ended.get(part) ?? 0) + ticks);
    this.takeThreads(r, credit);
    if (this.self?.start === r.self.start) end(SERVER_ENDED, r.self.reaped - this.self.reaped);
    this.self = { start: r.self.start, reaped: r.self.reaped };
    const next = this.takeProcs(r, credit, end);
    this.takeGone(next, end);
    this.seen = next;
    this.takeEnded(ended, credit);
    this.takeUsage(r.usageUs);
    this.takeMainWait(r);
    this.at = r.at;
  }

  /**
   * Each reaper's part: its count's rise less what it gave back, and less
   * what the reading before gave back ahead of its rise. Where the give-backs
   * pass the rise, the rest is owed to the next reading's rise alone, and
   * forgotten after it.
   */
  private takeEnded(ended: Map<string, number>, credit: (part: string, ticks: number) => void) {
    const owed = new Map<string, number>();
    for (const part of new Set([...ended.keys(), ...this.owed.keys()])) {
      const net = (ended.get(part) ?? 0) - (this.owed.get(part) ?? 0);
      if (net > 0) credit(part, net);
      // Only this reading's own give-back is owed on; one the reading before left unmet is forgotten.
      else if ((ended.get(part) ?? 0) < 0) owed.set(part, Math.min(-net, -(ended.get(part) ?? 0)));
    }
    this.owed = owed;
  }

  private takeMainWait(r: Reading) {
    const was = this.mainWait;
    if (r.mainWaitNs === null) this.mainWaitMs = null;
    else if (was?.start === r.self.start && r.mainWaitNs >= was.ns) this.mainWaitMs = (this.mainWaitMs ?? 0) + (r.mainWaitNs - was.ns) / 1e6;
    else if (this.at === null) this.mainWaitMs = 0;
    this.mainWait = r.mainWaitNs === null ? null : { start: r.self.start, ns: r.mainWaitNs };
  }

  private credit(part: string, ticks: number) {
    if (!ticks) return;
    this.spent.set(part, (this.spent.get(part) ?? 0) + ticks * TICK_MS);
  }

  private takeThreads(r: Reading, credit: (part: string, ticks: number) => void) {
    const next = new Map<number, { start: number; ticks: number }>();
    for (const t of r.threads) {
      const prev = this.threads.get(t.tid);
      // A thread started since the reading before is credited all it spent.
      credit(threadPart(t, this.selfPid), prev?.start === t.start ? t.ticks - prev.ticks : t.ticks);
      next.set(t.tid, { start: t.start, ticks: t.ticks });
    }
    this.threads = next;
  }

  private takeProcs(r: Reading, credit: (part: string, ticks: number) => void, end: (part: string, ticks: number) => void): Map<number, Seen> {
    const relay = this.relayPid();
    const next = new Map<number, Seen>();
    // Parents first, so a child takes its parent's starter.
    for (const p of [...r.procs].sort((a, b) => a.start - b.start || a.pid - b.pid)) {
      const prev = this.seen.get(p.pid);
      const was = prev?.start === p.start ? prev : null;
      const named = was ?? this.name(p, next, r.commands.get(p.pid) ?? p.comm, relay);
      credit(named.part, p.ticks - (was?.ticks ?? 0));
      end(named.ended, p.reaped - (was?.reaped ?? 0));
      next.set(p.pid, { start: p.start, ppid: p.ppid, ticks: p.ticks, reaped: p.reaped, part: named.part, ended: named.ended, starter: named.starter });
    }
    return next;
  }

  /** A process gone since the reading before is in whoever reaped it, its whole life: what its own part took is given back there. */
  private takeGone(next: Map<number, Seen>, end: (part: string, ticks: number) => void) {
    for (const [pid, q] of this.seen) {
      if (next.get(pid)?.start !== q.start) end(this.reaperPart(q.ppid, next), -(q.ticks + q.reaped));
    }
  }

  private takeUsage(usageUs: number | null) {
    if (usageUs === null) this.cgroupMs = null;
    else if (this.usageUs !== null && usageUs >= this.usageUs) this.cgroupMs = (this.cgroupMs ?? 0) + (usageUs - this.usageUs) / 1000;
    else if (this.at === null) this.cgroupMs = 0;
    this.usageUs = usageUs;
  }

  /** The part a gone process's reaper credits its children's CPU to: its nearest ancestor still there, by the parents last read. */
  private reaperPart(ppid: number, next: Map<number, Seen>): string {
    let pid = ppid;
    // The hops bound only a parent chain that loops, as gone processes' parents read at different readings can after a
    // pid is reused. A real chain is a few deep: the server, git's http-backend, upload-pack and pack-objects is four,
    // and the relay, a shell and what it runs three; 64 is far past any.
    for (let hops = 0; hops < 64 && pid !== this.selfPid; hops++) {
      const there = next.get(pid);
      if (there) return there.ended;
      const gone = this.seen.get(pid);
      if (!gone) break;
      pid = gone.ppid;
    }
    return SERVER_ENDED;
  }

  private name(p: ProcStat, next: Map<number, Seen>, command: string, relay: number | null): Pick<Seen, "part" | "ended" | "starter"> {
    if (p.pid === relay) return { part: RELAY, ended: RELAY_ENDED, starter: UNNAMED };
    const noted = this.waiting.get(p.pid);
    this.waiting.delete(p.pid);
    const inherited = p.ppid === this.selfPid ? UNNAMED : (next.get(p.ppid)?.starter ?? null);
    const starter = noted ?? inherited;
    if (starter === null) return { part: `${command}, not the server's`, ended: `${command}'s children, not the server's`, starter };
    return { part: `${command} by ${starter}`, ended: `${command}'s children by ${starter}`, starter };
  }

  /** The totals as of the last reading, null before any. */
  mark(): Mark | null {
    return this.at === null ? null : { at: this.at, spent: new Map(this.spent), cgroupMs: this.cgroupMs, mainWaitMs: this.mainWaitMs };
  }
}

/** What was spent between two marks. */
export function containerSpent(from: Mark, to: Mark): ContainerSpent {
  const parts = [...to.spent]
    .map(([name, ms]) => ({ name, ms: ms - (from.spent.get(name) ?? 0) }))
    .filter((p) => p.ms > 0)
    .sort((a, b) => b.ms - a.ms);
  const totalMs = from.cgroupMs === null || to.cgroupMs === null ? null : Math.max(0, to.cgroupMs - from.cgroupMs);
  const mainWaitMs = from.mainWaitMs === null || to.mainWaitMs === null ? null : Math.max(0, to.mainWaitMs - from.mainWaitMs);
  return { spanMs: to.at - from.at, totalMs, mainWaitMs, parts };
}

/** At least half a hundredth of a core over the span, so the words say it. */
const worthSaying = (ms: number, spanMs: number) => ms / spanMs >= 0.005;

/**
 * The words a line gives it, as cores over the span: "over 12 s the
 * container spent 2.41 cores and its main thread waited 3.1 s for a CPU:
 * main thread 0.30, git upload-pack by POST /git/[...path] 1.62, …, 3 more
 * 0.04, unseen 0.10". A part under half a hundredth of a core is left out,
 * and summed into the more.
 */
export function containerWords(s: ContainerSpent, named = 8): string {
  if (s.spanMs <= 0) return "";
  const cores = (ms: number) => (ms / s.spanMs).toFixed(2);
  const shown = s.parts.filter((p) => worthSaying(p.ms, s.spanMs)).slice(0, named);
  const words = shown.map((p) => `${p.name} ${cores(p.ms)}`);
  const rest = s.parts.slice(shown.length);
  const restMs = rest.reduce((sum, p) => sum + p.ms, 0);
  if (worthSaying(restMs, s.spanMs)) words.push(`${rest.length} more ${cores(restMs)}`);
  const unseenMs = (s.totalMs ?? 0) - s.parts.reduce((sum, p) => sum + p.ms, 0);
  if (worthSaying(unseenMs, s.spanMs)) words.push(`unseen ${cores(unseenMs)}`);
  const secs = Math.round(s.spanMs / 1000);
  const head = s.totalMs === null ? `over ${secs} s the container's threads and children spent` : `over ${secs} s the container spent ${cores(s.totalMs)} cores`;
  const waited = s.mainWaitMs === null ? "" : ` and its main thread waited ${(s.mainWaitMs / 1000).toFixed(1)} s for a CPU`;
  return `${head}${waited}: ${words.join(", ") || "nothing"}`;
}
