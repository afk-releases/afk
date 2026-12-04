import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import type { ClipAudioSource, ClipHold, ClipTap, ClipVideoSource, ComposeInput, ComposeResult, SurfaceTiming, TapTiming } from "./clip-core.ts";
import { declaredTestIds, type BlobEntry } from "./journey-test.ts";
import { imageKind, isStillResource, readStillRun, STILL_MAX } from "./still-blob.ts";

/*
 * What a journey's slow run left (AFK-1861), read and composed (AFK-3519).
 *
 * The same reading runs in three places: on a Mac's afk, over the directory
 * Colima's container wrote; in a cell, in the record pod's `compose`
 * container (`runner/record-compose.mts`); and in a simulator journey's own
 * Mac job, after its run (`job-compose.ts`, AFK-3651). So a client's files
 * are never parsed on a shared hub. So this module is erasable TypeScript whose
 * imports carry their `.ts`, and it reads a zip itself rather than through
 * an `unzip` that a runner image doesn't carry.
 */

/* ---------- the blob report ---------- */

export interface BlobEvent {
  method: string;
  params?: Record<string, unknown>;
}

/** A test's last attempt, as its blob report tells it: how it ended and its top-level named steps. */
export interface BlobRun {
  status: string;
  workerIndex: number;
  startTime: number;
  duration: number;
  steps: { title: string; at: number; error: string | null }[];
  /** How many top-level steps it ran past `STEPS_MAX`, which aren't kept (AFK-8998). */
  stepsCut: number;
  errors: string[];
}

/**
 * The most top-level steps a run's reading keeps (AFK-8998): each is a
 * chapter of its clip, a mark on the clip's filter graph and an entry of
 * `journey_recordings.steps`, which the journey's page lists one by one.
 * The longest journey recorded on Dev Squad's hub had 12 steps (76
 * recordings to 24 Nov 2026), so this is room for one about sixteen times
 * as long. Past it the rest are cut, and the last chapter says how many
 * (`stepsCutWords`), so a person sees the recording ran on rather than
 * losing it whole.
 */
export const STEPS_MAX = 200;

/** The chapter a cut recording ends on, saying how many steps past `STEPS_MAX` it ran (AFK-8998). */
export const stepsCutWords = (cut: number) => `…and ${cut} more step${cut === 1 ? "" : "s"}, past the ${STEPS_MAX} a recording keeps`;

/**
 * Read one test's last attempt from a blob report's events: the test named
 * `name`, in `file` where the report says so. Null where no test by that
 * name ran. Its steps are its top-level `test.step`s, in order, each with
 * the error it ended on.
 */
export function readBlobRun(events: BlobEvent[], test: { file: string; name: string }): BlobRun | null {
  const projects = events.filter((e) => e.method === "onProject").map((e) => (e.params as { project?: { suites?: BlobEntry[] } }).project ?? {});
  // Which test is the journey's, as a landing's report reads it (AFK-3754).
  const ids = declaredTestIds(projects, test);
  const begun = events.filter((e) => e.method === "onTestBegin" && ids.has((e.params as { testId: string }).testId));
  const last = begun.at(-1);
  if (!last) return null;
  const result = (last.params as { result: { id: string; workerIndex: number; startTime: number } }).result;
  const ended = events.find((e) => e.method === "onTestEnd" && (e.params as { result: { id: string } }).result.id === result.id);
  const end = ended ? (ended.params as { result: { status: string; duration: number; errors?: { message?: string }[] } }).result : null;
  const errorsOf = new Map<string, string>();
  for (const e of events) {
    if (e.method !== "onStepEnd") continue;
    const p = e.params as { resultId: string; step: { id: string; error?: { message?: string } } };
    if (p.resultId === result.id && p.step.error) errorsOf.set(p.step.id, p.step.error.message ?? "it failed");
  }
  const all = events
    .filter((e) => {
      if (e.method !== "onStepBegin") return false;
      const p = e.params as { resultId: string; step: { category?: string; parentStepId?: string } };
      return p.resultId === result.id && p.step.category === "test.step" && !p.step.parentStepId;
    })
    .map((e) => {
      const s = (e.params as { step: { id: string; title: string; startTime: number } }).step;
      return { title: s.title, at: s.startTime, error: errorsOf.get(s.id) ?? null };
    });
  return {
    status: end?.status ?? "interrupted",
    workerIndex: result.workerIndex,
    startTime: result.startTime,
    duration: end?.duration ?? 0,
    steps: all.slice(0, STEPS_MAX),
    stepsCut: Math.max(0, all.length - STEPS_MAX),
    errors: (end?.errors ?? []).map((x) => x.message ?? "").filter(Boolean),
  };
}

/* ---------- what the slow run left in `out` ---------- */

/*
 * `out` is written by the product's own code, in its container, so afk reads
 * it as it reads a check's report (AFK-3086): only plain files, never
 * through a link, never a fifo, each within a size, and all of it off the
 * server's thread. The container has exited before any of it is read, so
 * nothing can swap an entry after it is checked.
 */

/**
 * The most of one file in `out` afk reads: a blob report's zip, or the
 * kit's list of recordings. Each is read whole into the memory of what
 * composes the clip, a cell's compose container or a Mac's job, and a zip
 * unpacked beside it, so this bounds that memory. A blob report past it is
 * named as such (`OUT_FILE_PAST`), never read as a test that didn't run.
 */
export const OUT_FILE_MAX = 64 * 1024 ** 2;
/** Why a run reads as never run where a blob report was past `OUT_FILE_MAX` (AFK-8998). */
export const OUT_FILE_PAST = `its blob report was past the ${OUT_FILE_MAX / 1024 ** 2} MiB afk reads of one, so its run couldn't be read`;

/** The plain files directly in `dir`, by name; none where `dir` is a link or not a directory. */
export async function plainFilesIn(dir: string): Promise<string[]> {
  const st = await lstat(/*turbopackIgnore: true*/ dir).catch(() => null);
  if (!st?.isDirectory()) return [];
  return (await readdir(/*turbopackIgnore: true*/ dir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
}

/** A plain file read whole, or null: a link, a fifo, anything else or one past `max` is not read. */
export async function readPlainFile(file: string, max = OUT_FILE_MAX): Promise<Buffer | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > max) return null;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** JSON lines, each parsed; a line that isn't JSON is skipped. */
export function jsonLines<T>(text: string): T[] {
  return text.split("\n").flatMap((l) => {
    if (!l.trim()) return [];
    try {
      return [JSON.parse(l) as T];
    } catch {
      return [];
    }
  });
}

/**
 * The entries of a zip held in memory whose names `want` takes, each
 * unpacked in memory, stored or deflated, no further than `max` in all.
 * Read from the central directory, as unzip reads it; an entry it can't
 * read is left out, and a zip it can't read at all has none.
 */
export function zipEntries(zip: Buffer, want: (name: string) => boolean, max = OUT_FILE_MAX): { name: string; data: Buffer }[] {
  const out: { name: string; data: Buffer }[] = [];
  // The end of central directory record: its signature, within the last 64 KiB and its own 22 bytes.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return out;
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  let total = 0;
  for (let n = 0; n < count && at + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) break;
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    at += 46 + nameLen + extraLen + commentLen;
    if (!want(name) || total + size > max || local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) continue;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + packed);
    if (body.length !== packed) continue;
    try {
      const data = method === 0 ? Buffer.from(body) : method === 8 ? inflateRawSync(body, { maxOutputLength: Math.max(1, max - total) }) : null;
      if (!data) continue;
      total += data.length;
      out.push({ name, data });
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * Every event of every blob report in `out/blob`: each plain zip's `.jsonl`
 * entries read straight out of it into memory, so nothing is unpacked onto
 * disk where the run could have left a link.
 */
export async function blobEvents(out: string): Promise<BlobEvent[]> {
  const dir = path.join(/*turbopackIgnore: true*/ out, "blob");
  const events: BlobEvent[] = [];
  for (const zip of (await plainFilesIn(dir)).filter((f) => f.endsWith(".zip"))) {
    const bytes = await readPlainFile(path.join(/*turbopackIgnore: true*/ dir, zip));
    if (!bytes) continue;
    for (const e of zipEntries(bytes, (n) => n.endsWith(".jsonl"))) events.push(...jsonLines<BlobEvent>(e.data.toString("utf8")));
  }
  return events;
}

/** Whether `out/blob` holds a zip past `OUT_FILE_MAX`, which `blobEvents` passes over unread (AFK-8998). */
export async function blobPast(out: string): Promise<boolean> {
  const dir = path.join(/*turbopackIgnore: true*/ out, "blob");
  for (const zip of (await plainFilesIn(dir)).filter((f) => f.endsWith(".zip"))) {
    const st = await lstat(/*turbopackIgnore: true*/ path.join(dir, zip)).catch(() => null);
    if (st?.isFile() && st.size > OUT_FILE_MAX) return true;
  }
  return false;
}

/** A recorded page, as the kit wrote its line. */
export interface KitSource {
  path: string;
  zero: number;
  scale: number;
  viewport: { width: number; height: number };
  worker: number;
}

/**
 * The pages the kit recorded during one attempt: on its worker, begun
 * inside its window, each a plain file directly in `out` by its name.
 */
export async function sourcesOf(out: string, run: Pick<BlobRun, "workerIndex" | "startTime" | "duration">): Promise<KitSource[]> {
  const names = await plainFilesIn(out);
  const plain = new Set(names);
  const listed: KitSource[] = [];
  for (const f of names.filter((n) => n.startsWith("sources-") && n.endsWith(".jsonl"))) {
    const text = await readPlainFile(path.join(/*turbopackIgnore: true*/ out, f));
    if (text) listed.push(...jsonLines<KitSource>(text.toString("utf8")));
  }
  return listed
    .filter((s) => typeof s.path === "string" && s.worker === run.workerIndex && s.zero >= run.startTime - 1000 && s.zero <= run.startTime + run.duration)
    .filter((s) => plain.has(path.basename(s.path)))
    .map((s) => ({ ...s, path: path.join(/*turbopackIgnore: true*/ out, path.basename(s.path)) }));
}

/**
 * The most holds a run's lists are read for, which bounds the clip's cut
 * list and filter graph: the kit holds each top-level step's end once, and
 * a run's reading keeps `STEPS_MAX` steps, so five times that is room a
 * run's own holds can't pass while its steps fit (AFK-8998); a run past it
 * has its last chapter say its steps were cut.
 */
const HOLDS_MAX = 5 * STEPS_MAX;

/**
 * The stretches the kit held a step's end state still during one attempt
 * (AFK-3686), as `holds-<pid>.jsonl` lists them in `out`: each its epoch ms
 * and length, on the attempt's worker and inside its window, as
 * `sourcesOf` takes its pages, so another test's or attempt's hold never
 * stretches the clip. Lines that aren't one are skipped.
 */
export async function holdsOf(out: string, run: Pick<BlobRun, "workerIndex" | "startTime" | "duration">): Promise<ClipHold[]> {
  const holds: ClipHold[] = [];
  for (const f of (await plainFilesIn(out)).filter((n) => n.startsWith("holds-") && n.endsWith(".jsonl"))) {
    const text = await readPlainFile(path.join(/*turbopackIgnore: true*/ out, f));
    for (const h of jsonLines<{ at?: unknown; ms?: unknown; worker?: unknown }>(text?.toString("utf8") ?? "")) {
      if (holds.length >= HOLDS_MAX) return holds;
      if (!h || typeof h.at !== "number" || typeof h.ms !== "number" || !(h.ms > 0 && h.ms <= 60_000)) continue;
      if (h.worker !== run.workerIndex || h.at < run.startTime || h.at > run.startTime + run.duration) continue;
      holds.push({ at: h.at, ms: h.ms });
    }
  }
  return holds;
}

/** A step as a replay times it (AFK-4637): its title and how long it took. */
export interface TimedStep {
  title: string;
  ms: number;
}

/**
 * Each top-level step's time (AFK-4637): from its start to the next step's
 * start, and the last to the run's end, never below zero.
 */
export function stepTimes(run: Pick<BlobRun, "startTime" | "duration" | "steps">): TimedStep[] {
  const end = run.startTime + run.duration;
  return run.steps.map((s, i) => ({ title: s.title, ms: Math.max(0, Math.round((run.steps[i + 1]?.at ?? end) - s.at)) }));
}

/** The step a failed run failed in, numbered, or null where it failed outside any. */
export function failedStepOf(run: BlobRun): string | null {
  const i = run.steps.findIndex((s) => s.error);
  return i < 0 ? null : `${i + 1}. ${run.steps[i].title}`;
}

/* ---------- what a simulator's recording left (AFK-1864) ---------- */

/** The simulator's recording, as `simtaps.mjs` wrote it: t = 0 and pixels per point, and when it was stopped once it was (AFK-3885). */
interface SimStart {
  zero: number;
  scale: number | null;
  stopped?: number;
}

/**
 * The most taps a recording's log is read for, which bounds the marker's
 * filter graph, an overlay each (`clip-core.ts`): 25 a step at `STEPS_MAX`
 * steps. Past it the rest go unmarked, and the clip's last chapter says how
 * many (`tapsCutWords`, AFK-8998).
 */
export const TAPS_MAX = 25 * STEPS_MAX;

/** The chapter a recording ends on where taps went unmarked past `TAPS_MAX` (AFK-8998). */
export const tapsCutWords = (cut: number) => `…and ${cut} more tap${cut === 1 ? "" : "s"} afk didn't mark, past the ${TAPS_MAX.toLocaleString("en-GB")} a recording marks`;

/**
 * The taps `simtaps.mjs` logged, as the marker draws them: each touch's
 * press DOWN, and each swipe at its start, in points. Lines that aren't one
 * are skipped.
 */
export function tapsOf(text: string): ClipTap[] {
  return tapsCounted(text).taps;
}

/** The taps as `tapsOf` reads them, and how many past `TAPS_MAX` it didn't (AFK-8998). */
export function tapsCounted(text: string): { taps: ClipTap[]; cut: number } {
  const out: ClipTap[] = [];
  let cut = 0;
  for (const e of jsonLines<{ at?: unknown; kind?: unknown; x?: unknown; y?: unknown }>(text)) {
    if ((e.kind !== "down" && e.kind !== "swipe") || ![e.at, e.x, e.y].every((n) => typeof n === "number" && Number.isFinite(n))) continue;
    if (out.length >= TAPS_MAX) cut++;
    else out.push({ at: e.at as number, x: e.x as number, y: e.y as number });
  }
  return { taps: out, cut };
}

/** The sound tap's first sample, as `aptap` printed it, or null where nothing made a sound or it wasn't granted. */
export function firstSampleOf(log: string): number | null {
  const m = /first_sample_epoch_ms=(\d{10,16})/.exec(log);
  return m ? Number(m[1]) : null;
}

/**
 * The simulator surface a Mac's recording left in `out`, with its taps, and
 * its sound where the Mac granted it: null where it made no video. Every
 * file is read as `out`'s others are, plain files only.
 */
export async function simulatorSurface(out: string, label: string): Promise<{ video: ClipVideoSource; audio: ClipAudioSource[]; taps: number; tapsCut: number } | null> {
  const plain = new Set(await plainFilesIn(out));
  if (!plain.has("sim.mp4") || !plain.has("sim.json")) return null;
  const start = await readPlainFile(path.join(/*turbopackIgnore: true*/ out, "sim.json"), 4096);
  let sim: SimStart;
  try {
    sim = JSON.parse(start?.toString("utf8") ?? "") as SimStart;
  } catch {
    return null;
  }
  if (typeof sim.zero !== "number" || !Number.isFinite(sim.zero)) return null;
  const tapsText = plain.has("taps.jsonl") ? await readPlainFile(path.join(/*turbopackIgnore: true*/ out, "taps.jsonl")) : null;
  const { taps, cut: tapsCut } = tapsCounted(tapsText?.toString("utf8") ?? "");
  const audio: ClipAudioSource[] = [];
  const aptap = plain.has("aptap.log") ? await readPlainFile(path.join(/*turbopackIgnore: true*/ out, "aptap.log"), 1024 ** 2) : null;
  const first = firstSampleOf(aptap?.toString("utf8") ?? "");
  if (first !== null && plain.has("sound.wav")) audio.push({ path: path.join(/*turbopackIgnore: true*/ out, "sound.wav"), zero: first });
  const scale = typeof sim.scale === "number" && sim.scale > 0 ? sim.scale : 3;
  const stopped = typeof sim.stopped === "number" && Number.isFinite(sim.stopped) && sim.stopped > sim.zero ? { stopped: sim.stopped } : {};
  return { video: { path: path.join(/*turbopackIgnore: true*/ out, "sim.mp4"), label, zero: sim.zero, ...stopped, scale, taps }, audio, taps: taps.length, tapsCut };
}

/* ---------- the recording, composed ---------- */

/** A step as a recording keeps it: its title and where its chapter starts in the clip. */
export interface RecordedStep {
  title: string;
  offsetMs: number;
}

/**
 * What a slow run's directory came to, wherever it was read (AFK-3519):
 * - `no-run`: its test never ran;
 * - `failed`: it ran and failed, in the step named where it failed in one,
 *   with the error the report gave (null where it gave none, so the run's
 *   own output says why);
 * - `no-pages`: it passed, but the kit recorded no page of a journey with a
 *   browser surface: a replay's pass, which runs no kit, with each step's
 *   time (AFK-4637);
 * - `no-simulator`: it passed, but left no recording of its simulator
 *   (AFK-3651);
 * - `recorded`: the clip composed at the path asked for, with its length,
 *   each step's chapter, the simulator taps marked on it where it has one,
 *   and each step's time as the run took it, which a simulator journey's
 *   replay judges (AFK-4638), and the simulator's timing where it has one:
 *   how its first frame was placed and each tap's gap to the first frame it
 *   changed (AFK-12848);
 * - `read`: a terminal or http run, read where it ran and not composed, so
 *   what it came to is in run.json beside it (`record-read.ts`, AFK-3699).
 */
export type RecordingResult =
  | { kind: "no-run"; why?: string }
  | { kind: "read" }
  | { kind: "failed"; failedStep: string | null; error: string | null; steps: RecordedStep[] }
  | { kind: "no-pages"; timed?: TimedStep[] }
  | { kind: "no-simulator" }
  | { kind: "recorded"; durationMs: number; steps: RecordedStep[]; taps?: number; timed?: TimedStep[]; timing?: SurfaceTiming };

/**
 * A journey's surfaces as its clip labels them (AFK-1864): its browser's
 * name, null where it has none, and its simulator's, with the device, null
 * where it has none. A run read without them is a browser journey's.
 */
export interface SurfaceLabels {
  browser: string | null;
  simulator: string | null;
}

/**
 * Read what a slow run left in `out` and compose its clip at `clip`: the
 * test's last attempt from its blob report, the pages the kit recorded
 * during it, the simulator's screen, taps and sound where it has one, a
 * chapter at each top-level step. `passed` is whether the run itself ended
 * 0, since a test can pass in a run that didn't.
 */
export async function composeRecording(
  out: string,
  test: { file: string; name: string },
  clip: string,
  passed: boolean,
  compose: (input: ComposeInput) => Promise<ComposeResult>,
  labels: SurfaceLabels = { browser: "", simulator: null },
): Promise<RecordingResult> {
  const run = readBlobRun(await blobEvents(out).catch(() => []), test);
  if (!run) return (await blobPast(out)) ? { kind: "no-run", why: OUT_FILE_PAST } : { kind: "no-run" };
  // Each chapter, and a last one where steps were cut (AFK-8998).
  const steps = (offsets: number[], end: number) => [
    ...run.steps.map((s, i) => ({ title: s.title, offsetMs: offsets[i] ?? 0 })),
    ...(run.stepsCut > 0 ? [{ title: stepsCutWords(run.stepsCut), offsetMs: end }] : []),
  ];
  if (run.status !== "passed" || !passed) {
    return { kind: "failed", failedStep: failedStepOf(run), error: run.steps.find((s) => s.error)?.error ?? run.errors[0] ?? null, steps: steps(run.steps.map((s) => s.at - run.startTime), run.duration) };
  }
  const sources = await sourcesOf(out, run);
  if (labels.browser !== null && sources.length === 0) return { kind: "no-pages", timed: stepTimes(run) };
  const sim = labels.simulator !== null ? await simulatorSurface(out, labels.simulator) : null;
  if (labels.simulator !== null && !sim) return { kind: "no-simulator" };
  // A journey on more than one surface names each by what a person calls it (AFK-1864).
  const pageLabel = (s: KitSource) => (sim && labels.browser ? `${labels.browser} · ` : "") + `${s.viewport.width}×${s.viewport.height}`;
  const composed = await compose({
    video: [...sources.map((s) => ({ path: s.path, label: pageLabel(s), zero: s.zero, scale: s.scale })), ...(sim ? [sim.video] : [])],
    audio: sim?.audio ?? [],
    marks: run.steps.map((s, i) => ({ step: i + 1, at: s.at })),
    holds: await holdsOf(out, run),
    out: clip,
  });
  const offsets = run.steps.map((_, i) => composed.marks.find((m) => m.step === i + 1)?.offsetMs ?? 0);
  const tapsCut = sim?.tapsCut ? [{ title: tapsCutWords(sim.tapsCut), offsetMs: composed.durationMs }] : [];
  return { kind: "recorded", durationMs: composed.durationMs, steps: [...steps(offsets, composed.durationMs), ...tapsCut], ...(sim ? { taps: sim.taps, ...simTiming(composed) } : {}), timed: stepTimes(run) };
}

/** The simulator's timing as composing measured it (AFK-12848), to spread into a recording that has a simulator. */
const simTiming = (composed: ComposeResult): { timing?: SurfaceTiming } => (composed.timing ? { timing: composed.timing } : {});

/** The clip, and what the run came to, as a cell's `compose` writes them and they come back (AFK-3519). */
export const COMPOSED_CLIP = "clip.mp4";
export const COMPOSED_RESULT = "result.json";

/**
 * The most a recording's result may be, as the hub reads it back from a
 * cell, which guards the hub's heap: afk's own result holds at most
 * `STEPS_MAX` and two chapters and as many timed steps, each title cut to 300
 * characters, about 130 KB (370 KB where every title is three-byte
 * characters), and a simulator's timing block of at most `TAPS_MAX` taps,
 * each three whole numbers of ms, about 310 KB (AFK-12848): about 690 KB at
 * most, so a result past it isn't afk's (AFK-8998).
 */
export const RESULT_MAX_BYTES = 1024 ** 2;

/**
 * A recording's result as the hub reads it back from a cell (AFK-3519) or a Mac job (AFK-3651): the
 * shape `RecordingResult` declares, its strings cut short, or null. It was
 * written by afk's own code in the cell, from files a client's code wrote,
 * so it is read as untrusted all the same.
 */
export function recordingResultOf(v: unknown): RecordingResult | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : null);
  const stepsOf = (x: unknown): RecordedStep[] | null => {
    if (!Array.isArray(x)) return null;
    const out: RecordedStep[] = [];
    // A result's own cut chapters (steps, taps) ride past STEPS_MAX; anything longer is cut here and said (AFK-8998).
    if (x.length > STEPS_MAX + 2) x = [...x.slice(0, STEPS_MAX), { title: stepsCutWords(x.length - STEPS_MAX), offsetMs: Number((x[STEPS_MAX] as { offsetMs?: unknown } | null)?.offsetMs) || 0 }];
    for (const s of x as unknown[]) {
      const t = s && typeof s === "object" ? (s as Record<string, unknown>) : null;
      if (!t || typeof t.title !== "string" || typeof t.offsetMs !== "number" || !Number.isFinite(t.offsetMs)) return null;
      out.push({ title: t.title.slice(0, 300), offsetMs: Math.max(0, Math.round(t.offsetMs)) });
    }
    return out;
  };
  if (o.kind === "no-pages") {
    const timed = timedOf(o.timed);
    return timed ? { kind: "no-pages", timed } : { kind: "no-pages" };
  }
  if (o.kind === "no-run") return typeof o.why === "string" ? { kind: "no-run", why: o.why.slice(0, 300) } : { kind: "no-run" };
  if (o.kind === "no-simulator" || o.kind === "read") return { kind: o.kind };
  if (o.kind === "failed") {
    const steps = stepsOf(o.steps);
    return steps ? { kind: "failed", failedStep: str(o.failedStep, 300), error: str(o.error, 4_000), steps } : null;
  }
  if (o.kind === "recorded") {
    const steps = stepsOf(o.steps);
    if (!steps || typeof o.durationMs !== "number" || !Number.isFinite(o.durationMs) || o.durationMs < 0) return null;
    const taps = typeof o.taps === "number" && Number.isSafeInteger(o.taps) && o.taps >= 0 ? { taps: o.taps } : {};
    const timed = timedOf(o.timed);
    return { kind: "recorded", durationMs: Math.round(o.durationMs), steps, ...taps, ...(timed ? { timed } : {}), ...timingPart(o.timing) };
  }
  return null;
}

/** A number as whole ms, or null where it isn't a finite number. */
const wholeMs = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);

/** Whole ms, or null as written: undefined where it is neither. */
const msOrNull = (v: unknown): number | null | undefined => (v === null ? null : (wholeMs(v) ?? undefined));

const ANCHORS = new Set<unknown>(["stopped", "zero"]);

/** One tap of a timing block, or null where it isn't one. */
function tapTimingOf(t: unknown): TapTiming | null {
  const r = (t ?? {}) as Record<string, unknown>;
  const down = wholeMs(r.down);
  const changed = msOrNull(r.changed);
  const gapMs = msOrNull(r.gapMs);
  if (down === null) return null;
  if ([changed, gapMs].includes(undefined)) return null;
  return { down, changed: changed!, gapMs: gapMs! };
}

/**
 * A simulator's timing block as a Mac job hands it back (AFK-12848), or
 * null where it isn't one, so a bad block loses only itself: whole epoch ms
 * and ms, the anchor from its two, and at most `TAPS_MAX` taps, as many as
 * the job reads.
 */
export function timingOf(x: unknown): SurfaceTiming | null {
  const o = (x ?? {}) as Record<string, unknown>;
  const zero = wholeMs(o.zero);
  const firstFrameAt = wholeMs(o.firstFrameAt);
  const stopped = msOrNull(o.stopped);
  const taps = Array.isArray(o.taps) ? o.taps.slice(0, TAPS_MAX).map(tapTimingOf) : [null];
  const bad = [zero === null, firstFrameAt === null, stopped === undefined, !ANCHORS.has(o.anchor), taps.includes(null)];
  if (bad.some(Boolean)) return null;
  return { zero: zero!, stopped: stopped!, firstFrameAt: firstFrameAt!, anchor: o.anchor as SurfaceTiming["anchor"], taps: taps as TapTiming[] };
}

/** The block as a result spreads it: `{ timing }`, or nothing where it isn't one. */
function timingPart(x: unknown): { timing?: SurfaceTiming } {
  const timing = timingOf(x);
  return timing ? { timing } : {};
}

/** Step times as a cell hands them back (AFK-4637), or null where they aren't a list of them. */
export function timedOf(x: unknown): TimedStep[] | null {
  if (!Array.isArray(x)) return null;
  // Cut to STEPS_MAX as a run's reading is, rather than lost whole (AFK-8998).
  if (x.length > STEPS_MAX) x = x.slice(0, STEPS_MAX);
  const out: TimedStep[] = [];
  for (const s of x as unknown[]) {
    const t = s && typeof s === "object" ? (s as Record<string, unknown>) : null;
    if (!t || typeof t.title !== "string" || typeof t.ms !== "number" || !Number.isFinite(t.ms)) return null;
    out.push({ title: t.title.slice(0, 300), ms: Math.max(0, Math.round(t.ms)) });
  }
  return out;
}

/* ---------- a still, taken where it ran (AFK-3519) ---------- */

/** The screenshot a place that reads a still's run where it ran leaves in `out`, beside result.json. */
export const COMPOSED_STILL = "still";

/**
 * What a still's run came to, wherever it was read:
 * - `no-run`: its test never ran;
 * - `failed`: the test ended other than passed, with its first error;
 * - `no-attachment`: it passed but attached nothing by the name asked for;
 * - `not-image`: what it attached isn't a PNG, JPEG or WebP of at most 16 MiB;
 * - `taken`: the image is at {@link COMPOSED_STILL}, of this kind.
 */
export type StillResult =
  | { kind: "no-run" }
  | { kind: "failed"; status: string; error: string | null }
  | { kind: "no-attachment" }
  | { kind: "not-image" }
  | { kind: "taken"; ext: string; mediaType: string };

/**
 * The attachment's bytes: inline, or read out of a blob zip in `out/blob`
 * straight into memory, from a `resources/` entry by its plain name alone,
 * so nothing the run wrote is unpacked onto disk or followed.
 */
export async function stillAttachmentBytes(out: string, a: { base64?: string; path?: string }): Promise<Buffer | null> {
  if (typeof a.base64 === "string") {
    const b = Buffer.from(a.base64, "base64");
    return b.length > 0 && b.length <= STILL_MAX ? b : null;
  }
  if (!isStillResource(a.path)) return null;
  const dir = path.join(/*turbopackIgnore: true*/ out, "blob");
  for (const zip of (await plainFilesIn(dir)).filter((f) => f.endsWith(".zip"))) {
    const bytes = await readPlainFile(path.join(/*turbopackIgnore: true*/ dir, zip));
    const [entry] = bytes ? zipEntries(bytes, (n) => n === a.path, STILL_MAX) : [];
    if (entry && entry.data.length > 0) return entry.data;
  }
  return null;
}

/** Read a still's run in `out` and write its image to `still`: the test's last attempt and the attachment it made by `name`. */
export async function takeStillFrom(out: string, test: { file: string; name: string }, name: string, still: string, write: (file: string, bytes: Buffer) => Promise<void>): Promise<StillResult> {
  const run = readStillRun(await blobEvents(out).catch(() => []), test, name);
  if (!run) return { kind: "no-run" };
  if (run.status !== "passed") return { kind: "failed", status: run.status, error: run.errors[0] ?? null };
  if (!run.attachment) return { kind: "no-attachment" };
  const bytes = await stillAttachmentBytes(out, run.attachment);
  const kind = bytes ? imageKind(bytes) : null;
  if (!bytes || !kind) return { kind: "not-image" };
  await write(still, bytes);
  return { kind: "taken", ...kind };
}

/** A still's result as the hub reads it back from a cell: the shape `StillResult` declares, or null. */
export function stillResultOf(v: unknown): StillResult | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.kind === "no-run" || o.kind === "no-attachment" || o.kind === "not-image") return { kind: o.kind };
  if (o.kind === "failed" && typeof o.status === "string") return { kind: "failed", status: o.status.slice(0, 40), error: typeof o.error === "string" ? o.error.slice(0, 4_000) : null };
  if (o.kind === "taken") {
    const k = [{ ext: "png", mediaType: "image/png" }, { ext: "jpg", mediaType: "image/jpeg" }, { ext: "webp", mediaType: "image/webp" }].find((x) => x.ext === o.ext && x.mediaType === o.mediaType);
    return k ? { kind: "taken", ...k } : null;
  }
  return null;
}
