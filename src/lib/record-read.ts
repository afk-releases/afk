import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { EXCHANGES_MAX, exchangeLine, exchangesOf, scrubbed } from "./http-record.ts";
import { blobEvents, readBlobRun, readPlainFile, STEPS_MAX, type BlobRun } from "./journey-blob.ts";
import { HTTP_LOG, TERMINAL_OUT, TERMINAL_TIMING } from "./journey-surfaces.ts";
import { makeRules, redactText, type Rules } from "./redaction.ts";
import { readTerminal, type TerminalChunk, type TerminalEvent, type TerminalRun } from "./terminal-cast.ts";

/*
 * A terminal or http journey's slow run, read where it ran (AFK-3699).
 *
 * In a cell the pod's `compose` container reads what the product's code
 * left, as it composes a browser's clip (AFK-3519): busybox `script`'s
 * output and its delays, the blob report and the proxy's log. It parses
 * them there, redacts them by afk's patterns, since afk's own secrets never
 * enter a cell, and writes only afk's own JSON ({@link COMPOSED_RUN}): the
 * terminal's commands and output, the test's last attempt and the scrubbed
 * exchanges. The hub reads that as untrusted ({@link readRunOf}), redacts
 * it again by every rule it holds, and re-times it into a cast, as it does
 * a Colima run's.
 * ------------------------------------------------------------------------- */

/** What a cell's compose writes beside result.json for a terminal or http run. */
export const COMPOSED_RUN = "run.json";
/**
 * The most of a terminal's output kept, as on Colima: what bounds the cast
 * a person's page loads and the hub's heap as it re-times it. Past it the
 * rest is cut and the terminal ends on afk's line saying so (`cutTerminal`,
 * AFK-8998).
 */
export const TERMINAL_MAX_BYTES = 16 * 1024 ** 2;
/** The most run.json may be, as the hub reads it back: a capped terminal, its JSON and the exchanges. */
export const READ_RUN_MAX_BYTES = 48 * 1024 ** 2;
/** The most of busybox `script`'s timing read: a line of about 11 bytes a chunk, so room for about 760,000. */
const TIMING_MAX_BYTES = 8 * 1024 ** 2;
/**
 * The most terminal events a run keeps, which bounds the objects the hub
 * builds as it reads one back, each an event of a few dozen bytes beside its
 * text, to a few tens of MiB. The timing file holds more chunks than this
 * only where the output came in very small reads. Past it the rest is cut
 * and said, as past `TERMINAL_MAX_BYTES` (AFK-8998), rather than the whole
 * recording lost for one count.
 */
export const EVENTS_MAX = 500_000;

/** The line a cut terminal ends on (AFK-8998), in the terminal itself, where a person replaying it reads it. */
export const terminalCutWords = (why: string) => `\r\n[afk] ${why}, so the rest of this terminal isn't kept\r\n`;

/**
 * A terminal cut to `EVENTS_MAX` events and `TERMINAL_MAX_BYTES` of output,
 * ending on afk's line where it was cut, or where `headCut` says its output
 * file was already cut to that size; exchange marks past the cut go with it.
 */
export function cutTerminal(run: TerminalRun, headCut = false): TerminalRun {
  const events: TerminalEvent[] = [];
  let bytes = 0;
  let why: string | null = headCut ? `its output ran past the ${TERMINAL_MAX_BYTES / 1024 ** 2} MiB a recording keeps` : null;
  for (const e of run.events) {
    if (events.length >= EVENTS_MAX) {
      why = `it ran past the ${EVENTS_MAX.toLocaleString("en-GB")} moments a recording keeps`;
      break;
    }
    if (e.kind === "output") {
      if (bytes + e.data.length > TERMINAL_MAX_BYTES) {
        events.push({ ...e, data: e.data.slice(0, TERMINAL_MAX_BYTES - bytes) });
        why = `its output ran past the ${TERMINAL_MAX_BYTES / 1024 ** 2} MiB a recording keeps`;
        break;
      }
      bytes += e.data.length;
    }
    events.push(e);
  }
  if (!why) return run;
  const kept = events.length;
  events.push({ kind: "output", at: events.at(-1)?.at ?? 0, data: terminalCutWords(why) });
  return { ...run, events, exchanges: new Map([...run.exchanges].filter(([, at]) => at < kept)) };
}

/** A run read where it ran: what of it the hub keeps, already redacted by afk's patterns. */
export interface ReadRun {
  /** The test's last attempt, where the run left a blob report naming it. */
  blob: BlobRun | null;
  /** The terminal's commands and output, where it ran under one. */
  terminal: TerminalRun | null;
  /** The proxy's exchanges, scrubbed, each one line as the proxy logs them. */
  exchanges: string[];
  /** How many exchanges the log held past `EXCHANGES_MAX`, which aren't in `exchanges` (AFK-8984); absent from a cell before it. */
  exchangesCut?: number;
}

/**
 * A terminal run with every command and output redacted, since Viewers see
 * it. Output arrives cut wherever the pty's reads fell, so a secret can span
 * two chunks: each stretch of output between commands is redacted as one
 * text. A stretch the redaction left alone keeps its chunks and their times;
 * one it changed becomes a single event at its first chunk's time, followed
 * by any of the proxy's exchange marks it held, renumbered to match.
 */
export function redactedTerminal(run: TerminalRun, rules: Rules): TerminalRun {
  const events: TerminalEvent[] = [];
  const moved = new Map<number, number>();
  let i = 0;
  while (i < run.events.length) {
    const e = run.events[i];
    if (e.kind === "command") {
      events.push({ ...e, text: redactText(e.text, rules).text });
      i++;
      continue;
    }
    let j = i;
    while (j < run.events.length && run.events[j].kind === "output") j++;
    const stretch = run.events.slice(i, j) as Extract<TerminalEvent, { kind: "output" }>[];
    const joined = stretch.map((o) => o.data).join("");
    const redacted = redactText(joined, rules).text;
    if (redacted === joined) {
      stretch.forEach((o, k) => {
        moved.set(i + k, events.length);
        events.push(o);
      });
    } else {
      events.push({ kind: "output", at: stretch[0].at, data: redacted });
      // The proxy's marks are the empty events; each keeps its place after the stretch's text.
      stretch.forEach((o, k) => {
        if (o.data) return;
        moved.set(i + k, events.length);
        events.push(o);
      });
    }
    i = j;
  }
  const exchanges = new Map<number, number>();
  for (const [seq, at] of run.exchanges) {
    const to = moved.get(at);
    if (to !== undefined) exchanges.set(seq, to);
  }
  return { ...run, events, exchanges };
}

/** The first `max` bytes of a plain file and when it was last written, or null: a link, a fifo or anything else is not read. */
async function readPlainHead(file: string, max: number): Promise<{ bytes: Buffer; mtimeMs: number; size: number } | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const bytes = Buffer.alloc(Math.min(st.size, max));
    let at = 0;
    while (at < bytes.length) {
      const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at);
      if (bytesRead === 0) break;
      at += bytesRead;
    }
    return { bytes: bytes.subarray(0, at), mtimeMs: st.mtimeMs, size: st.size };
  } finally {
    await handle.close();
  }
}

/**
 * busybox `script`'s output as stamped chunks: its timing file gives each
 * chunk's delay after the one before and its size. It says no clock, so the
 * chunks are put on the clock the pod's files are written by, ending when
 * the timing file was last written, the same clock the run's own stamps
 * (its blob report, the proxy's log) are on. Output past the timing's last
 * line is one chunk at the end; a chunk cut at the cap keeps what fits.
 */
export function chunksOf(out: Buffer, timing: string, endMs: number): TerminalChunk[] {
  const parts: { delay: number; size: number }[] = [];
  for (const line of timing.split("\n")) {
    const m = /^(\d+(?:\.\d+)?) (\d+)$/.exec(line.trim());
    if (m) parts.push({ delay: Number(m[1]) * 1000, size: Number(m[2]) });
  }
  const total = parts.reduce((t, p) => t + p.delay, 0);
  let at = endMs - total;
  let from = 0;
  const decoder = new StringDecoder("utf8");
  const chunks: TerminalChunk[] = [];
  for (const p of parts) {
    if (from >= out.length) break;
    at += p.delay;
    const data = decoder.write(out.subarray(from, Math.min(out.length, from + p.size)));
    from += p.size;
    chunks.push({ at: Math.round(at), data });
  }
  const rest = decoder.write(out.subarray(Math.min(from, out.length))) + decoder.end();
  if (rest) chunks.push({ at: Math.round(endMs), data: rest });
  return chunks;
}

/** A blob run with its errors redacted, since they carry the run's own output. */
export function redactedBlob(run: BlobRun, rules: Rules): BlobRun {
  const red = (s: string) => redactText(s, rules).text;
  return { ...run, steps: run.steps.map((s) => ({ ...s, title: red(s.title), error: s.error === null ? null : red(s.error) })), errors: run.errors.map(red) };
}

/** Read a terminal or http run's directory where it ran, redacted by `rules` (afk's patterns, in a cell). */
export async function readRunIn(dir: string, test: { file: string; name: string }, surfaces: { terminal: boolean; http: boolean }, rules: Rules = makeRules([])): Promise<ReadRun> {
  const run = readBlobRun(await blobEvents(dir).catch(() => []), test);
  let terminal: TerminalRun | null = null;
  if (surfaces.terminal) {
    const out = await readPlainHead(path.join(/*turbopackIgnore: true*/ dir, TERMINAL_OUT), TERMINAL_MAX_BYTES);
    const timing = await readPlainHead(path.join(/*turbopackIgnore: true*/ dir, TERMINAL_TIMING), TIMING_MAX_BYTES);
    if (out && timing) terminal = cutTerminal(redactedTerminal(readTerminal(chunksOf(out.bytes, timing.bytes.toString("utf8"), timing.mtimeMs)), rules), out.size > TERMINAL_MAX_BYTES);
  }
  const log = surfaces.http ? await readPlainFile(path.join(/*turbopackIgnore: true*/ dir, HTTP_LOG)) : null;
  const read = log ? exchangesOf(log.toString("utf8")) : { exchanges: [], cut: 0 };
  const exchanges = read.exchanges.map((e) => exchangeLine(scrubbed(e, rules)));
  return { blob: run ? redactedBlob(run, rules) : null, terminal, exchanges, exchangesCut: read.cut };
}

/** A read run as compose writes it: the terminal's exchange marks as pairs, since JSON has no Map. */
export function readRunJson(r: ReadRun): string {
  return JSON.stringify({ ...r, terminal: r.terminal ? { ...r.terminal, exchanges: [...r.terminal.exchanges] } : null });
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const text = (x: unknown, max: number): string | null => (typeof x === "string" ? x.slice(0, max) : null);

function blobOf(v: unknown): BlobRun | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.status !== "string" || !finite(o.startTime) || !finite(o.duration) || !finite(o.workerIndex)) return undefined;
  if (!Array.isArray(o.steps) || !Array.isArray(o.errors)) return undefined;
  const steps: BlobRun["steps"] = [];
  // Cut to STEPS_MAX, as a run's reading is, and counted (AFK-8998).
  for (const s of o.steps.slice(0, STEPS_MAX)) {
    const t = s && typeof s === "object" ? (s as Record<string, unknown>) : null;
    if (!t || typeof t.title !== "string" || !finite(t.at) || (t.error !== null && typeof t.error !== "string")) return undefined;
    steps.push({ title: t.title.slice(0, 300), at: t.at, error: text(t.error, 4_000) });
  }
  const errors = o.errors.slice(0, 20).flatMap((e) => (typeof e === "string" ? [e.slice(0, 4_000)] : []));
  const stepsCut = Math.max(0, o.steps.length - STEPS_MAX) + (finite(o.stepsCut) && o.stepsCut > 0 ? Math.floor(o.stepsCut) : 0);
  return { status: o.status.slice(0, 32), startTime: o.startTime, duration: o.duration, workerIndex: o.workerIndex, steps, stepsCut, errors };
}

function terminalOf(v: unknown): TerminalRun | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.events) || !Array.isArray(o.exchanges) || o.exchanges.length > EXCHANGES_MAX) return undefined;
  if (o.clockOffsetMs !== null && !finite(o.clockOffsetMs)) return undefined;
  const events: TerminalEvent[] = [];
  // One past the cap, so `cutTerminal` sees there were more, and never more read than that (AFK-8998).
  for (const e of o.events.slice(0, EVENTS_MAX + 1)) {
    const t = e && typeof e === "object" ? (e as Record<string, unknown>) : null;
    if (!t || !finite(t.at)) return undefined;
    if (t.kind === "command" && typeof t.text === "string" && typeof t.step === "boolean") events.push({ kind: "command", at: t.at, text: t.text.slice(0, 8192), step: t.step });
    else if (t.kind === "output" && typeof t.data === "string") events.push({ kind: "output", at: t.at, data: t.data.slice(0, TERMINAL_MAX_BYTES) });
    else return undefined;
  }
  const exchanges = new Map<number, number>();
  for (const pair of o.exchanges) {
    if (!Array.isArray(pair) || pair.length !== 2 || !Number.isInteger(pair[0]) || !Number.isInteger(pair[1])) return undefined;
    // A mark past what was read goes with the cut.
    if (pair[1] >= events.length) continue;
    // A mark must name an empty output, as readTerminal places them, so it never moves an exchange onto a command.
    const at = events[pair[1]];
    if (!at || at.kind !== "output" || at.data !== "") return undefined;
    exchanges.set(pair[0], pair[1]);
  }
  return cutTerminal({ events, clockOffsetMs: (o.clockOffsetMs as number | null) ?? null, exchanges });
}

/**
 * A run as the hub reads it back from a cell (AFK-3699): the shape
 * {@link ReadRun} declares, its strings cut short, or null where any part
 * doesn't read. afk's code wrote it in the cell, from files a client's code
 * wrote, so it is read as untrusted all the same, and the exchanges are
 * read again by the proxy log's own rules.
 */
export function readRunOf(v: unknown): ReadRun | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const blob = blobOf(o.blob);
  const terminal = terminalOf(o.terminal);
  if (blob === undefined || terminal === undefined || !Array.isArray(o.exchanges) || o.exchanges.length > EXCHANGES_MAX) return null;
  const lines = o.exchanges.filter((l): l is string => typeof l === "string" && !l.includes("\n") && l.length <= 1024 ** 2);
  if (lines.length !== o.exchanges.length) return null;
  const cut = finite(o.exchangesCut) && o.exchangesCut > 0 ? Math.floor(o.exchangesCut) : 0;
  return { blob, terminal, exchanges: lines, exchangesCut: cut };
}
