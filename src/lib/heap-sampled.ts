import { Session } from "node:inspector";
import { log } from "./log";
import { frameFunction, namedAhead, nameFrame, ownFrame, type CallFrame, type Namer } from "./stall-profile";

/**
 * What the server's heap holds, by the code that made it (AFK-14333). The
 * keeps' counts (`heap-keeps.ts`) say which keep grew but not by how many
 * bytes, and a hub leader's old space grew 120 to 335 MiB a day across leads
 * of a day or more in December 2026 while no count grew past a few hundred.
 * A heap snapshot would name the bytes, but holds the thread for seconds at
 * the hub's heap. So every hub process runs V8's sampling heap profiler from
 * its start, on an inspector session of its own (`HeapProfiler`, beside the
 * stall and promote profiles' `Profiler` sessions, which it never touches):
 * about one allocation in every {@link SAMPLE_BYTES} is sampled, and a
 * sample stays only while its object lives. Its start walks no heap.
 *
 * Every {@link readEveryMs} (4 hours unless the installation says otherwise),
 * on the readings clock's tick (`serverReadingsClock`), the samples still live are summed by
 * the nearest of afk's own source files on the stack that made each (as the
 * promote profile sums a tick's samples, through the chunks' source maps,
 * which `nameFrame` keeps to a bound), or, with no afk frame on it, by the
 * package or Node module that made it, and the largest {@link NAMED} are
 * written beside the keeps as `heap sampled <file> bytes`, with
 * `heap sampled total bytes` for all of them. V8 scales each sample to the
 * bytes it stands for, so the figures are bytes. A keep holds what its
 * producer made: a release's payload is named by the file that built it, not
 * by `releases-kept.ts`.
 *
 * V8 collects the whole heap before it hands the samples over (the inspector
 * asks for `kSamplingForceGC`), so the read holds the thread for one full,
 * non-incremental collection, about 1.5 s a GB: the one hold the Verification
 * standard's 2.20 lets grow with the heap, bounded by how often it runs and by
 * {@link MAX_HEAP_MB}. It runs from a clock's tick, so the stall line it
 * causes names the readings clock, and its own line names its hold and heap.
 */

/**
 * The bytes between samples, on average. V8's default is 32 KiB; at 512 KiB a
 * hub leader's live heap of about 1 GiB holds some 2,000 samples, enough to
 * name a file that holds a few MiB, and the profile's tree stays small.
 */
export const SAMPLE_BYTES = 512 * 1024;
/**
 * How often the samples are read, by default: 4 hours, six readings a day,
 * enough to fit a slope across a lead of a day (AFK-13572 read its bar over
 * 12 hours or more), and six holds a day of up to 3 s (`MAX_HEAP_MB`), as the
 * tech lead settled it on 16 Dec 2026. A limit on how often the thread is held,
 * so each installation sets it as `AFK_HEAP_SAMPLED_HOURS`; 0 turns the
 * sampler off.
 */
export const READ_HOURS = 4;

/** The environment a reading's interval comes from. */
type Env = Record<string, string | undefined>;

/** How often the samples are read here, in ms; 0 where the installation turned them off. */
export function readEveryMs(env: Env = process.env): number {
  const hours = Number(env.AFK_HEAP_SAMPLED_HOURS ?? READ_HOURS);
  return Number.isFinite(hours) && hours > 0 ? hours * 3_600_000 : 0;
}

/**
 * The heap past which a read is skipped, and recorded skipped. The read's
 * full collection took 1.4 to 1.6 s on a 1 GB heap of row-like objects in a
 * Do's pod on 16 Dec 2026 (AFK-14333), and 726 to 755 ms on a pinned copy's
 * server at heaps of 1,304 to 1,474 MB the same day; taking the pod's 1.5 s a
 * GB, the worse, at 2 GiB a read holds the thread about 3 s, under the
 * stall log's 5 s long stall (`AFK_STALL_TELL_MS`) and well inside the
 * leader's lease hold (`HOLD_MS`, 10 s), as `MAX_HEAP_MB` bounds the stall
 * profile's start.
 */
export const MAX_HEAP_MB = 2_048;
/**
 * How many files a reading names by size. A count that chooses among
 * readings, so no limit (Verification standard 2.47): 20 covers every keep
 * that grew in AFK-13572's three failing leads (12), with room for producers
 * no keep names, and adds 20 short keys to a row of about 200. Each read also
 * writes every owner an earlier read named, at 0 where it holds nothing now
 * (AFK-15042), so an owner's rise counts from when it was first named, not
 * from when it reached the 20. What bounds those is the owners there are,
 * afk's files and the packages and Node modules they call: a hub leader's
 * lead of 23 hours named 30 across its six reads (AFK-14340).
 */
export const NAMED = 20;
/** The key every sampled figure starts with, which the row's keeps cap and the alert's largest keeps leave out. */
export const SAMPLED = "heap sampled ";

/** A node of V8's sampling heap profile. */
export interface SampledNode {
  callFrame: CallFrame;
  selfSize: number;
  id: number;
  children: SampledNode[];
}

interface State {
  session: Session | null;
  /** When the samples were last read, or null before the first. */
  readAt: number | null;
  /** What the last read wrote, by key. */
  read: Record<string, number>;
  /** Every owner a read has named since the sampler started, which each read writes again. */
  named: Set<string>;
  reading: boolean;
}

const g = globalThis as unknown as { __afkHeapSampled?: State };
const state = (): State => (g.__afkHeapSampled ??= { session: null, readAt: null, read: {}, named: new Set(), reading: false });

/** Starts the sampler, once per process, unless the installation turned it off; a failure is logged, and leaves the readings without it. */
export function startHeapSampling(env: Env = process.env): void {
  const s = state();
  if (s.session || readEveryMs(env) === 0) return;
  const session = new Session();
  try {
    session.connect();
    session.post("HeapProfiler.enable");
    session.post("HeapProfiler.startSampling", { samplingInterval: SAMPLE_BYTES });
    s.session = session;
  } catch (e) {
    log.warn("heap-sampled", `the sampling heap profiler didn't start: ${(e as Error).message}`);
    try {
      session.disconnect();
    } catch {
      // Never connected.
    }
  }
}

/** Where a named frame's afk file is, or null for a frame not afk's own. */
export function ownFile(named: string): string | null {
  if (!ownFrame(named)) return null;
  return /(?:^|[\s/\]])(src\/[^\s:()]+)/.exec(named)?.[1] ?? null;
}

/** What made a sample with no afk frame above it: the package, Node's module, V8's own, or else the file, such as a chunk no module of afk's maps to. */
export function otherOwner(f: CallFrame): string {
  const pkg = /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/.exec(f.url)?.[1];
  if (pkg) return pkg;
  if (f.url.startsWith("node:")) return f.url.replace(/^(node:[^/]+(?:\/[^/]+)?).*$/, "$1");
  if (!f.url) return f.functionName.startsWith("(") ? f.functionName : "(native)";
  return f.url.replace(/^.*\//, "");
}

/**
 * A profile's live bytes summed by afk's nearest own file on each stack, else
 * by what made them (`otherOwner` of the frame that allocated), largest first.
 */
export function bytesByOwner(head: SampledNode, name: Namer = nameFrame): { owner: string; bytes: number }[] {
  const sums = new Map<string, number>();
  const walk = (n: SampledNode, owner: string | null) => {
    const frame = { ...n.callFrame, functionName: frameFunction(n.callFrame.functionName) };
    const own = n.callFrame.url ? ownFile(name(frame)) : null;
    const here = own ?? owner;
    if (n.selfSize > 0) {
      const key = here ?? `(no afk caller) ${otherOwner(frame)}`;
      sums.set(key, (sums.get(key) ?? 0) + n.selfSize);
    }
    for (const c of n.children) walk(c, here);
  };
  walk(head, null);
  return [...sums.entries()].map(([owner, bytes]) => ({ owner, bytes })).sort((a, b) => b.bytes - a.bytes || a.owner.localeCompare(b.owner));
}

/**
 * The keys a reading writes: the largest `most` owners, each owner in
 * `named` (those earlier reads wrote), at 0 where the profile has none of
 * it now, and the total. `named` takes each owner this read writes.
 */
export function sampledKeeps(byOwner: { owner: string; bytes: number }[], most: number = NAMED, named: Set<string> = new Set()): Record<string, number> {
  const out: Record<string, number> = { [`${SAMPLED}total bytes`]: byOwner.reduce((n, o) => n + o.bytes, 0) };
  for (const o of byOwner.slice(0, most)) named.add(o.owner);
  const bytes = new Map(byOwner.map((o) => [o.owner, o.bytes]));
  for (const owner of named) out[`${SAMPLED}${owner} bytes`] = bytes.get(owner) ?? 0;
  return out;
}

/** Every node of the tree, flat, for naming across turns of the loop. */
function flat(head: SampledNode): { id: number; callFrame: CallFrame }[] {
  const out: { id: number; callFrame: CallFrame }[] = [];
  const stack = [head];
  while (stack.length) {
    const n = stack.pop()!;
    out.push({ id: n.id, callFrame: n.callFrame });
    stack.push(...n.children);
  }
  return out;
}

/** The profile's tree as V8 hands it over, and how long that held the thread; null where it gave none, which is logged. */
function takeProfile(session: Session): { head: SampledNode; ms: number; heapMb: number } | null {
  let head: SampledNode | null = null;
  const heapMb = Math.round(process.memoryUsage().heapUsed / 2 ** 20);
  const t = performance.now();
  try {
    session.post("HeapProfiler.getSamplingProfile", (err, r) => {
      if (err) log.warn("heap-sampled", `the samples couldn't be read: ${err.message}`);
      else head = r.profile.head as unknown as SampledNode;
    });
  } catch (e) {
    log.warn("heap-sampled", `the samples couldn't be read: ${(e as Error).message}`);
    return null;
  }
  return head ? { head, ms: Math.round(performance.now() - t), heapMb } : null;
}

/** The sampler's session where a read is due: it runs, no read is under way, and `every` has passed since the last, where reads are on at all; else null. */
function due(s: State, now: number, every: number): Session | null {
  if (!s.session || s.reading) return null;
  if (every === 0) return null;
  return s.readAt === null || now - s.readAt >= every ? s.session : null;
}

/** A read skipped at `heap`, said, and written beside the last read until the next. */
function skip(s: State, now: number, heap: number): void {
  s.readAt = now;
  s.read = { ...s.read, [`${SAMPLED}skipped at heap bytes`]: heap };
  log.warn("heap-sampled", `not read, since at a heap of ${Math.round(heap / 2 ** 20)}MB (past ${MAX_HEAP_MB}MB) its full collection would hold the thread too long`);
}

/**
 * Reads the samples where {@link readEveryMs} has passed since the last read,
 * or none was made: the profile at once, its frames named across turns of the
 * loop (`namedAhead`), as the stall profile names a window's. Past
 * {@link MAX_HEAP_MB} it skips the read, says so, and writes the heap it
 * skipped at as `heap sampled skipped at heap bytes` beside the last read.
 */
export async function readHeapSampled(now: number = Date.now(), opts: { name?: Namer; heapBytes?: () => number; env?: Env } = {}): Promise<void> {
  const s = state();
  const session = due(s, now, readEveryMs(opts.env));
  if (!session) return;
  const heap = (opts.heapBytes ?? (() => process.memoryUsage().heapUsed))();
  if (heap > MAX_HEAP_MB * 2 ** 20) return skip(s, now, heap);
  s.reading = true;
  try {
    // A read that failed waits its interval too, so it says so once an interval, not each minute.
    s.readAt = now;
    const taken = takeProfile(session);
    if (!taken) return;
    const nodes = flat(taken.head);
    const named = await namedAhead({ nodes, startTime: 0, endTime: 0, samples: [], timeDeltas: [] }, opts.name);
    const t = performance.now();
    const byOwner = bytesByOwner(taken.head, named.name);
    s.read = sampledKeeps(byOwner, NAMED, s.named);
    const mb = (b: number) => `${Math.round(b / 2 ** 20)}MB`;
    log.info(
      "heap-sampled",
      `read in ${taken.ms}ms at a heap of ${taken.heapMb}MB (V8's full collection with it), named over ${named.turns} turns, summed in ${Math.round(performance.now() - t)}ms: ${mb(s.read[`${SAMPLED}total bytes`])} sampled live; ${byOwner
        .slice(0, 5)
        .map((o) => `${o.owner} ${mb(o.bytes)}`)
        .join(", ")}`,
    );
  } finally {
    s.reading = false;
  }
}

/** What the last read wrote, by key; nothing before the first. */
export function heapSampledKeeps(): Record<string, number> {
  return { ...state().read };
}

/** Stops the sampler and forgets every read, for the suite. */
export function stopHeapSampling(): void {
  const s = state();
  try {
    s.session?.post("HeapProfiler.stopSampling");
    s.session?.disconnect();
  } catch {
    // Already stopped.
  }
  g.__afkHeapSampled = { session: null, readAt: null, read: {}, named: new Set(), reading: false };
}
