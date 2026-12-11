import { constants as bufferConstants } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getHeapStatistics } from "node:v8";
import { FRAME_H, FRAME_W, LABEL, layoutClip } from "./clip-layout.ts";
import type { ClipMark } from "./domain/demo-deck";
import { removeTree } from "./remove-tree.ts";

const run = promisify(execFile);

/**
 * How much of ffmpeg's output the process composing a clip holds (AFK-8990):
 * a twelfth of its own heap, and never past the longest string V8 makes, as
 * src/lib/child-output.ts works the hub's out (and says why a twelfth). This
 * file runs flat on node in a runner, a job kit and a Mac, beside only the
 * files those name, so it carries its own copy, which
 * src/lib/child-output.test.ts runs against the hub's.
 */
export function childOutputBytes(heapLimit: number): number {
  return Math.min(bufferConstants.MAX_STRING_LENGTH, Math.floor(heapLimit / 12));
}

const CHILD_OUTPUT_BYTES = childOutputBytes(getHeapStatistics().heap_size_limit);

/** Words ahead of a child's error where its output passed {@link CHILD_OUTPUT_BYTES}; none for any other error. */
export function overrunOf(err: unknown): string {
  return (err as { code?: unknown } | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `its output passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: ` : "";
}

/**
 * Composing a journey's clip (AFK-518): AFK-517's `compose.py`, ported. The
 * probe's findings on AFK-516 are the reference for every number here, and
 * say why each step exists.
 *
 * Every source is placed on one wall clock: each recording's `zero` is the
 * epoch ms its first frame (or sample) was taken, and each mark the epoch ms
 * its step began, as the process driving it read `Date.now()`. The clip runs
 * from just before the first mark to a few seconds after the last; the
 * surfaces are laid out on one 1920×1080 frame at one scale per logical
 * pixel (`clip-layout.ts`, AFK-553), each labelled above; the audio is mixed into one track; stretches both still and silent are cut
 * down to a second; and the marks are remapped through the cuts.
 *
 * Two passes, as the probe ran it: a near-lossless intermediate the
 * detectors read, then the cut and the final encode — H.264 with
 * `+faststart`, so a browser can play it before it has the whole file.
 *
 * Homebrew's ffmpeg has no `drawtext`, so each label is a PNG strip
 * rendered from SVG and overlaid: by `sharp` on the server, and by the
 * runner's browser in a pod (`ClipLabels`, AFK-962).
 *
 * Only erasable TypeScript, imports carrying their `.ts`: the runner in a
 * pod composes with it, beside the recordings, with the pod's own ffmpeg.
 */

/** A recording of one surface. */
export interface ClipVideoSource {
  path: string;
  /** What the surface is, as its strip reads: "Till · iPhone 16". */
  label: string;
  /** Epoch ms of the file's t = 0. */
  zero: number;
  /**
   * Epoch ms the recording was told to stop, for a source that ends its file
   * then, a simulator's (AFK-3885). Where given, the file places itself: its
   * first frame is its own duration back from here, plus its start time, and
   * `zero` stands only where that is over `ANCHOR_SLACK_MS` from it. simctl
   * says "Recording started" late in a VM, and a picture placed by that runs
   * ahead of its taps.
   */
  stopped?: number;
  /**
   * A quarter turn, for a source recorded on its side: simctl writes a
   * landscape simulator in portrait, and `left` (`transpose=2`) puts a till
   * with its island on the left upright.
   */
  rotate?: "left" | "right";
  /**
   * The picture's turn over time, for a source that turns as it records
   * (AFK-677): each from `at` (epoch ms) until the next, the first holding
   * from before the file starts. A simulator that goes from upright to a
   * landscape till's grid is `none` then `left`. Ignored where `rotate` is
   * given. The surface's box fits every stretch, each centred in it.
   */
  turns?: ClipTurn[];
  /**
   * Device pixels per logical pixel (AFK-553): for a web surface, its
   * screencast's size over its viewport (1.25 for a 1280×800 one, AFK-1411),
   * and a simulator's own screen scale.
   * Its recorded size, after `rotate`, divided by this is its size in points
   * or CSS px, which is what puts every surface at one scale.
   */
  scale: number;
  /**
   * Where the surface was tapped (AFK-1864), for one with no page to draw a
   * cursor in, a simulator: each tap's point in the surface's logical pixels
   * (iOS points) and its epoch ms. The clip draws the browser's marker over
   * it, gliding to each tap and pulsing on it. Ignored on a source that
   * turns.
   */
  taps?: ClipTap[];
}

/** A tap on a surface, in its logical pixels, at epoch ms `at`. */
export interface ClipTap {
  at: number;
  x: number;
  y: number;
}

/** A turn of the picture: none, a quarter turn left or right, or a half turn (`flip`). */
export type ClipRotation = "none" | "left" | "right" | "flip";

export interface ClipTurn {
  at: number;
  rotate: ClipRotation;
}

/** A recording of sound alone — the process tap's WAV. */
export interface ClipAudioSource {
  path: string;
  /** Epoch ms of its first sample. */
  zero: number;
}

/** A step's start, in epoch ms. */
export interface ClipStepStamp {
  step: number;
  at: number;
}

/**
 * A stretch the run held still on purpose (AFK-3686): a step's end state,
 * held so a person can read it, from epoch ms `at` for `ms`. Never cut.
 */
export interface ClipHold {
  at: number;
  ms: number;
}

export interface ComposeInput {
  video: ClipVideoSource[];
  audio: ClipAudioSource[];
  marks: ClipStepStamp[];
  /** The run's holds, which survive the cuts. */
  holds?: ClipHold[];
  /** Where the clip is written. */
  out: string;
}

export interface ComposeResult {
  durationMs: number;
  marks: ClipMark[];
  /** The seconds cut, as `[start, end]` into the uncut window. */
  cuts: [number, number][];
  size: [number, number];
  /** The simulator source's timing (AFK-12848): the one source given `taps`, where there is one. */
  timing?: SurfaceTiming;
}

/**
 * The label's type (AFK-553, the approved mock-ups): flush with its surface's
 * left edge, shrinking to `LABEL_MIN` over a narrow surface and then
 * ellipsised, so it never spills onto a neighbour.
 */
const LABEL_FONT = 22;
const LABEL_MIN = 14;
const GROUND = "#1c1c1e";
const FPS = 25;
const CRF = 26;
/**
 * The final encode's x264 preset (AFK-543). The probe used `slow`; on eight of
 * 6 Oct 2026's demo clips `veryfast` at the same CRF came out ~16%
 * smaller with SSIM 0.9966 against the intermediate (slow: 0.9992), and
 * encoded in about half the time.
 */
const PRESET = "veryfast";
/** Kept before the first mark, and after the last (the last step's result, a bell included), or past its hold where that ends later. */
const LEAD_MS = 500;
const TAIL_MS = 4000;
/** A still and silent stretch longer than this is cut, keeping `KEEP` at each end. */
const FREEZE_MIN = 2.0;
const KEEP = 0.5;
/** Never cut from just before a mark to this long after it: a gliding cursor does not end a freeze. */
const GUARD_BEFORE = 0.2;
const GUARD_AFTER = 2.0;

/**
 * The tap marker, as `cursor.js` draws the browser's: a 26-point ring that
 * glides 450 ms to each tap, rests, pulses on the press, and fades once
 * idle. Drawn at the clip's one scale, so it is the size the browser's is.
 */
const MARKER_PT = 26;
const MARKER_GLIDE_MS = 450;
const MARKER_IDLE_MS = 2500;
const MARKER_PULSE_MS = 300;
/** Taps per overlay: each expression sums a term per tap, and ffmpeg's parser refuses past about 100 (AFK-1249). */
const TAPS_PER_OVERLAY = 20;

export function markerSvg(size: number, pulse: boolean): string {
  const r = size / 2;
  const ring = pulse ? r * 0.92 : r * 0.62;
  const stroke = Math.max(2, Math.round(size * (pulse ? 0.06 : 0.115)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
  <circle cx="${r}" cy="${r}" r="${ring}" fill="${pulse ? "none" : "rgba(244,63,94,.18)"}" stroke="#ffffff" stroke-opacity=".9" stroke-width="${stroke + 4}"/>
  <circle cx="${r}" cy="${r}" r="${ring}" fill="none" stroke="#f43f5e" stroke-width="${stroke}"/>
</svg>`;
}

/** One stretch of the marker: shown from `start` to `end` seconds, gliding from `from` to `to` over its first glide. */
export interface MarkerSpan {
  start: number;
  end: number;
  from: [number, number];
  to: [number, number];
  /** When the tap at `to` lands, in seconds: the pulse. */
  tap: number;
}

/**
 * The marker's stretches over the window from `T0`, in seconds, in the
 * surface's logical pixels: it glides to each tap from the last where that
 * one is still showing, and appears at the tap where not, then rests there
 * until the next glide begins or it goes idle. Taps outside the window are
 * dropped.
 */
export function markerSpans(taps: ClipTap[], T0: number, D: number): MarkerSpan[] {
  const glide = MARKER_GLIDE_MS / 1000;
  const idle = MARKER_IDLE_MS / 1000;
  const sorted = [...taps].sort((a, b) => a.at - b.at).filter((t) => t.at >= T0 && (t.at - T0) / 1000 <= D);
  const out: MarkerSpan[] = [];
  sorted.forEach((t, i) => {
    const tap = round3((t.at - T0) / 1000);
    const prev = out[out.length - 1];
    const next = sorted[i + 1];
    const shownUntil = next ? Math.min(tap + idle, round3((next.at - T0) / 1000 - glide)) : tap + idle;
    const glides = prev && prev.end >= tap - glide;
    const start = Math.max(0, round3(tap - glide));
    if (prev && prev.end > start) prev.end = start;
    out.push({ start, end: round3(Math.min(D, Math.max(shownUntil, tap + 0.1))), from: glides ? prev.to : [t.x, t.y], to: [t.x, t.y], tap });
  });
  return out.filter((sp) => sp.end > sp.start);
}

/**
 * The filters that draw a surface's taps onto the frame `[in]`, ending at
 * `[out]`: the marker's position an expression of `t` over each chunk of
 * spans, and the pulse shown at each tap. `ox`/`oy` is the surface's place on
 * the frame and `scale` the clip's frame pixels per logical pixel; `marker`
 * and `pulse` label the looped PNGs' streams, `size` their side.
 */
export function markerFilters(spans: MarkerSpan[], o: { ox: number; oy: number; scale: number; size: number; marker: string; pulse: string; in: string; out: string; tag: string }): string[] {
  if (spans.length === 0) return [`[${o.in}]null[${o.out}]`];
  const glide = MARKER_GLIDE_MS / 1000;
  const pulse = MARKER_PULSE_MS / 1000;
  const half = o.size / 2;
  const at = (v: number, axis: 0 | 1) => (axis === 0 ? o.ox : o.oy) + v * o.scale - half;
  const chunks: MarkerSpan[][] = [];
  for (let i = 0; i < spans.length; i += TAPS_PER_OVERLAY) chunks.push(spans.slice(i, i + TAPS_PER_OVERLAY));
  const k = chunks.length;
  const chains = [`[${o.marker}]split=${k}${chunks.map((_, j) => `[${o.tag}m${j}]`).join("")}`, `[${o.pulse}]split=${k}${chunks.map((_, j) => `[${o.tag}p${j}]`).join("")}`];
  let last = o.in;
  chunks.forEach((chunk, j) => {
    const pos = (axis: 0 | 1) =>
      chunk
        .map((sp) => {
          const a = at(sp.from[axis], axis).toFixed(1);
          const b = at(sp.to[axis], axis).toFixed(1);
          const move = a === b ? a : `${a}+(${b}-${a})*min(1\,(t-${sp.start.toFixed(3)})/${glide})`;
          return `between(t\,${sp.start.toFixed(3)}\,${sp.end.toFixed(3)})*(${move})`;
        })
        .join("+");
    const shown = chunk.map((sp) => `between(t\,${sp.start.toFixed(3)}\,${sp.end.toFixed(3)})`).join("+");
    const pulses = chunk.map((sp) => `between(t\,${sp.tap.toFixed(3)}\,${(sp.tap + pulse).toFixed(3)})`).join("+");
    const px = chunk.map((sp) => `between(t\,${sp.tap.toFixed(3)}\,${(sp.tap + pulse).toFixed(3)})*${at(sp.to[0], 0).toFixed(1)}`).join("+");
    const py = chunk.map((sp) => `between(t\,${sp.tap.toFixed(3)}\,${(sp.tap + pulse).toFixed(3)})*${at(sp.to[1], 1).toFixed(1)}`).join("+");
    const mid = `${o.tag}c${j}`;
    const end = j === k - 1 ? o.out : `${o.tag}d${j}`;
    chains.push(`[${last}][${o.tag}m${j}]overlay=x='${pos(0)}':y='${pos(1)}':eval=frame:shortest=1:enable='${shown}'[${mid}]`);
    chains.push(`[${mid}][${o.tag}p${j}]overlay=x='${px}':y='${py}':eval=frame:shortest=1:enable='${pulses}'[${end}]`);
    last = end;
  });
  return chains;
}

const ROTATIONS: Record<ClipRotation, string> = {
  none: "",
  left: "transpose=2,",
  right: "transpose=1,",
  flip: "hflip,vflip,",
};
const quarter = (r: ClipRotation) => r === "left" || r === "right";

/**
 * A source's stretches over the window `[0, D]` seconds from `T0`: one for
 * the whole of it unless `turns` says the picture turned inside it, then one
 * per turn, each on a frame boundary, with like neighbours merged.
 */
export function stretches(
  v: Pick<ClipVideoSource, "rotate" | "turns">,
  T0: number,
  D: number,
): { start: number; end: number; rotate: ClipRotation }[] {
  if (v.rotate || !v.turns?.length) return [{ start: 0, end: D, rotate: v.rotate ?? "none" }];
  const turns = [...v.turns]
    .sort((x, y) => x.at - y.at)
    .map((t) => ({ at: Math.round(((t.at - T0) / 1000) * FPS) / FPS, rotate: t.rotate }));
  const out = [{ start: 0, end: D, rotate: turns.filter((t) => t.at <= 0).pop()?.rotate ?? "none" }];
  for (const t of turns) {
    if (t.at <= 0 || t.at >= D) continue;
    if (t.at <= out[out.length - 1].start) out.pop(); // a later turn in the same frame stands
    const last = out[out.length - 1];
    if (t.rotate === last.rotate) last.end = D;
    else {
      last.end = t.at;
      out.push({ start: t.at, end: D, rotate: t.rotate });
    }
  }
  return out;
}

async function ffmpeg(args: string[]): Promise<string> {
  try {
    const { stderr } = await run("ffmpeg", args, { cwd: tmpdir(), maxBuffer: CHILD_OUTPUT_BYTES });
    return stderr;
  } catch (e) {
    const err = e as { stderr?: string; code?: string | number; message: string };
    if (err.code === "ENOENT") throw new Error("ffmpeg is not on this machine's PATH (brew install ffmpeg)");
    throw new Error(`ffmpeg failed: ${overrunOf(err)}${(err.stderr?.trim() || err.message).slice(-2000)}`);
  }
}

/**
 * How far a file's own end may put its start from where `zero` does before
 * `zero` is believed instead: a file cut short, or one simctl kept writing
 * past its stop, says nothing about when it began.
 */
const ANCHOR_SLACK_MS = 30_000;

/**
 * Epoch ms of the source's first frame, which is where ffmpeg starts its
 * input: `zero` as given, or for a source that says when it `stopped`, its
 * duration back from there plus its first frame's start time, read from the
 * file (AFK-3885).
 */
export async function firstFrameAt(v: Pick<ClipVideoSource, "path" | "zero" | "stopped">): Promise<number> {
  return (await placeFirstFrame(v)).at;
}

/**
 * Which anchor placed a source's first frame (AFK-12848): `stopped`, its
 * file's own duration back from when it was stopped, or `zero`, the start
 * line simctl's "Recording started" gave, where it says no stop or its end
 * is far from that line.
 */
export type FrameAnchor = "stopped" | "zero";

/** {@link firstFrameAt}, with the anchor that placed it. */
export async function placeFirstFrame(v: Pick<ClipVideoSource, "path" | "zero" | "stopped">): Promise<{ at: number; anchor: FrameAnchor }> {
  if (v.stopped === undefined) return { at: v.zero, anchor: "zero" };
  const [start, duration] = (await probe(v.path, "-select_streams v:0 -show_entries stream=start_time:format=duration", "default=nw=1:nk=1"))
    .split("\n")
    .map(Number);
  const first = Number.isFinite(start) && start > 0 ? start * 1000 : 0;
  if (!(duration > 0)) return { at: v.zero + first, anchor: "zero" };
  const origin = v.stopped - duration * 1000;
  return Math.abs(origin - v.zero) <= ANCHOR_SLACK_MS ? { at: origin + first, anchor: "stopped" } : { at: v.zero + first, anchor: "zero" };
}

/** A tap as the timing block reads it: its DOWN, the first frame after it that changed, and the gap between, in whole epoch ms and ms. */
export interface TapTiming {
  down: number;
  /** Null where no frame changed before the next tap or the file's end. */
  changed: number | null;
  gapMs: number | null;
}

/**
 * How a simulator's recording was placed on the wall clock, and how far
 * each tap's first visible effect came after it (AFK-12848): read where the
 * recording was composed, since its files go with the place that made it.
 */
export interface SurfaceTiming {
  zero: number;
  stopped: number | null;
  firstFrameAt: number;
  anchor: FrameAnchor;
  taps: TapTiming[];
}

/**
 * How a tap's first visible change is read from a simulator's recording
 * (AFK-13675). Each frame is decoded as yuv420p, at most `DIFF_WIDTH` px
 * wide, and cut into `DIFF_BLOCK` px squares. A pixel's difference is the
 * largest of its brightness's and its two colours', since red and green can
 * be equally bright. A square has changed where at least
 * `DIFF_BLOCK_PIXELS` of its pixels differ by more than `DIFF_PIXEL_FLOOR`
 * levels: a button's tint moves a whole square a few levels, where an
 * encoder's refinement of a still picture moves scattered pixels by one or
 * two. ffmpeg's `mpdecimate` at its own thresholds missed most taps' tint.
 */
const DIFF_WIDTH = 640;
const DIFF_BLOCK = 8;
const DIFF_PIXEL_FLOOR = 4;
const DIFF_BLOCK_PIXELS = 16;
/** A square that changed this close before a tap's DOWN is a change already under way, not the tap's. */
const UNDER_WAY_MS = 100;
/** A screen shows a tap a 60 fps frame after its DOWN at the soonest, so a change it shows sooner began without the tap (AFK-13869). */
const FRAME_MS = 1000 / 60;

/** A recording's frames as the detector reads them: `w` × `h` pixels, each side even. */
export interface FrameGrid {
  w: number;
  h: number;
}

/** One decoded yuv420p frame, `t` seconds after the file's first frame: its brightness plane, then its two colour planes at half size. */
export interface YuvFrame {
  t: number;
  px: Uint8Array;
}

/** The squares of `b` that changed from `a`, by index along the rows of squares. */
export function changedBlocks(a: Uint8Array, b: Uint8Array, grid: FrameGrid): Set<number> {
  const cols = Math.ceil(grid.w / DIFF_BLOCK);
  const counts = new Uint16Array(cols * Math.ceil(grid.h / DIFF_BLOCK));
  const u = grid.w * grid.h;
  const v = u + (grid.w * grid.h) / 4;
  for (let y = 0; y < grid.h; y++) {
    const row = Math.floor(y / DIFF_BLOCK) * cols;
    const half = (y >> 1) * (grid.w >> 1);
    for (let x = 0, i = y * grid.w; x < grid.w; x++, i++) {
      const c = half + (x >> 1);
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[u + c] - b[u + c]), Math.abs(a[v + c] - b[v + c]));
      if (d > DIFF_PIXEL_FLOOR) counts[row + Math.floor(x / DIFF_BLOCK)]++;
    }
  }
  const out = new Set<number>();
  counts.forEach((n, i) => n >= DIFF_BLOCK_PIXELS && out.add(i));
  return out;
}

/** The squares beside square `i`, its corners included. */
function neighbours(i: number, cols: number): number[] {
  const x = i % cols;
  const out: number[] = [];
  for (const dy of [-cols, 0, cols]) for (const dx of [-1, 0, 1]) if (x + dx >= 0 && x + dx < cols) out.push(i + dy + dx);
  return out;
}

/** One frame after a tap's DOWN: its time, the squares changed from the frame before, and those that differ from the frame shown at DOWN. */
interface FrameStep {
  t: number;
  changed: Set<number>;
  differs: Set<number>;
}

/**
 * Moves `tap`'s mask on with a frame (AFK-13675): each square of the mask
 * that changed takes the frame's time as its last change, and each square
 * that changed or differs from the frame at DOWN joins it where it is
 * joined, through such squares, to one that changed within `UNDER_WAY_MS`.
 * A moving edge steps into the next square as the one it left goes still,
 * and an edge that clips a square can move it past the floor over several
 * frames and in none alone. A square beside one that has come to rest stays
 * out. A square of the mask that changes again after coming to rest, as a
 * text cursor blinks, wakes (AFK-13869): beside it, only a square that
 * differs from the frame at DOWN without changing past the floor in this
 * frame joins, the fade's own edge, so the character typed beside the
 * cursor reads as the tap's.
 */
function growInto(tap: OpenTap, step: FrameStep, cols: number): void {
  const { mask, woken } = tap;
  const since = step.t - UNDER_WAY_MS / 1000;
  for (const i of step.changed) {
    const at = mask.get(i);
    if (at === undefined) continue;
    if (at <= since) woken.add(i);
    mask.set(i, step.t);
  }
  const queue = [...mask].filter(([, at]) => at > since).map(([i]) => i);
  for (const i of queue) {
    const joins = (n: number) => !mask.has(n) && (woken.has(i) ? step.differs.has(n) && !step.changed.has(n) : step.changed.has(n) || step.differs.has(n));
    const joined = neighbours(i, cols).filter(joins);
    joined.forEach((n) => {
      mask.set(n, step.t);
      if (woken.has(i)) woken.add(n);
    });
    queue.push(...joined);
  }
}

/**
 * The tap being read: its DOWN, the frame shown then, the squares a change
 * already under way holds, each with when it last changed, and those of
 * them that came to rest and changed again.
 */
interface OpenTap {
  index: number;
  down: number;
  reference: Uint8Array;
  mask: Map<number, number>;
  woken: Set<number>;
}

/**
 * Each tap's first visible change, in seconds from the file's first frame,
 * read from frames pushed in order (AFK-13675): the first frame after the
 * tap's DOWN, and before the next tap's, that differs from the frame shown
 * at DOWN in a square no change already under way holds. A square holds such
 * a change where it changed between frames in the `UNDER_WAY_MS` before
 * DOWN, or after DOWN changed, or came to differ from the frame at DOWN,
 * beside one that changed within that time. A frame within `FRAME_MS` of
 * DOWN is too soon to show the tap, so each square it differs in joins the
 * change under way, and the reading goes on past it (AFK-13869). `downs` is
 * in seconds, ascending; a tap with no such frame, or none shown at its
 * DOWN, reads null.
 */
export function tapChangeReader(downs: number[], grid: FrameGrid): { push(frame: YuvFrame): void; changes: (number | null)[] } {
  const cols = Math.ceil(grid.w / DIFF_BLOCK);
  const changes: (number | null)[] = downs.map(() => null);
  const recent: { t: number; blocks: Set<number> }[] = [];
  let prev: YuvFrame | null = null;
  let next = 0;
  let open: OpenTap | null = null;
  const nearDown = (t: number) => next < downs.length && t > downs[next] - UNDER_WAY_MS / 1000;
  function openTaps(t: number): void {
    while (next < downs.length && t > downs[next]) {
      const down = downs[next];
      const mask = new Map(recent.filter((r) => r.t > down - UNDER_WAY_MS / 1000).flatMap((r) => [...r.blocks].map((b) => [b, r.t] as const)));
      open = prev ? { index: next, down, reference: prev.px, mask, woken: new Set() } : null;
      next++;
    }
  }
  function read(frame: YuvFrame): void {
    if (!open || !prev) return;
    const differs = changedBlocks(open.reference, frame.px, grid);
    growInto(open, { t: frame.t, changed: changedBlocks(prev.px, frame.px, grid), differs }, cols);
    const mask = open.mask;
    if (frame.t - open.down < FRAME_MS / 1000) differs.forEach((b) => mask.has(b) || mask.set(b, frame.t));
    else if ([...differs].some((b) => !mask.has(b))) {
      changes[open.index] = frame.t;
      open = null;
    }
  }
  return {
    changes,
    push(frame) {
      openTaps(frame.t);
      read(frame);
      if (prev && nearDown(frame.t)) recent.push({ t: frame.t, blocks: changedBlocks(prev.px, frame.px, grid) });
      prev = frame;
    },
  };
}

/** The size a recording's frames are read at: its own, or `DIFF_WIDTH` wide, each side even. */
function gridOf(width: number, height: number): FrameGrid {
  const w = Math.min(width, DIFF_WIDTH) & ~1;
  return { w, h: Math.max(2, Math.round((height * w) / width / 2) * 2) };
}

/** Each video frame's time in seconds from the first, read from the file's packets without decoding them. */
async function frameTimes(file: string): Promise<number[]> {
  const times = (await probe(file, "-select_streams v:0 -show_entries packet=pts_time"))
    .split("\n")
    .map(Number)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  return times.map((t) => t - times[0]);
}

/** Decodes `file` to yuv420p frames at `grid`'s size, one by one in the order shown, handing each to `each`. */
function yuvFrames(file: string, grid: FrameGrid, each: (px: Uint8Array) => void): Promise<void> {
  const size = (grid.w * grid.h * 3) / 2;
  const args = ["-hide_banner", "-v", "error", "-noautorotate", "-i", file, "-an", "-fps_mode", "passthrough",
    "-vf", `scale=${grid.w}:${grid.h}:flags=area,format=yuv420p`, "-f", "rawvideo", "-"];
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
    let frame = new Uint8Array(size);
    let filled = 0;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      for (let at = 0; at < chunk.length; ) {
        const take = Math.min(size - filled, chunk.length - at);
        frame.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === size) {
          each(frame);
          frame = new Uint8Array(size);
          filled = 0;
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
    child.on("error", (e: NodeJS.ErrnoException) => reject(e.code === "ENOENT" ? new Error("ffmpeg is not on this machine's PATH (brew install ffmpeg)") : e));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed: ${stderr.trim() || `exit ${code}`}`))));
  });
}

/** Each tap's first visible change in `file` (AFK-13675), as {@link tapChangeReader} reads it, in seconds from its first frame. */
async function tapChanges(file: string, downs: number[]): Promise<(number | null)[]> {
  const [width, height] = (await probe(file, "-select_streams v:0 -show_entries stream=width,height")).split(",").map(Number);
  const times = await frameTimes(file);
  const grid = gridOf(width, height);
  const reader = tapChangeReader(downs, grid);
  let n = 0;
  await yuvFrames(file, grid, (px) => {
    if (n < times.length) reader.push({ t: times[n], px });
    n++;
  });
  return reader.changes;
}

/** The timing of the one source given taps, a simulator's, as a compose result spreads it: a browser's clip runs no pass of this (AFK-12848). */
async function simulatorTiming(video: ClipVideoSource[]): Promise<{ timing?: SurfaceTiming }> {
  const simulator = video.find((v) => v.taps !== undefined);
  return simulator ? { timing: await surfaceTiming(simulator) } : {};
}

/** A simulator source's timing block (AFK-12848): its anchors as read and placed, and each tap's gap. */
export async function surfaceTiming(v: Pick<ClipVideoSource, "path" | "zero" | "stopped" | "taps">): Promise<SurfaceTiming> {
  const placed = await placeFirstFrame(v);
  const downs = (v.taps ?? []).map((t) => t.at).sort((a, b) => a - b);
  const changes = downs.length > 0 ? await tapChanges(v.path, downs.map((d) => (d - placed.at) / 1000)) : [];
  const taps = downs.map((down, i): TapTiming => {
    const t = changes[i];
    return t === null ? { down: Math.round(down), changed: null, gapMs: null } : { down: Math.round(down), changed: Math.round(placed.at + t * 1000), gapMs: Math.round(placed.at + t * 1000 - down) };
  });
  return { zero: v.zero, stopped: v.stopped ?? null, firstFrameAt: placed.at, anchor: placed.anchor, taps };
}

async function probe(file: string, entries: string, of = "csv=p=0"): Promise<string> {
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", ...entries.split(" "), "-of", of, file], { cwd: tmpdir(), maxBuffer: CHILD_OUTPUT_BYTES });
    return stdout.trim();
  } catch (e) {
    // A spawn that never started carries an empty stderr, so the reason is the error's own.
    const err = e as { stderr?: string; code?: string | number; message: string };
    if (err.code === "ENOENT") throw new Error("ffprobe is not on this machine's PATH (brew install ffmpeg)");
    throw new Error(`ffprobe could not read ${file}: ${(err.stderr?.trim() || err.message).slice(-500)}`);
  }
}

export function labelSvg(width: number, height: number, text: string, font: number, ground: boolean): string {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  ${ground ? `<rect width="100%" height="100%" fill="${GROUND}"/>` : ""}
  <text x="0" y="${Math.round(height * 0.68)}" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-weight="600" font-size="${font}" fill="#f2f2f2">${esc}</text>
</svg>`;
}

/**
 * What draws a surface's label strip from its SVG: `sharp` on the server
 * (`clip-compose.ts`) and in a Mac job (`job-compose.ts`, AFK-3651), and the
 * runner's own browser in a pod, which has no `sharp` (AFK-962).
 */
export interface ClipLabels {
  /** How wide the SVG's ink draws: its right edge, from the left. */
  inkWidth(svg: string): Promise<number>;
  /** The SVG as a PNG at `out`. */
  png(svg: string, out: string): Promise<void>;
}

/** As much of `sharp` as a label takes, so this file names no package. */
export interface SharpLike {
  (input: Buffer): {
    trim(): { toBuffer(o: { resolveWithObject: true }): Promise<{ info: { width: number; trimOffsetLeft?: number } }> };
    png(): { toFile(out: string): Promise<unknown> };
  };
}

/** Labels drawn by `sharp`, loaded by `load` at the first label, so a run that draws none never loads it. */
export function sharpLabelsOf(load: () => Promise<SharpLike>): ClipLabels {
  return {
    async inkWidth(svg) {
      const { info } = await (await load())(Buffer.from(svg)).trim().toBuffer({ resolveWithObject: true });
      return info.width - (info.trimOffsetLeft ?? 0);
    },
    async png(svg, out) {
      await (await load())(Buffer.from(svg)).png().toFile(out);
    },
  };
}

/** How wide `text` draws at `font`, measured by rendering it: its ink's right edge. */
async function inkWidth(labels: ClipLabels, text: string, font: number): Promise<number> {
  return labels.inkWidth(labelSvg(4000, LABEL, text, font, false));
}

/** The largest size from `LABEL_FONT` to `LABEL_MIN` at which `text` fits `width`, else `text` ellipsised at `LABEL_MIN`. */
export async function fitLabel(text: string, width: number, labels: ClipLabels): Promise<{ text: string; font: number }> {
  for (let font = LABEL_FONT; font >= LABEL_MIN; font--) {
    if ((await inkWidth(labels, text, font)) <= width) return { text, font };
  }
  const chars = [...text];
  let lo = 0;
  let hi = chars.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if ((await inkWidth(labels, `${chars.slice(0, mid).join("").trimEnd()}…`, LABEL_MIN)) <= width) lo = mid;
    else hi = mid - 1;
  }
  return { text: `${chars.slice(0, lo).join("").trimEnd()}…`, font: LABEL_MIN };
}

/** A surface's label strip — `label.cjs`. */
async function labelStrip(labels: ClipLabels, out: string, width: number, text: string): Promise<void> {
  const fitted = await fitLabel(text, width, labels);
  await labels.png(labelSvg(width, LABEL, fitted.text, fitted.font, true), out);
}

/** `[start, end]` spans a detector logged; one still open at the end runs to `end`. */
export function spans(log: string, startKey: string, endKey: string, end: number): [number, number][] {
  const starts = [...log.matchAll(new RegExp(`${startKey}: ?([\\d.]+)`, "g"))].map((m) => Number(m[1]));
  const ends = [...log.matchAll(new RegExp(`${endKey}: ?([\\d.]+)`, "g"))].map((m) => Number(m[1]));
  return starts.map((s, i) => [s, ends[i] ?? end]);
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const even = (n: number) => Math.round(n / 2) * 2;

/**
 * What to cut, in seconds into the uncut window: every stretch both frozen
 * and silent for over `FREEZE_MIN`, less `KEEP` at each end, less every
 * mark's guard, less every hold (AFK-3686), and nothing under 0.3 s.
 */
export function planCuts(
  freezes: [number, number][],
  silences: [number, number][],
  markOffsets: number[],
  holds: [number, number][] = [],
): [number, number][] {
  const cuts: [number, number][] = [];
  for (const [fs, fe] of freezes) {
    for (const [ss, se] of silences) {
      const s = Math.max(fs, ss);
      const e = Math.min(fe, se);
      if (e - s > FREEZE_MIN) cuts.push([round3(s + KEEP), round3(e - KEEP)]);
    }
  }
  const guards = [...markOffsets.map((t) => [t - GUARD_BEFORE, t + GUARD_AFTER] as const), ...holds];
  const minus = (span: [number, number]): [number, number][] => {
    let out = [span];
    for (const [hs, he] of guards) {
      out = out.flatMap(([s, e]) =>
        ([[s, Math.min(e, hs)], [Math.max(s, he), e]] as [number, number][]).filter(([a, b]) => b - a > 0.05),
      );
    }
    return out;
  };
  return cuts
    .flatMap(minus)
    .filter(([s, e]) => e - s > 0.3)
    .map(([s, e]) => [round3(s), round3(e)] as [number, number])
    .sort((a, b) => a[0] - b[0]);
}

/**
 * The most cuts one `select` takes (AFK-1249). ffmpeg's expression parser
 * nests a sum one level per term and refuses past about 100 ("Cannot
 * allocate memory"); a 37-minute drive cuts more than that.
 */
const CUTS_PER_SELECT = 50;

/**
 * The filter that drops the cuts: a chain of `select`s (or `aselect`s), each
 * dropping up to `CUTS_PER_SELECT` of them. A select leaves timestamps alone,
 * so every one reads the uncut window's `t`, and the caller re-times after.
 */
export function cutFilter(filter: "select" | "aselect", cuts: [number, number][]): string {
  const chunks: [number, number][][] = [];
  for (let i = 0; i < cuts.length; i += CUTS_PER_SELECT) chunks.push(cuts.slice(i, i + CUTS_PER_SELECT));
  if (chunks.length === 0) chunks.push([]);
  return chunks
    .map((chunk) => `${filter}='not(${chunk.map(([s, e]) => `between(t,${s},${e})`).join("+") || "0"})'`)
    .join(",");
}

/** A time in the uncut window, in the cut clip. */
export function remap(t: number, cuts: [number, number][]): number {
  return t - cuts.reduce((sum, [s, e]) => (t > s ? sum + (Math.min(e, t) - s) : sum), 0);
}

/**
 * Compose a clip at `out`. Throws with ffmpeg's own words on failure, and
 * may leave a partial file at `out`, so a caller replacing a clip writes to
 * a path of its own and renames on success.
 */
export async function composeClip(input: ComposeInput, labels: ClipLabels): Promise<ComposeResult> {
  if (input.video.length === 0) throw new Error("no video source — a clip needs at least one surface");
  if (input.marks.length === 0) throw new Error("no marks — a clip runs from its first step to its last");
  const marks = [...input.marks].sort((a, b) => a.at - b.at);
  const T0 = marks[0].at - LEAD_MS;
  // A last step longer than the tail keeps its hold, and a second after it (AFK-3686).
  const T1 = Math.max(marks[marks.length - 1].at + TAIL_MS, ...(input.holds ?? []).map((h) => h.at + h.ms + 1000));
  const D = (T1 - T0) / 1000;
  const work = await mkdtemp(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-clip-"));
  try {
    // ---- pass 1: align every source to T0, lay out, label, mix ----
    const logical: { w: number; h: number; density: number }[] = [];
    const parts = input.video.map((v) => stretches(v, T0, D));
    const recorded: [number, number][] = [];
    for (const [i, v] of input.video.entries()) {
      const [w0, h0] = (await probe(v.path, "-select_streams v -show_entries stream=width,height"))
        .split("\n")[0]
        .split(",")
        .map(Number);
      if (!w0 || !h0) throw new Error(`${v.path} has no video stream`);
      if (!(v.scale > 0)) throw new Error(`${v.path} needs its scale, device pixels per logical pixel`);
      recorded.push([w0, h0]);
      // The box fits every stretch: as wide as the widest, as tall as the tallest.
      const turned = parts[i].some((p) => quarter(p.rotate));
      const upright = parts[i].some((p) => !quarter(p.rotate));
      const w = Math.max(turned ? h0 : 0, upright ? w0 : 0);
      const h = Math.max(turned ? w0 : 0, upright ? h0 : 0);
      logical.push({ w: w / v.scale, h: h / v.scale, density: v.scale });
    }
    const layout = layoutClip(logical);
    const firsts = await Promise.all(input.video.map(firstFrameAt));
    const inputs: string[] = [];
    const chains: string[] = [];
    const n = input.video.length;
    input.video.forEach((v, i) => {
      inputs.push("-i", v.path);
      const off = (T0 - firsts[i]) / 1000; // seconds into this file at T0; negative where it starts late
      const pre = off < 0 ? `tpad=start_duration=${(-off).toFixed(3)}:start_mode=clone,` : "";
      const { w, h } = layout.surfaces[i];
      // A VFR source (simctl) ends at its last change: hold the last frame, then make it CFR.
      const head =
        `[${i}:v]${pre}tpad=stop_mode=clone:stop_duration=${(D + 5).toFixed(3)},fps=${FPS},` +
        `trim=start=${Math.max(off, 0).toFixed(3)}:duration=${D.toFixed(3)},setpts=PTS-STARTPTS,`;
      const part = parts[i];
      if (part.length === 1) {
        chains.push(`${head}${ROTATIONS[part[0].rotate]}scale=${w}:${h}:flags=lanczos,setsar=1[s${i}]`);
        return;
      }
      // A source that turns: each stretch turned upright and scaled at the
      // clip's one scale, centred in the box, and the stretches joined again.
      const [w0, h0] = recorded[i];
      const k = part.length;
      chains.push(`${head}split=${k}${part.map((_, j) => `[p${i}_${j}]`).join("")}`);
      part.forEach((p, j) => {
        const [pw, ph] = quarter(p.rotate) ? [h0, w0] : [w0, h0];
        const sw = Math.min(w, even((pw / v.scale) * layout.scale));
        const sh = Math.min(h, even((ph / v.scale) * layout.scale));
        chains.push(
          `[p${i}_${j}]trim=start=${p.start.toFixed(3)}:end=${p.end.toFixed(3)},setpts=PTS-STARTPTS,` +
            `${ROTATIONS[p.rotate]}scale=${sw}:${sh}:flags=lanczos,` +
            `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${GROUND.replace("#", "0x")},setsar=1[q${i}_${j}]`,
        );
      });
      chains.push(`${part.map((_, j) => `[q${i}_${j}]`).join("")}concat=n=${k}:v=1:a=0[s${i}]`);
    });
    for (const [i, v] of input.video.entries()) {
      const png = path.join(/*turbopackIgnore: true*/ work, `label${i}.png`);
      await labelStrip(labels, png, layout.surfaces[i].w, v.label);
      inputs.push("-loop", "1", "-i", png);
    }
    chains.push(`color=c=${GROUND.replace("#", "0x")}:s=${FRAME_W}x${FRAME_H}:r=${FPS}:d=${D.toFixed(3)}[b0]`);
    layout.surfaces.forEach(({ x, y }, i) => {
      chains.push(`[b${2 * i}][s${i}]overlay=${x}:${y}:eof_action=repeat[b${2 * i + 1}]`);
      chains.push(
        `[b${2 * i + 1}][${n + i}:v]overlay=${x}:${y - LABEL}:shortest=1` + (i === n - 1 ? "[t0]" : `[b${2 * i + 2}]`),
      );
    });
    // Each tapped surface's marker (AFK-1864), over everything, its PNGs the inputs after the audio's.
    const tapped = input.video.map((v, i) => ({ v, i })).filter(({ v, i }) => v.taps?.length && parts[i].length === 1 && parts[i][0].rotate === "none");
    const markerInputs: string[] = [];
    if (tapped.length === 0) chains.push("[t0]null[v]");
    else {
      const size = even(Math.max(16, MARKER_PT * layout.scale));
      const first = 2 * n + input.audio.length;
      for (const [j, pulse] of [false, true].entries()) {
        const png = path.join(/*turbopackIgnore: true*/ work, `marker${j}.png`);
        await labels.png(markerSvg(size, pulse), png);
        markerInputs.push("-loop", "1", "-i", png);
      }
      const t = tapped.length;
      chains.push(`[${first}:v]split=${t}${tapped.map((_, j) => `[mk${j}]`).join("")}`);
      chains.push(`[${first + 1}:v]split=${t}${tapped.map((_, j) => `[pk${j}]`).join("")}`);
      let drawn = "t0";
      tapped.forEach(({ v, i }, j) => {
        const placed = layout.surfaces[i];
        const out = j === t - 1 ? "v" : `t${j + 1}`;
        chains.push(...markerFilters(markerSpans(v.taps!, T0, D), { ox: placed.x, oy: placed.y, scale: layout.scale, size, marker: `mk${j}`, pulse: `pk${j}`, in: drawn, out, tag: `s${i}` }));
        drawn = out;
      });
    }

    let audioIn: string[] = [];
    input.audio.forEach((a, j) => {
      const k = 2 * n + j;
      inputs.push("-i", a.path);
      const lag = Math.round(a.zero - T0); // ms after T0 the audio starts
      const head = lag > 0 ? `adelay=${lag}:all=1,` : `atrim=start=${(-lag / 1000).toFixed(3)},asetpts=PTS-STARTPTS,`;
      chains.push(
        `[${k}:a]aresample=48000,aformat=channel_layouts=stereo,${head}apad,atrim=duration=${D.toFixed(3)}[a${j}]`,
      );
      audioIn.push(`[a${j}]`);
    });
    if (audioIn.length === 0) {
      chains.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${D.toFixed(3)}[a0]`);
      audioIn = ["[a0]"];
    }
    chains.push(
      audioIn.join("") + (audioIn.length > 1 ? `amix=inputs=${audioIn.length}:normalize=0[a]` : "anull[a]"),
    );

    inputs.push(...markerInputs);
    const raw = path.join(/*turbopackIgnore: true*/ work, "raw.mkv");
    await ffmpeg([
      "-y", "-v", "error", ...inputs, "-filter_complex", chains.join(";"), "-map", "[v]", "-map", "[a]",
      "-t", D.toFixed(3), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "10", "-c:a", "pcm_s16le", raw,
    ]);

    // ---- pass 2: find still and silent stretches, cut them, remap the marks ----
    const log = await ffmpeg([
      "-v", "info", "-i", raw, "-vf", `freezedetect=n=0.001:d=${FREEZE_MIN}`,
      "-af", `silencedetect=n=-45dB:d=${FREEZE_MIN}`, "-f", "null", "-",
    ]);
    const offsets = marks.map((m) => (m.at - T0) / 1000);
    const cuts = planCuts(
      spans(log, "freeze_start", "freeze_end", D),
      spans(log, "silence_start", "silence_end", D),
      offsets,
      (input.holds ?? []).map((h) => [(h.at - T0) / 1000, (h.at + h.ms - T0) / 1000] as [number, number]),
    );
    await ffmpeg([
      "-y", "-v", "error", "-i", raw,
      "-vf", `${cutFilter("select", cuts)},setpts=N/${FPS}/TB`,
      "-af", `${cutFilter("aselect", cuts)},asetpts=N/SR/TB`,
      "-c:v", "libx264", "-preset", PRESET, "-crf", String(CRF), "-pix_fmt", "yuv420p", "-profile:v", "high",
      "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-f", "mp4", input.out,
    ]);
    const duration = Number(await probe(input.out, "-show_entries format=duration"));
    return {
      durationMs: Math.round(duration * 1000),
      marks: marks.map((m, i) => ({ step: m.step, offsetMs: Math.round(remap(offsets[i], cuts) * 1000) })),
      cuts,
      size: [FRAME_W, FRAME_H],
      ...(await simulatorTiming(input.video)),
    };
  } finally {
    await removeTree(work);
  }
}
