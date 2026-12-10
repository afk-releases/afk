/**
 * What afk's promote sweep spends its thread on (AFK-13771). A thread-share
 * window on the hub's leader gave the sweep 46% of its thread, and nothing
 * named the frames: the stall profile runs only over a leader's first two
 * minutes, or after a hold no clock held, and a thread-share window opens
 * only on a spell of people's held looks. So, at most once in
 * `PROFILE_EVERY_MS` per process, one tick of the sweep runs under V8's
 * sampling profiler, and its end writes one `[afk] promote-profile:` line:
 *
 * - the tick's wall time, and the thread's own CPU time across it;
 * - each part's wall time, by product, the most first (`TickParts`), which
 *   counts the store's waits and other work's turns as well as its own;
 * - the top frames by self time, each with its callers up to afk's own
 *   nearest, as the stall profile reads a hold (`readHold`);
 * - the samples summed by afk's nearest own frame, so a package's or
 *   Node's frame counts as the afk function that called it;
 * - and the statements whose rows the sweep read, by their bytes summed.
 *
 * The sampler takes the whole thread, so a route or another clock that ran
 * between the tick's awaits is in its frames too; the sums by part say
 * which of them is the sweep's. It starts nothing while another window
 * holds the profiler or a thread-share window is open (`profiling`,
 * `sharing`), and holds the profiler itself while it runs, so neither opens
 * beside it. Past `MAX_HEAP_MB` the profiler's start would hold the thread
 * too long, so the tick runs unprofiled and the line says so, as the
 * stall profile's does. Frames are named as `frameFunction` names them, so
 * the line names no regular expression's source (AFK-7430).
 */
import { Session } from "node:inspector";
import { PROMOTE_CLOCK } from "./afk-jobs";
import { log } from "./log";
import { setAnswerTap } from "./store/answer-tap";
import { AFTER_HOLD_MAX_HEAP_MB, frameFunction, holdProfiler, nameFrame, ownFrame, profiling, readHold, SAMPLE_US, whoAsks, type CallFrame, type CpuProfile } from "./stall-profile";
import { sharing } from "./thread-share";

/**
 * At most one profiled tick in this long, per process. What it protects is
 * the thread: the profiler's start walks the heap and holds the thread
 * about 0.78 ms a MB (228 to 255 ms at 300 to 326 MB on pinned copy
 * do-copy-b6c1a29-4ff2, 10 Dec 2026), so about 0.4 to 0.7 s at the hub
 * leader's 500 to 900 MB, and sampling every 1 ms costs the thread a little
 * more across the tick. One reading tells what a tick spends its time on,
 * and a tick's world changes over hours, not minutes, so once in six hours
 * is about four such holds a day against the sweep's 288 ticks, while a
 * leader that lives a few hours still writes at least one line.
 */
export const PROFILE_EVERY_MS = 6 * 3_600_000;
/** The heap past which no tick is profiled: the stall profile's bound after a hold. */
export const MAX_HEAP_MB = AFTER_HOLD_MAX_HEAP_MB;
/**
 * A tick still running after this long has its profile read then, and the
 * rest of it runs unsampled. It bounds how long the sampler runs, and the
 * profile it holds in memory, to one period of the sweep's clock
 * (`PROMOTE_SWEEP_MS`, 5 minutes): a tick that long already shows what it
 * spends its time on, and the hub leader's stall lines on 10 Dec 2026
 * named the sweep in flight in most of them, so its ticks can run long,
 * and a looser bound would sample one for as long as it ran.
 */
export const MAX_PROFILE_MS = 5 * 60_000;
/**
 * How many parts, own frames and statements the line names, the rest of the
 * parts summed. It bounds the line's length: a frame with a package's path
 * runs to 200 to 300 characters, so 8 of each keeps the line to a few KB,
 * under what `read_hub_log` returns at once, while naming more than the
 * stall profile's 5 top frames, since a tick spreads its time over many
 * calls (48 parts in its first line on do-copy-b6c1a29-4ff2) where a hold
 * sits in one.
 */
const NAMED = 8;

/** Each part's wall time in one tick, by product and part. */
export class TickParts {
  readonly ms = new Map<string, number>();

  /** Run `fn` as `part` of `product`'s share of the tick, its wall time added to that part's. */
  async time<T>(product: string, part: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      const key = `${product} ${part}`;
      this.ms.set(key, (this.ms.get(key) ?? 0) + performance.now() - t0);
    }
  }

  /**
   * `world` with each of its functions timed as a part of `product`'s, by
   * its own name: a promise's wall time to its settling, a plain value's to
   * its return, so a call that answers at once stays synchronous.
   */
  timed<W extends object>(product: string, world: W): W {
    const out = { ...world } as Record<string, unknown>;
    for (const [key, fn] of Object.entries(world)) {
      if (typeof fn !== "function") continue;
      out[key] = (...args: unknown[]) => {
        const t0 = performance.now();
        const add = () => {
          const k = `${product} ${key}`;
          this.ms.set(k, (this.ms.get(k) ?? 0) + performance.now() - t0);
        };
        let r: unknown;
        try {
          r = (fn as (...a: unknown[]) => unknown).apply(world, args);
        } catch (e) {
          add();
          throw e;
        }
        if (r instanceof Promise) return r.finally(add);
        add();
        return r;
      };
    }
    return out as W;
  }

  /** The parts, the most first, `NAMED` of them and the rest summed. */
  words(): string {
    const all = [...this.ms.entries()].sort((a, b) => b[1] - a[1]);
    const named = all.slice(0, NAMED).map(([k, ms]) => `${k} ${Math.round(ms)}ms`);
    const rest = all.slice(NAMED);
    if (rest.length) named.push(`${rest.length} more ${Math.round(rest.reduce((s, [, ms]) => s + ms, 0))}ms`);
    return named.join(", ") || "none";
  }
}

/** The thread's own CPU time, user and system, in ms, as `thread-share.ts` reads it. */
const threadCpu = () => {
  const u = (process as NodeJS.Process & { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage();
  return (u.user + u.system) / 1000;
};

/** V8's own nodes, which no afk frame stands for. */
const V8_NODES = new Set(["(garbage collector)", "(program)", "(idle)", "(root)"]);

/** Each node's nearest afk frame, itself where it is afk's own, null where none stands above it; read once a node. */
function ownerReader(profile: CpuProfile, name: (f: CallFrame) => string): (id: number) => string | null {
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const byId = new Map(profile.nodes.map((n) => [n.id, n.callFrame]));
  const owner = new Map<number, string | null>();
  const ownerOf = (id: number | undefined): string | null => {
    const cf = id === undefined ? undefined : byId.get(id);
    if (!cf || cf.functionName.startsWith("(")) return null;
    if (owner.has(id!)) return owner.get(id!)!;
    const named = name({ ...cf, functionName: frameFunction(cf.functionName) });
    const found = ownFrame(named) ? named : ownerOf(parent.get(id!));
    owner.set(id!, found);
    return found;
  };
  return ownerOf;
}

/**
 * The samples of a profile summed by afk's nearest own frame: a sample in
 * afk's code is its own, one in a package's or Node's counts as the afk
 * frame nearest above it, and one with none above it as `(no afk caller)`.
 * V8's own nodes (collections, `(program)`, `(idle)`) are left out.
 */
export function byOwnFrame(profile: CpuProfile, name: (f: CallFrame) => string = nameFrame): { frame: string; ms: number }[] {
  const fnOf = new Map(profile.nodes.map((n) => [n.id, n.callFrame.functionName]));
  const ownerOf = ownerReader(profile, name);
  const counts = new Map<string, number>();
  for (const id of profile.samples) {
    if (V8_NODES.has(fnOf.get(id) ?? "")) continue;
    const frame = ownerOf(id) ?? "(no afk caller)";
    counts.set(frame, (counts.get(frame) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([frame, n]) => ({ frame, ms: Math.round((n * SAMPLE_US) / 1000) }));
}

interface Statement {
  rows: number;
  bytes: number;
  count: number;
}

const g = globalThis as unknown as { __afkPromoteProfiledAt?: number };

/** Forget when a tick was last profiled: for tests. */
export function forgetPromoteProfile(): void {
  delete g.__afkPromoteProfiledAt;
}

/** How `profiledTick` is bounded: each in place of its constant, for tests, and `by`, who asks for a statement now. */
interface TickOpts {
  now?: number;
  everyMs?: number;
  maxHeapMb?: number;
  maxMs?: number;
  by?: () => string;
}

/** Whether a tick at `now` is profiled: one is due, and no other window is on the thread. */
function profileDue(now: number, everyMs: number): boolean {
  const last = g.__afkPromoteProfiledAt;
  if (last !== undefined && now - last < everyMs) return false;
  return !profiling() && !sharing();
}

/** The heap in MB where a tick is profiled now, stamped as this period's, or null where none is: not due, or past the heap bound, which is logged. */
function heapToProfile(opts: TickOpts): number | null {
  const now = opts.now ?? Date.now();
  if (!profileDue(now, opts.everyMs ?? PROFILE_EVERY_MS)) return null;
  g.__afkPromoteProfiledAt = now;
  const heapMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const maxHeapMb = opts.maxHeapMb ?? MAX_HEAP_MB;
  if (heapMb <= maxHeapMb) return heapMb;
  log.info("promote-profile", `not profiled, since at a heap of ${heapMb}MB (past ${maxHeapMb}MB) the profiler's start would hold the thread too long`);
  return null;
}

/** V8's sampler started on a session of its own, or null where it didn't start, which is logged. */
function startSampler(): Session | null {
  const session = new Session();
  try {
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.setSamplingInterval", { interval: SAMPLE_US });
    session.post("Profiler.start");
    return session;
  } catch (e) {
    log.warn("promote-profile", `the profiler didn't start: ${(e as Error).message}`);
    return null;
  }
}

/** The sampler stopped and its profile, or null where it gave none, which is logged. */
function stopSampler(session: Session): CpuProfile | null {
  let profile: CpuProfile | null = null;
  try {
    session.post("Profiler.stop", (err, r) => {
      if (!err) profile = (r as { profile: CpuProfile }).profile;
    });
    session.disconnect();
  } catch (e) {
    log.warn("promote-profile", `the profiler didn't stop: ${(e as Error).message}`);
  }
  return profile;
}

/** Where the store hears each statement's rows while the tick runs: summed by statement, the sweep's own alone. */
function tapStatements(by: () => string): Map<string, Statement> {
  const statements = new Map<string, Statement>();
  setAnswerTap((a) => {
    if (by() !== `clock ${PROMOTE_CLOCK}`) return;
    const text = a.text.replace(/\s+/g, " ").trim().slice(0, 80);
    const s = statements.get(text) ?? { rows: 0, bytes: 0, count: 0 };
    s.rows += a.rows;
    s.bytes += a.bytes;
    s.count++;
    statements.set(text, s);
  });
  return statements;
}

/**
 * Run one tick, `tick`, handed the parts it times, and profile it where one
 * is due: once in `PROFILE_EVERY_MS`, under `MAX_HEAP_MB`, and with no
 * other window on the thread. Its line is written as the tick settles, or
 * at `MAX_PROFILE_MS`, whichever comes first; a tick unprofiled writes
 * nothing, bar the line saying a due one was skipped for its heap.
 */
export async function profiledTick(tick: (parts: TickParts) => Promise<void>, opts: TickOpts = {}): Promise<void> {
  const parts = new TickParts();
  const heapMb = heapToProfile(opts);
  if (heapMb === null) return await tick(parts);
  const t0 = performance.now();
  const session = startSampler();
  if (!session) return await tick(parts);
  holdProfiler(PROMOTE_CLOCK);
  const startMs = Math.round(performance.now() - t0);
  const wall0 = Date.now();
  const cpu0 = threadCpu();
  const statements = tapStatements(opts.by ?? whoAsks);
  let ended = false;
  const end = (why: string) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    setAnswerTap(null);
    const profile = stopSampler(session);
    holdProfiler(null);
    const head = `a tick ${why}: wall ${Date.now() - wall0}ms, thread on CPU ${Math.round(threadCpu() - cpu0)}ms (start ${startMs}ms, heap ${heapMb}MB, every ${SAMPLE_US / 1000}ms); parts ${parts.words()}`;
    log.info("promote-profile", profile ? `${head}; ${profileWords(profile, wall0, statements)}` : `${head}; no profile read`);
  };
  const maxMs = opts.maxMs ?? MAX_PROFILE_MS;
  const timer = setTimeout(() => end(`still running at ${Math.round(maxMs / 1000)} s`), maxMs);
  timer.unref?.();
  try {
    await tick(parts);
  } finally {
    end("ended");
  }
}

/** The profile's frames and the statements' rows, as the line gives them. */
function profileWords(profile: CpuProfile, wall0: number, statements: Map<string, Statement>): string {
  const span = (profile.endTime - profile.startTime) / 1000;
  const r = readHold(profile, wall0, wall0, wall0 + span, { name: nameFrame });
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const top = r.top.map((t) => `${t.selfMs}ms ${t.frame}${t.callers.length ? ` < ${t.callers.join(" < ")}` : ""}`).join(" | ");
  const own = byOwnFrame(profile).slice(0, NAMED).map((o) => `${o.ms}ms ${o.frame}`).join(" | ");
  const rows = [...statements.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, NAMED)
    .map(([text, s]) => `${s.count}x ${s.rows} rows ${Math.round(s.bytes / 1024)}KB "${text}"`)
    .join(" | ");
  return `samples ${r.samples}, gc ${pct(r.gcShare)}, program ${pct(r.programShare)}; top ${top || "none"}; by afk's own frame ${own || "none"}; rows read ${rows || "none"}`;
}
