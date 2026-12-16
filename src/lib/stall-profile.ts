/**
 * What held a new leader's thread (AFK-6139). A hub's leader held its
 * thread for 5 to 6 s in its first minute at takeover after takeover, each
 * `held="none"`, and the stall log can't say whose code that was: a route,
 * GC, or a callback no clock times, such as postgres.js parsing rows in its
 * socket's. So for the first `PROFILE_MS` of a leader's lead (or of a single
 * server's life) this runs V8's sampling profiler, in-process
 * (`inspector.Session.connect()`, which opens no port), and at the end writes
 * one `[afk] stall-profile:` line naming the worst hold past the stall log's
 * threshold:
 *
 * - its start, end and length, and its samples against what the interval
 *   predicts, with the shares of `(garbage collector)` and `(program)`: a
 *   thread starved of CPU or blocked in the kernel shows as too few
 *   samples or as `(program)`, never as the code it interrupted;
 * - its top frames by self time, each with its callers up to the nearest of
 *   afk's own (`src/…`), by function, file and line, resolved through the
 *   chunk's source map where the build writes one, else the module the
 *   chunk holds at that line;
 * - the statements whose rows the store read inside the hold, by the route
 *   or clock that asked and their rows and bytes, since postgres.js parses
 *   them in a socket callback that names no caller;
 * - the longest gap between two samples inside it, with the stacks either
 *   side, and what the container waited on across it (`waited=`,
 *   `stall-pressure.ts`): a hold sampled only a few times had its thread
 *   off the CPU, and these say whether a call blocked in the kernel, and
 *   which, or the container was starved (AFK-13609);
 * - and then the whole window (AFK-13775): its samples, its top frames by
 *   self time with their callers, and its samples summed by afk's nearest
 *   own frame, `NAMED` of them (`windowWords`), as the promote profile
 *   reads a tick, since time spread across a window, as a busy sweep
 *   spreads it, shows in no one hold. A window where no hold reached the
 *   threshold still writes these after saying so. A window its timer ends
 *   names its frames first across turns of the loop (`namedAhead`), since
 *   naming a whole window's at once held the thread 686 ms on a pinned
 *   copy; one a leader's exit ends reads them at once.
 *
 * A leader that ends inside the window (`lose()`) writes its line first, at
 * once, before it exits (`endServerProfile` from `leader.ts`'s exit). The
 * profile itself is kept beside the home (`profiles/`) only where a hold
 * passed the threshold, the newest `KEEP_FILES` of them. Neither names a
 * regular expression by its source (`frameFunction`, AFK-7430).
 *
 * **After an unexplained hold** (AFK-6912). The hub's leader held its thread
 * 2 to 3 s dozens of times an hour, long after any lead began, in bursts. A
 * hold past `UNEXPLAINED_MS` that no clock held and V8's collections took
 * less than half of (`stall-gc.ts`) opens a window of `AFTER_HOLD_MS` on any
 * process but a standby, at most once in `AFTER_HOLD_EVERY_MS`
 * (`profileUnexplainedHold`). The hold that opened it is over, so the line
 * names the worst of the burst's next. Its spells came at heaps of 544 to
 * 1,168 MB, so this window starts below `AFTER_HOLD_MAX_HEAP_MB`, and pays
 * the profiler's start, about a second there, once; a start skipped at the
 * cap spends the ten minutes too. Only holds that began once the profiler
 * ran count, so the line never names its start's own.
 */
import { Session } from "node:inspector";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { SourceMap } from "node:module";
import path from "node:path";
import { log } from "./log";
import { AFK_HOME } from "./repo-path";
import { setAnswerTap } from "./store/answer-tap";
import { requestNote } from "./request-note";
import { tickingNow } from "./clock";
import { pressureWords, type Pressure } from "./stall-pressure";

/** How long after a lead begins the profiler runs. */
export const PROFILE_MS = 120_000;
/** V8's sampling interval, in microseconds. */
export const SAMPLE_US = 1_000;
/** How many profiles stay on disk. */
export const KEEP_FILES = 5;
/**
 * The heap past which the profiler isn't started: `Profiler.start` walks the
 * heap, about 0.85 ms a MB of small objects on Node 24 (AFK-6139's proof),
 * so past this its own hold would pass the stall log's 500 ms. A standby
 * carried at most 463 MB into a lead from 5 to 10 Nov 2026.
 */
export const MAX_HEAP_MB = 450;
/** A hold no clock held, past which, with collections under half of it, a window opens. */
export const UNEXPLAINED_MS = 2_000;
/** How long the window after such a hold runs. */
export const AFTER_HOLD_MS = 60_000;
/** At most one window after a hold in this long. */
export const AFTER_HOLD_EVERY_MS = 600_000;
/** The heap past which that window isn't started: about a second of the profiler's start (`MAX_HEAP_MB`). */
export const AFTER_HOLD_MAX_HEAP_MB = 1_200;
/** How many frames the line names. */
const TOP = 5;
/**
 * How many parts, own frames and statements a line names where it lists
 * more than the top frames: the promote profile's parts, own frames and
 * statements, the rest of its parts summed, and a whole window's own
 * frames, on either line (`windowWords`). It bounds the line's length: a
 * frame with a package's path runs to 200 to 300 characters, so 8 of each
 * keeps the line to a few KB, under what `read_hub_log` returns at once,
 * while naming more than the 5 top frames (`TOP`), since a tick or a
 * window spreads its time over many calls (48 parts in the promote
 * profile's first line on do-copy-b6c1a29-4ff2) where a hold sits in one.
 */
export const NAMED = 8;

/** A V8 CPU profile, as `Profiler.stop` hands it back. */
export interface CpuProfile {
  nodes: { id: number; callFrame: CallFrame; children?: number[] }[];
  startTime: number;
  endTime: number;
  samples: number[];
  timeDeltas: number[];
}
export interface CallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

/** A statement the store answered while the profiler ran: when, who asked, its rows and their bytes. */
export interface Answer {
  at: number;
  by: string;
  text: string;
  rows: number;
  bytes: number;
}

/** A frame named for the line: what the build calls it, and where afk's source has it. */
export type Namer = (frame: CallFrame) => string;

/** What one hold read off a profile. */
export interface HoldReading {
  from: number;
  to: number;
  ms: number;
  samples: number;
  expected: number;
  gcShare: number;
  programShare: number;
  top: { frame: string; selfMs: number; callers: string[] }[];
  answers: Answer[];
  /**
   * The longest stretch of the hold between two samples, and the stacks of
   * the samples either side (AFK-13609): where the thread was off the CPU,
   * the sample after it names the call that came back.
   */
  gap: { ms: number; from: number; to: number; before: string; after: string } | null;
  /** What the container waited on across the hold, where the stall log read it. */
  pressure?: Pressure | null;
}

const SPECIAL = new Set(["(garbage collector)", "(program)", "(idle)", "(root)"]);

/**
 * A frame's function as the line and the kept profile may name it. V8 names a
 * compiled regular expression's frame `RegExp: ` and its source, up to 1,024
 * characters, and the redaction matcher's source is the secrets it matches
 * (AFK-7430), so such a frame is `RegExp` alone; its callers say whose it was.
 */
export function frameFunction(functionName: string): string {
  return functionName.startsWith("RegExp:") ? "RegExp" : functionName;
}

/** The profile with every frame named as `frameFunction` names it, in place. */
export function scrubProfile(profile: CpuProfile): CpuProfile {
  for (const n of profile.nodes) n.callFrame.functionName = frameFunction(n.callFrame.functionName);
  return profile;
}

/** Whether a frame is afk's own source rather than a package's or Node's. */
export function ownFrame(named: string): boolean {
  return /(^|[\s/])src\//.test(named) && !named.includes("node_modules");
}

/**
 * Read the samples falling in `[from, to]` (wall-clock ms, given that the
 * profile started at `wall0`): their count against `(to - from) / interval`,
 * the GC's and `(program)`'s shares, and the top frames by self time with
 * their callers up to afk's own nearest.
 */
export function readHold(profile: CpuProfile, wall0: number, from: number, to: number, opts: { intervalUs?: number; name?: Namer; answers?: Answer[] } = {}): HoldReading {
  const nameAs = opts.name ?? ((f: CallFrame) => `${f.functionName || "(anonymous)"} ${f.url}:${f.lineNumber + 1}`);
  const name = (f: CallFrame) => nameAs({ ...f, functionName: frameFunction(f.functionName) });
  const intervalMs = (opts.intervalUs ?? SAMPLE_US) / 1000;
  const tree = treeOf(profile, name);
  const { byId } = tree;
  const self = new Map<number, number>();
  let t = profile.startTime;
  let samples = 0;
  let gc = 0;
  let program = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    t += profile.timeDeltas[i] ?? 0;
    const wall = wall0 + (t - profile.startTime) / 1000;
    if (wall < from || wall > to) continue;
    samples++;
    const id = profile.samples[i];
    const fn = byId.get(id)?.callFrame.functionName;
    if (fn === "(garbage collector)") gc++;
    else if (fn === "(program)") program++;
    self.set(id, (self.get(id) ?? 0) + 1);
  }
  // Self time by frame, nodes of one frame summed; the heaviest node's callers stand for it.
  const byFrame = new Map<string, { count: number; heaviest: number; most: number }>();
  for (const [id, count] of self) {
    const node = byId.get(id)!;
    if (SPECIAL.has(node.callFrame.functionName)) continue;
    const key = name(node.callFrame);
    const f = byFrame.get(key) ?? { count: 0, heaviest: id, most: 0 };
    f.count += count;
    if (count > f.most) {
      f.most = count;
      f.heaviest = id;
    }
    byFrame.set(key, f);
  }
  const top = [...byFrame.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, TOP)
    .map(([frame, f]) => ({ frame, selfMs: Math.round(f.count * intervalMs), callers: callersOf(tree, f.heaviest, frame) }));
  const answers = (opts.answers ?? [])
    .filter((a) => a.at >= from && a.at <= to + 50)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 3);
  const gap = longestGap(profile, wall0, from, to);
  return {
    from,
    to,
    ms: Math.round(to - from),
    samples,
    expected: Math.round((to - from) / intervalMs),
    gcShare: samples ? gc / samples : 0,
    programShare: samples ? program / samples : 0,
    top,
    answers,
    gap: gap && { ms: Math.round(gap.ms), from: gap.from, to: gap.to, before: stackOf(tree, gap.beforeId), after: stackOf(tree, gap.afterId) },
  };
}

/** A profile's nodes by id, each node's parent, and how a frame is named. */
interface Tree {
  byId: Map<number, CpuProfile["nodes"][number]>;
  parent: Map<number, number>;
  name: (f: CallFrame) => string;
}

function treeOf(profile: CpuProfile, name: (f: CallFrame) => string): Tree {
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  return { byId: new Map(profile.nodes.map((n) => [n.id, n])), parent, name };
}

/** A node's callers, up to afk's own nearest frame; none where the frame is afk's own. */
function callersOf(tree: Tree, id: number, frame: string): string[] {
  const callers: string[] = [];
  if (ownFrame(frame)) return callers;
  for (let p = tree.parent.get(id); p !== undefined && callers.length < 6; p = tree.parent.get(p)) {
    const cf = tree.byId.get(p)!.callFrame;
    if (SPECIAL.has(cf.functionName)) break;
    const named = tree.name(cf);
    callers.push(named);
    if (ownFrame(named)) break;
  }
  return callers;
}

/** A sample's stack, as the line names it: its frame and its callers, or V8's own name for a sample outside code. */
function stackOf(tree: Tree, id: number): string {
  const cf = tree.byId.get(id)?.callFrame;
  if (!cf) return "unknown";
  if (SPECIAL.has(cf.functionName)) return cf.functionName;
  const frame = tree.name(cf);
  return [frame, ...callersOf(tree, id, frame)].join(" < ");
}

/** A stretch between two samples. */
type Gap = { ms: number; from: number; to: number; beforeId: number; afterId: number };

/** Each sample of a profile, by its node and when it was taken on `Date.now()`'s clock. */
function* samplesOf(profile: CpuProfile, wall0: number): Generator<{ wall: number; id: number }> {
  let t = profile.startTime;
  for (let i = 0; i < profile.samples.length; i++) {
    t += profile.timeDeltas[i] ?? 0;
    yield { wall: wall0 + (t - profile.startTime) / 1000, id: profile.samples[i] };
  }
}

/** The stretch from sample `a` to sample `b`, where more of the hold falls inside it than inside `gap`. */
function wider(gap: Gap | null, a: { wall: number; id: number }, b: { wall: number; id: number }, hold: { from: number; to: number }): Gap | null {
  const ms = Math.min(b.wall, hold.to) - Math.max(a.wall, hold.from);
  return ms > (gap?.ms ?? 0) ? { ms, from: a.wall, to: b.wall, beforeId: a.id, afterId: b.id } : gap;
}

/**
 * The longest stretch of `[from, to]` between two samples, measured inside
 * it, with the samples either side, which may fall outside it: the sample
 * after it is where the thread came back (AFK-13609).
 */
export function longestGap(profile: CpuProfile, wall0: number, from: number, to: number): Gap | null {
  let gap: Gap | null = null;
  let prev: { wall: number; id: number } | null = null;
  for (const sample of samplesOf(profile, wall0)) {
    if (prev) gap = wider(gap, prev, sample, { from, to });
    prev = sample;
  }
  return gap;
}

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
    if (SPECIAL.has(fnOf.get(id) ?? "")) continue;
    const frame = ownerOf(id) ?? "(no afk caller)";
    counts.set(frame, (counts.get(frame) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([frame, n]) => ({ frame, ms: Math.round((n * SAMPLE_US) / 1000) }));
}
/** A share as the line gives it. */
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** Top frames as a line gives them, each with its callers. */
function topWords(top: HoldReading["top"]): string {
  return top.map((t) => `${t.selfMs}ms ${t.frame}${t.callers.length ? ` < ${t.callers.join(" < ")}` : ""}`).join(" | ");
}

/**
 * A whole profile as a line gives it, from `wall0`, when it started: its
 * samples and the GC's and `(program)`'s shares, its top frames by self
 * time with their callers (`readHold` over its span), and its samples by
 * afk's nearest own frame (`byOwnFrame`), `NAMED` of them. The stall
 * profile's window and the promote profile's tick both read so.
 */
export function windowWords(profile: CpuProfile, wall0: number, named: Namer = nameFrame): string {
  const name = namedNow(profile, named);
  const span = (profile.endTime - profile.startTime) / 1000;
  const r = readHold(profile, wall0, wall0, wall0 + span, { name });
  const own = byOwnFrame(profile, name).slice(0, NAMED).map((o) => `${o.ms}ms ${o.frame}`).join(" | ");
  return `samples ${r.samples}, gc ${pct(r.gcShare)}, program ${pct(r.programShare)}; top ${topWords(r.top) || "none"}; by afk's own frame ${own || "none"}`;
}

/** The line a hold reads as. */
export function holdLine(r: HoldReading, extra: string): string {
  const top = topWords(r.top);
  const answers = r.answers.map((a) => `${a.by} ${a.rows} rows ${Math.round(a.bytes / 1024)}KB "${a.text.replace(/\s+/g, " ").trim().slice(0, 80)}"`).join(" | ");
  const gap = r.gap
    ? `; longest gap ${r.gap.ms}ms from ${new Date(r.gap.from).toISOString()} to ${new Date(r.gap.to).toISOString()}, after ${r.gap.before} | then ${r.gap.after}`
    : "; no sample inside it";
  const waited = pressureWords(r.pressure);
  return (
    `worst hold ${r.ms}ms from ${new Date(r.from).toISOString()} to ${new Date(r.to).toISOString()}${extra}:` +
    ` samples ${r.samples} of ${r.expected} expected, gc ${pct(r.gcShare)}, program ${pct(r.programShare)}${waited ? `, ${waited}` : ""};` +
    ` top ${top || "none"}; rows read inside it ${answers || "none"}${gap}`
  );
}

/* ---------------------------------------------------------------------------
 * Naming a frame in a built server: its chunk's source map where the build
 * wrote one, else the module the chunk holds at that line.
 * ------------------------------------------------------------------------- */

/**
 * The source maps kept parsed, at most, by the bytes of their JSON. Parsed, a
 * map holds about 19.5 times its JSON: on a pinned copy on 16 Dec 2026 the
 * build's 6,462 stripped maps, 51.2 MB of JSON, held 996 MB once all were
 * parsed and kept, and kept with no bound they grew a server's heap with each
 * window that named frames in chunks not yet named, 242 MB of a 604 MB heap
 * on that copy (AFK-14333). 2 MiB of JSON holds about 40 MB parsed, some 250
 * of the build's 8 KB average, more chunks than a hold's frames reach; a
 * whole window names its frames chunk by chunk (`namedAhead`), so a map
 * dropped here is parsed again at most once a naming. The oldest used goes
 * first, and the newest always stays, however large.
 */
export const MAPS_JSON_BYTES = 2 * 2 ** 20;
const maps = new Map<string, { map: SourceMap | null; bytes: number }>();
const modules = new Map<string, { at: number; id: string }[] | null>();

function pathOf(url: string): string | null {
  if (url.startsWith("file://")) return new URL(url).pathname;
  return url.startsWith("/") ? url : null;
}

/** A chunk's source map, parsed or kept, or null where it has none; what is kept stays within {@link MAPS_JSON_BYTES}. */
function mapOf(file: string): SourceMap | null {
  const had = maps.get(file);
  if (had) {
    maps.delete(file);
    maps.set(file, had);
    return had.map;
  }
  let map: SourceMap | null = null;
  let bytes = 0;
  try {
    if (existsSync(`${file}.map`)) {
      const text = readFileSync(`${file}.map`, "utf8");
      bytes = text.length;
      map = new SourceMap(JSON.parse(text));
    }
  } catch {
    map = null;
  }
  maps.set(file, { map, bytes });
  let total = 0;
  for (const e of maps.values()) total += e.bytes;
  for (const [k, e] of maps) {
    if (total <= MAPS_JSON_BYTES || k === file) break;
    maps.delete(k);
    total -= e.bytes;
  }
  return map;
}

/** The maps kept parsed: their chunks, oldest used first, how many, and their JSON's bytes. For the suite. */
export function keptMaps(): { files: string[]; count: number; jsonBytes: number } {
  let jsonBytes = 0;
  for (const e of maps.values()) jsonBytes += e.bytes;
  return { files: [...maps.keys()], count: maps.size, jsonBytes };
}

/** Where afk's source has a built frame, or the frame as the build names it. */
export function nameFrame(f: CallFrame): string {
  const fn = frameFunction(f.functionName) || "(anonymous)";
  const file = pathOf(f.url);
  const where = `${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1}`;
  if (!file || !file.includes(`${path.sep}.next${path.sep}`)) return `${fn} ${where}`;
  const entry = mapOf(file)?.findEntry(f.lineNumber, f.columnNumber);
  if (entry && "originalSource" in entry && entry.originalSource) {
    const source = entry.originalSource.replace(/^.*?(src\/|node_modules\/)/, "$1");
    return `${(entry as { name?: string }).name ?? fn} ${source}:${entry.originalLine + 1}`;
  }
  const mod = moduleAt(file, f.lineNumber, f.columnNumber);
  return mod ? `${fn} ${mod} (${path.basename(file)}:${f.lineNumber + 1}:${f.columnNumber + 1})` : `${fn} ${where}`;
}

/** The module a Turbopack chunk holds at a line and column: its `[project]/…` id, the nearest before that point. */
function moduleAt(file: string, line: number, column: number): string | null {
  let ids = modules.get(file);
  if (ids === undefined) {
    ids = null;
    try {
      const text = readFileSync(file, "utf8");
      ids = [...text.matchAll(/\[project\]\/[^"'\s]+/g)].map((m) => ({ at: m.index!, id: m[0].replace(/^\[project\]\//, "") }));
      const starts = [0];
      for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
      modules.set(`${file}\u0000lines`, starts.map((at) => ({ at, id: "" })));
    } catch {
      ids = null;
    }
    modules.set(file, ids);
  }
  if (!ids || ids.length === 0) return null;
  const starts = modules.get(`${file}\u0000lines`) ?? [];
  const offset = (starts[line]?.at ?? 0) + column;
  let found: string | null = null;
  for (const m of ids) {
    if (m.at > offset) break;
    found = m.id;
  }
  return found;
}

/* ---------------------------------------------------------------------------
 * The window: started as a lead begins, read at its end or as the process
 * exits inside it.
 * ------------------------------------------------------------------------- */

interface Window {
  session: Session;
  wall0: number;
  started: number;
  why: string;
  holds: { from: number; to: number; pressure?: Pressure | null }[];
  answers: Answer[];
  timer: ReturnType<typeof setTimeout>;
  startMs: number;
}

const g = globalThis as unknown as { __afkStallProfile?: Window | null; __afkStallProfileNaming?: Stopped | null; __afkStallLastBeat?: number; __afkStallProfileAfterHold?: number; __afkProfilerHeldBy?: string | null };

/** Whether a window is open, this file's or another's that holds the profiler. */
export function profiling(): boolean {
  return !!g.__afkStallProfile || !!g.__afkProfilerHeldBy;
}

/** Another profile holding the profiler, by name, or null once it lets go (`promote-profile.ts`, AFK-13771): no window here starts while one does. */
export function holdProfiler(by: string | null): void {
  g.__afkProfilerHeldBy = by;
}

/** Who asked for the statement being answered now: the route or the clock, or `other`. */
export function whoAsks(): string {
  const note = requestNote();
  if (note?.route) return note.route;
  const tick = tickingNow();
  return tick ? `clock ${tick.clock}` : "other";
}

/** The stall log's last beat (`stall-log.ts`): a hold not yet read ends now, from there. */
function pendingHold(threshold: number): { from: number; to: number } | null {
  const last = g.__afkStallLastBeat;
  const now = Date.now();
  return last !== undefined && now - last >= threshold ? { from: last, to: now } : null;
}

/**
 * Start a window of `ms` on this thread, once at a time: `why` says whose
 * start it is ("leads", "boots"). `by` names who asked for a statement now:
 * the route or the clock.
 */
export function startServerProfile(why: string, opts: { ms?: number; threshold?: number; dir?: string; by?: () => string; maxHeapMb?: number } = {}): void {
  if (profiling()) return;
  const heapMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const maxHeapMb = opts.maxHeapMb ?? MAX_HEAP_MB;
  if (heapMb > maxHeapMb) {
    log.info("stall-profile", `${why}: not profiled, since at a heap of ${heapMb}MB (past ${maxHeapMb}MB) the profiler's start would hold the thread too long`);
    return;
  }
  const t0 = performance.now();
  const session = new Session();
  try {
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.setSamplingInterval", { interval: SAMPLE_US });
    session.post("Profiler.start");
  } catch (e) {
    log.warn("stall-profile", `the profiler didn't start: ${(e as Error).message}`);
    return;
  }
  const wall0 = Date.now();
  const startMs = Math.round(performance.now() - t0);
  const w: Window = {
    session,
    wall0,
    started: wall0,
    why,
    holds: [],
    answers: [],
    startMs,
    timer: setTimeout(() => void endServerProfileAhead("its window ended", opts), opts.ms ?? PROFILE_MS),
  };
  w.timer.unref?.();
  g.__afkStallProfile = w;
  const by = opts.by ?? whoAsks;
  setAnswerTap((a) => {
    if (w.answers.length < 20_000) w.answers.push({ ...a, at: Date.now(), by: by() });
  });
}

/**
 * A hold no clock held, as the stall log read it with what collections took
 * of it: past `UNEXPLAINED_MS` with collections under half, off a standby
 * and with no window open, it opens one of `AFTER_HOLD_MS`, at most once in
 * `AFTER_HOLD_EVERY_MS` (AFK-6912). Whether it opened one.
 */
export function profileUnexplainedHold(
  hold: { ms: number; endedAt: number; gcMs: number | null; role: string },
  opts: { now?: number; ms?: number; dir?: string; maxHeapMb?: number } = {},
): boolean {
  if (hold.ms < UNEXPLAINED_MS || hold.role === "standby" || profiling()) return false;
  if (hold.gcMs !== null && hold.gcMs * 2 >= hold.ms) return false;
  const now = opts.now ?? Date.now();
  const last = g.__afkStallProfileAfterHold;
  if (last !== undefined && now - last < AFTER_HOLD_EVERY_MS) return false;
  g.__afkStallProfileAfterHold = now;
  const gc = hold.gcMs === null ? "gc unread" : `gc ${Math.round(hold.gcMs)}ms`;
  startServerProfile(`after a ${Math.round(hold.ms)}ms hold ending ${new Date(hold.endedAt).toISOString()} (${gc})`, {
    ms: opts.ms ?? AFTER_HOLD_MS,
    dir: opts.dir,
    maxHeapMb: opts.maxHeapMb ?? AFTER_HOLD_MAX_HEAP_MB,
  });
  return !!g.__afkStallProfile;
}

/** A hold the stall log saw, `[from, to]` on `Date.now()`'s clock, with what the container waited on across it. */
export function noteProfiledHold(from: number, to: number, pressure?: Pressure | null): void {
  g.__afkStallProfile?.holds.push({ from, to, pressure });
}

/** A window stopped, to be read and written by `writeWindow`. */
interface Stopped {
  w: Window;
  profile: CpuProfile | null;
  worst: Window["holds"][number] | undefined;
  head: string;
  threshold: number;
  dir?: string;
}

/** The window stopped now, its profile taken and its worst hold found, or null where none was open. */
function stopWindow(why: string, opts: { threshold?: number; dir?: string; pending?: { from: number; to: number } | null }): Stopped | null {
  const w = g.__afkStallProfile;
  if (!w) return null;
  g.__afkStallProfile = null;
  setAnswerTap(null);
  clearTimeout(w.timer);
  const threshold = opts.threshold ?? 500;
  const t0 = performance.now();
  let profile: CpuProfile | null = null;
  try {
    w.session.post("Profiler.stop", (err, r) => {
      if (!err) profile = (r as { profile: CpuProfile }).profile;
    });
    w.session.disconnect();
  } catch (e) {
    log.warn("stall-profile", `the profiler didn't stop: ${(e as Error).message}`);
  }
  const stopMs = Math.round(performance.now() - t0);
  const pending = opts.pending === undefined ? pendingHold(threshold) : opts.pending;
  // Only holds that began once the profiler ran: its own start's hold, and any before it, went unsampled (AFK-6912).
  const holds: Window["holds"] = [...w.holds, ...(pending ? [pending] : [])].filter((h) => h.from >= w.wall0);
  const worst = holds.sort((a, b) => b.to - b.from - (a.to - a.from))[0];
  const heapMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  const head = `${w.why}, ${why}: profiled ${Math.round((Date.now() - w.started) / 1000)} s (start ${w.startMs}ms, stop ${stopMs}ms, heap ${heapMb}MB, every ${SAMPLE_US / 1000}ms)`;
  return { w, profile, worst, head, threshold, dir: opts.dir };
}

/** A stopped window's words, its frames named by `name`, where it has a profile; the line is written here where no hold reached the threshold. */
function windowRead(s: Stopped, name: Namer, ahead?: string): { profile: CpuProfile; words: string } | null {
  if (!s.profile) {
    log.info("stall-profile", `${s.head}; no hold reached ${s.threshold}ms`);
    return null;
  }
  const { words, held } = readWindow(s.profile, s.w.wall0, s.worst, { threshold: s.threshold, answers: s.w.answers, name, ahead });
  if (!held) {
    log.info("stall-profile", `${s.head}; ${words}`);
    return null;
  }
  return { profile: s.profile, words };
}

/** A stopped window's line, its frames named by `name`, and its profile kept where a hold reached the threshold: synchronously, for a process about to exit. */
function writeWindow(s: Stopped, name: Namer, ahead?: string): void {
  const read = windowRead(s, name, ahead);
  if (!read) return;
  const t2 = performance.now();
  const kept = keep(read.profile, s.dir);
  log.info("stall-profile", `${s.head}; ${read.words}${kept ? `; kept as ${kept} in ${Math.round(performance.now() - t2)}ms` : ""}`);
}

/** {@link writeWindow}, its profile kept through `node:fs/promises`, for a window's timer: the profiles sit on a hub's shared volume, which a new leader's first calls wait on (AFK-14248). */
async function writeWindowAhead(s: Stopped, name: Namer, ahead?: string): Promise<void> {
  const read = windowRead(s, name, ahead);
  if (!read) return;
  const t2 = performance.now();
  const kept = await keepAhead(read.profile, s.dir);
  log.info("stall-profile", `${s.head}; ${read.words}${kept ? `; kept as ${kept} in ${Math.round(performance.now() - t2)}ms` : ""}`);
}

/**
 * End the window now, synchronously: the profiler stops, the worst hold past
 * `threshold` (500 ms) is read and its line written, and its profile kept.
 * A hold that has just ended and that the stall log hasn't read yet, as when
 * `lose()` exits straight after one, is read from the stall log's last beat
 * unless `pending` names it. A window already stopped whose frames are
 * still being named ahead (`endServerProfileAhead`) is written now too,
 * first, so a process exiting meanwhile still writes its line.
 */
export function endServerProfile(why: string, opts: { threshold?: number; dir?: string; pending?: { from: number; to: number } | null } = {}): void {
  const naming = g.__afkStallProfileNaming;
  g.__afkStallProfileNaming = null;
  if (naming) writeWindow(naming, nameFrame);
  const s = stopWindow(why, opts);
  if (s) writeWindow(s, nameFrame);
}

/**
 * End the window as its timer does: the profiler stops at once, and the line
 * is written once every frame of the profile has been named ahead across
 * turns of the loop (`namedAhead`), so the whole window's reading, which
 * names thousands of frames through hundreds of source maps (686 ms on a
 * pinned copy's boot window, 22,760 nodes), never holds the thread at once.
 */
export async function endServerProfileAhead(why: string, opts: { threshold?: number; dir?: string; pending?: { from: number; to: number } | null; name?: Namer } = {}): Promise<void> {
  // The timer drops this promise, so whatever fails in it is logged here (2.25).
  try {
    const s = stopWindow(why, opts);
    if (!s) return;
    if (!s.profile) return await writeWindowAhead(s, nameFrame);
    g.__afkStallProfileNaming = s;
    const t0 = performance.now();
    const { name, turns } = await namedAhead(s.profile, opts.name);
    if (g.__afkStallProfileNaming !== s) return;
    g.__afkStallProfileNaming = null;
    await writeWindowAhead(s, name, `, named ahead in ${Math.round(performance.now() - t0)}ms over ${turns} turn${turns === 1 ? "" : "s"}`);
  } catch (e) {
    g.__afkStallProfileNaming = null;
    log.warn("stall-profile", `the window's line wasn't written: ${(e as Error).message}`);
  }
}

/** The longest stretch `namedAhead` names frames for before it yields to the loop. */
export const NAME_AHEAD_MS = 20;

/**
 * Every frame of a profile named once by `name`, across turns of the loop,
 * yielding once a stretch passes `NAME_AHEAD_MS`, and a namer that answers
 * from what was named: `nameFrame` parses each chunk's source map at its
 * first frame, and a window's frames reach hundreds of them. It names them
 * chunk by chunk, so a map the kept maps' bound dropped is parsed again at
 * most once (`MAPS_JSON_BYTES`).
 */
export async function namedAhead(profile: CpuProfile, name: Namer = nameFrame): Promise<{ name: Namer; turns: number }> {
  const namer = remembered(name);
  let turns = 1;
  let t = performance.now();
  for (const node of byChunk(profile)) {
    if (SPECIAL.has(node.callFrame.functionName)) continue;
    namer({ ...node.callFrame, functionName: frameFunction(node.callFrame.functionName) });
    if (performance.now() - t < NAME_AHEAD_MS) continue;
    await new Promise((r) => setImmediate(r));
    turns++;
    t = performance.now();
  }
  return { name: namer, turns };
}

/**
 * Every frame of a profile named once by `name` now, chunk by chunk, and a
 * namer that answers from what was named: for a reading that names a whole
 * profile in one turn, as a promote tick's line and a window's at exit do,
 * so the kept maps' bound never parses a map again for each of its frames
 * (`MAPS_JSON_BYTES`, AFK-14333).
 */
export function namedNow(profile: CpuProfile, name: Namer = nameFrame): Namer {
  const namer = remembered(name);
  for (const node of byChunk(profile)) if (!SPECIAL.has(node.callFrame.functionName)) namer({ ...node.callFrame, functionName: frameFunction(node.callFrame.functionName) });
  return namer;
}

/** `name`, remembering what it named by frame. */
function remembered(name: Namer): Namer {
  const named = new Map<string, string>();
  return (f) => {
    const key = `${f.functionName}\u0000${f.url}\u0000${f.lineNumber}\u0000${f.columnNumber}`;
    let n = named.get(key);
    if (n === undefined) {
      n = name(f);
      named.set(key, n);
    }
    return n;
  };
}

/** A profile's nodes chunk by chunk, so each chunk's map is parsed at most once a naming (MAPS_JSON_BYTES). */
export function byChunk(profile: Pick<CpuProfile, "nodes">): CpuProfile["nodes"] {
  return [...profile.nodes].sort((a, b) => (a.callFrame.url < b.callFrame.url ? -1 : a.callFrame.url > b.callFrame.url ? 1 : 0));
}

/**
 * What a window's line says after its head, read off its profile from
 * `wall0`: the worst hold, `worst`, where it reached `threshold`, else that
 * none did, then the whole window (`windowWords`), each with how long its
 * reading held the thread; and whether the hold reached it, which keeps the
 * profile.
 */
export function readWindow(
  profile: CpuProfile,
  wall0: number,
  worst: { from: number; to: number; pressure?: Pressure | null } | undefined,
  opts: { threshold: number; answers: Answer[]; name?: Namer; ahead?: string },
): { words: string; held: boolean } {
  const name = namedNow(profile, opts.name ?? nameFrame);
  const tw = performance.now();
  const window = windowWords(profile, wall0, name);
  const whole = `whole window${opts.ahead ?? ""}, read in ${Math.round(performance.now() - tw)}ms: ${window}`;
  if (!worst || worst.to - worst.from < opts.threshold) return { words: `no hold reached ${opts.threshold}ms; ${whole}`, held: false };
  const t1 = performance.now();
  const reading = { ...readHold(profile, wall0, worst.from, worst.to, { name, answers: opts.answers }), pressure: worst.pressure };
  const readMs = Math.round(performance.now() - t1);
  return { words: `${holdLine(reading, `, read in ${readMs}ms`)}; ${whole}`, held: true };
}

/** The profile's file under `dir`, or the home's profiles. */
function profileFile(dir: string | undefined): { at: string; file: string } {
  const at = dir ?? path.join(/*turbopackIgnore: true*/ AFK_HOME, "profiles");
  return { at, file: path.join(/*turbopackIgnore: true*/ at, `leader-${new Date().toISOString().replace(/[:.]/g, "-")}.cpuprofile`) };
}

/** {@link keep} through `node:fs/promises`. */
async function keepAhead(profile: CpuProfile, dir: string | undefined): Promise<string | null> {
  try {
    const { at, file } = profileFile(dir);
    await mkdir(at, { recursive: true });
    await writeFile(file, JSON.stringify(scrubProfile(profile)));
    const names = (await readdir(at)).filter((f) => f.endsWith(".cpuprofile"));
    const dated: { f: string; t: number }[] = [];
    for (const f of names) dated.push({ f, t: (await stat(path.join(/*turbopackIgnore: true*/ at, f))).mtimeMs });
    for (const o of dated.sort((a, b) => b.t - a.t).slice(KEEP_FILES)) await rm(path.join(/*turbopackIgnore: true*/ at, o.f), { force: true });
    return file;
  } catch (e) {
    log.warn("stall-profile", `the profile wasn't kept: ${(e as Error).message}`);
    return null;
  }
}

/** The profile beside the home, the newest `KEEP_FILES` kept: synchronously, for a process about to exit. */
function keep(profile: CpuProfile, dir: string | undefined): string | null {
  try {
    const { at, file } = profileFile(dir);
    mkdirSync(at, { recursive: true });
    writeFileSync(file, JSON.stringify(scrubProfile(profile)));
    const old = readdirSync(at)
      .filter((f) => f.endsWith(".cpuprofile"))
      .map((f) => ({ f, t: statSync(path.join(at, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(KEEP_FILES);
    for (const o of old) rmSync(path.join(at, o.f), { force: true });
    return file;
  } catch (e) {
    log.warn("stall-profile", `the profile wasn't kept: ${(e as Error).message}`);
    return null;
  }
}
