import { getHeapStatistics } from "node:v8";
import { performance } from "node:perf_hooks";
import type { SessionEvent, SessionEventRow } from "@/lib/domain/chrome-status";
import { sessionEventRows, sessionTailRows } from "@/lib/store/bound/sessions";
import { redactEvent } from "@/lib/redact-read";
import { log } from "@/lib/log";
import type { Rules } from "@/lib/redaction";
import { currentRules } from "@/lib/redaction-rules";
import { slimEvent } from "@/lib/slim-event";
import { readsWholeResult, resultText, Transcript, type Item } from "@/lib/transcript";

/**
 * The stream route's folds, kept (AFK-730).
 *
 * A viewer far enough behind is sent the fold of the whole conversation
 * rather than its events (AFK-139). That fold used to be read from the top
 * of the log on every open, every reload and every extra viewer: up to 9k
 * rows from a store that is now a round trip away. Here each session's fold
 * is kept with the seq it is folded to, and a later viewer is served it
 * extended by only the events written since. A session that has ended is
 * read once and then served from memory for as long as it stays here.
 *
 * In this process only, so a restart costs one read per session opened
 * after it: the database would hold the same thing at the cost of a table. Bounded by size, the least recently served going
 * first, since one long session's fold is megabytes.
 *
 * Each fold is of the events as the redaction rules now read them (AFK-994),
 * and kept with those rules' version: a fold made under other rules (a
 * credential pasted since, a pattern landed) is folded again from the top,
 * so what it once let through is not served from here. The events are
 * slimmed as the stream's delta is (`slimEvent`, AFK-3672), so a snapshot
 * and a delta of one session fold the same items.
 *
 * Read a page of the log at a time and applied between turns of the
 * thread, as the snapshot's JSON is written (AFK-11490), the next page read
 * while one is applied (AFK-15279). The read leaves
 * each SDK user message's pictures and `tool_use_result` in the store
 * (`sessionEventRows`, AFK-14905), and `slimEvent` still reads every event
 * it takes, as the one say on what a browser is sent.
 *
 * Each tool result is held to its head, and a fold's results to a budget
 * past which the oldest shrink further (AFK-11515): a session's results are
 * nearly all of its stored bytes, and a fold that held them whole grew with
 * them, to 1.3 GB of heap at 62,000 events. A row that is cut says so in its
 * own words, and read_session reads the result whole from the store.
 *
 * One extension per session at a time. Two viewers arriving together would
 * otherwise each read the same tail and apply it, twice, to the one
 * transcript they share.
 */

/**
 * Roughly how much memory the folds may hold between them: each fold's
 * events as its read takes them, without pictures (AFK-14905), counted twice, a character being up to two
 * bytes, since a fold keeps no JSON of its own (AFK-11490). A fold bigger than this on its own is served and not kept. An
 * eighth of the heap V8 gives this process, where the folds live (AFK-8997):
 * the hub's servers read a heap limit of 2,348,810,240 bytes in an 8Gi
 * container, and a leader's heap peaked at 1,509,670,720 with the folds in it
 * (`server_readings`, 22 to 24 Nov 2026), so an eighth, 280 MiB, is about the
 * 256 MiB it was and grows with the heap a hub is given. No count beside it:
 * the size is what holds memory, and many small folds hold little.
 */
export function foldBytesOf(heapLimit: number = getHeapStatistics().heap_size_limit): number {
  return Math.floor(heapLimit / 8);
}

/**
 * How much of a tool result a fold holds (AFK-11515): a session of 21,186
 * events held 9,578 results, half of them under 6.4 KB, and 2,075 past this,
 * which held 147 MB of its 217 MB of results between them.
 */
export const RESULT_HEAD = 16_000;

/**
 * What an older result shrinks to once a fold's results pass
 * `foldResultCharsOf` (AFK-11515): its first lines, enough to read what the
 * call returned, such as a query's columns or a document's title, with the
 * line saying how much more there is. It is what a fold still keeps for
 * each of its results, so it is held small against the 182 MiB a fold may
 * use: 999da9e0's 9,578 results at 500 characters and two bytes each are
 * 9.1 MiB, and three times them 27 MiB.
 */
export const RESULT_STUB = 500;

/**
 * How many characters of results one fold holds at their heads before the
 * oldest shrink to `RESULT_STUB` (AFK-11515): a 128th of the heap, so at
 * two bytes a character a fold's results take a 64th of it, 35 MiB of the
 * leader's 2,240 MiB. The leader's heap peaked at 1,511 MiB in the week to
 * 28 Nov 2026 (`server_readings`), leaving it 729 MiB of room, and a fold
 * at three times the size of 999da9e0 completes in a heap of 182 MiB above
 * its base, a quarter of that room. The hub's memory alert reads the same
 * heap at 80% of its limit (`MEMORY_ALERT_PCT`, 1,792 MiB), 281 MiB above
 * that peak, and two such folds at once peak at 193 MiB in a heap capped
 * there, leaving 88 MiB under the line. It grows with the heap a hub is
 * given, as `foldBytesOf` does.
 *
 * What it leaves out of the count, held whole: every tool call's input,
 * the texts and the thinking (999da9e0's assistant events were 6.8M of its
 * 225M stored characters), and the results of the tools whose rows read
 * them (`readsWholeResult`). And each shrunk result still holds its stub,
 * so a fold still grows with the count of its results, by 500 characters
 * each, rather than with their size.
 */
export function foldResultCharsOf(heapLimit: number = getHeapStatistics().heap_size_limit): number {
  return Math.floor(heapLimit / 128);
}

/** For a test: hold a fold's results to `chars`, or to `foldResultCharsOf()` again with none. */
export function setFoldResultChars(chars?: number): void {
  cache.resultChars = chars;
}

/** For a test: let the thread go after `ms` of a fold's work, or after `FOLD_SLICE_MS` again with none. */
export function setFoldSlice(ms?: number): void {
  cache.sliceMs = ms;
}

/** For a test: keep the folds to `bytes`, or to an eighth of the heap again with none. */
export function setFoldBytes(bytes?: number): void {
  cache.maxBytes = bytes ?? foldBytesOf();
}

interface Fold {
  transcript: Transcript;
  /** the last seq folded in */
  seq: number;
  /** the redaction rules' version it was folded under */
  rules: string;
  /** what it holds, roughly: twice the JSON its read took of the events folded in (no picture's bytes, AFK-14905), less what was cut, a character being up to two bytes */
  bytes: number;
  /** the results it holds past a stub, oldest first from `from`, each with its length held and whole (AFK-11515) */
  held: { toolId: string; seq: number; chars: number; whole: number }[];
  from: number;
  /** what `held` holds between them */
  heldChars: number;
  /** the seq of the event each result it cut came from, by tool call, for read_session to read it whole (AFK-11515) */
  cuts: Map<string, number>;
}

interface FoldCache {
  folds: Map<string, Fold>;
  bytes: number;
  /** the most `bytes` may reach: `foldBytesOf()`, or a test's */
  maxBytes: number;
  /** each session's extension in flight, which the next one waits behind */
  turns: Map<string, Promise<unknown>>;
  /** store reads made, for the tests and for anyone measuring */
  reads: number;
  /** how long a fold runs before it lets the thread go: `FOLD_SLICE_MS`, or a test's */
  sliceMs?: number;
  /** how many characters of results a fold holds at their heads: `foldResultCharsOf()`, or a test's */
  resultChars?: number;
}

/**
 * On `globalThis`, as the store's connection is (`store/bound/connection.ts`), so that a hot reload keeps it
 * and every route bundle shares one.
 */
const g = globalThis as typeof globalThis & { __afkFoldCache?: FoldCache };
const cache: FoldCache = (g.__afkFoldCache ??= {
  folds: new Map(),
  bytes: 0,
  maxBytes: foldBytesOf(),
  turns: new Map(),
  reads: 0,
});
// A cache a hot reload kept from before its budget was held here.
cache.maxBytes ??= foldBytesOf();

/**
 * How many events one store read takes (AFK-11490): a session of 21,186
 * events held 225 MB of payload, so a page of this many is about 2.7 MB at
 * that session's mean and 127 MB at its largest event, 495 KB, though no
 * page of it came near that. A fold holds up to two pages at once, the one
 * it parses and applies an event at a time between turns of the thread and
 * the one it reads ahead (AFK-15279).
 */
export const FOLD_PAGE = 256;

/**
 * How long a fold runs before it lets the server's thread go (AFK-11490):
 * the schedules' slice (`PROJECTION_SLICE_MS`), well inside Q1's 50 ms and
 * the stall log's 500 ms (`AFK_STALL_MS`, rule 2.20), so a request waits no
 * longer than a slice behind a fold. A fold of several sessions at once
 * takes a slice each a turn.
 */
export const FOLD_SLICE_MS = 10;

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A clock that lets the thread go once a slice has passed since the last time: null while the slice runs. */
function slicer(sliceMs: number): () => Promise<void> | null {
  let until = performance.now() + sliceMs;
  return () => {
    if (performance.now() < until) return null;
    return nextTurn().then(() => {
      until = performance.now() + sliceMs;
    });
  };
}

/**
 * A session's fold as one read found it: its rows, which a fold replaces
 * rather than changes, so a later extension leaves these as they are, and
 * everything else the snapshot carries, as its JSON. The snapshot's JSON is
 * `foldJson`'s, or `foldJsonParts`' a piece at a time.
 */
export interface FoldRead {
  seq: number;
  items: readonly Item[];
  /** The snapshot without its items, as JSON (`{"model":…}`). */
  rest: string;
  /** The seq of the event each result the fold cut came from, by tool call (AFK-11515). */
  cuts: ReadonlyMap<string, number>;
}

/**
 * The session's whole conversation, folded, and the seq it is folded to,
 * made between turns of the thread (AFK-11490): a fold of a long session,
 * applied in one turn, held a hub's leader past its lease.
 */
export function foldOf(sessionId: string): Promise<FoldRead> {
  const before = cache.turns.get(sessionId) ?? Promise.resolve();
  const turn = before.then(() => extend(sessionId));
  const settled = turn.catch(() => {});
  cache.turns.set(sessionId, settled);
  void settled.then(() => {
    if (cache.turns.get(sessionId) === settled) cache.turns.delete(sessionId);
  });
  return turn;
}

function emptyFold(rules: Rules): Fold {
  return { transcript: new Transcript(), seq: 0, rules: rules.version, bytes: 0, held: [], from: 0, heldChars: 0, cuts: new Map() };
}

/**
 * How many of a session's newest events `tailOf` folds (AFK-15279): a few
 * screens of rows, since a seeded 10,000 events fold to about 2,100, read in
 * one page.
 */
export const TAIL_EVENTS = 300;

/** This session's kept fold where it can be served, made under the rules as they are now; null where the log is folded again from the top. */
function servable(sessionId: string, rules: Rules): Fold | null {
  const kept = cache.folds.get(sessionId);
  return kept?.rules === rules.version ? kept : null;
}

/** Whether a viewer is served this session's kept fold, only what was written since it being read. */
export async function foldKept(sessionId: string): Promise<boolean> {
  return servable(sessionId, await currentRules()) !== null;
}

/**
 * The rows of a session's newest events, folded apart from the rest and
 * kept nowhere (AFK-15279): what its page draws while the whole log is
 * folded, which takes longer the longer the session. Redacted, slimmed and
 * cut as the fold's rows are, and each under the id the fold gives it, since
 * a row's id is its event's seq. Only rows: a fold begun part-way knows
 * nothing certain of the model, an open question or a result whose call it
 * never saw. A run of people's messages at its head may have begun earlier,
 * so it is left to the fold rather than drawn cut.
 */
export async function tailOf(sessionId: string): Promise<readonly Item[]> {
  const pass: Pass = { rules: await currentRules(), budget: cache.resultChars ?? foldResultCharsOf() };
  const fold = emptyFold(pass.rules);
  const spent: Spent = { events: 0, readMs: 0, redactMs: 0 };
  for (const row of await sessionTailRows(sessionId, TAIL_EVENTS)) applyRow(fold, row, pass, spent);
  const { items } = fold.transcript;
  const whole = items.findIndex((i) => i.kind !== "user" && i.kind !== "answer");
  return whole < 0 ? [] : items.slice(whole);
}

async function extend(sessionId: string): Promise<FoldRead> {
  const rules = await currentRules();
  const fold = servable(sessionId, rules) ?? emptyFold(rules);
  const was = fold.bytes;
  const cold = fold.seq === 0;
  const began = performance.now();
  // Counted whether or not every page is read: a read that throws part-way leaves the fold moved as far as it got.
  try {
    const spent = await extendBy(sessionId, fold, rules);
    if (cold && spent.events > FOLD_PAGE) log.info("fold-cache", coldFoldLine(sessionId, spent, performance.now() - began));
  } finally {
    remember(sessionId, fold, was);
  }
  const { items, ...rest } = fold.transcript.snapshot();
  return { seq: fold.seq, items: items.slice(), rest: JSON.stringify(rest), cuts: fold.cuts };
}

/** What an extension did: the events it applied, how long it waited on the store and how long it redacted. */
interface Spent {
  events: number;
  readMs: number;
  redactMs: number;
}

/** What an extension folds under: the redaction rules, and the characters of results it holds at their heads. */
interface Pass {
  rules: Rules;
  budget: number;
}

/** The log's line on a fold made from the top past one page (AFK-15279): what a session's first opening waited on. */
function coldFoldLine(sessionId: string, spent: Spent, ms: number): string {
  return `folded ${sessionId} from the top: ${spent.events} events in ${Math.round(ms)} ms, ${Math.round(spent.readMs)} ms of it waiting on the store and ${Math.round(spent.redactMs)} ms redacting`;
}

/**
 * Ask the store for the page of `sessionId`'s log after `fromSeq`. A page
 * asked for ahead may fail while the page before it is still being applied,
 * or after that threw, so its failure is caught here too: whoever awaits the
 * page still meets it, and nobody awaiting it is no unhandled rejection.
 */
function readPage(sessionId: string, fromSeq: number): Promise<SessionEventRow[]> {
  const read = async () => {
    cache.reads += 1;
    return sessionEventRows(sessionId, fromSeq, FOLD_PAGE);
  };
  const page = read();
  page.catch(() => {});
  return page;
}

/**
 * Apply to `fold` every event its session has written since its seq, a page
 * at a time, letting the thread go between slices. The page after a full one
 * is asked for before that one is applied (AFK-15279), so the store reads
 * while this folds; never more than one ahead, and `fold.seq` moves only as
 * events are applied, so a read that fails leaves the fold where it got to.
 */
async function extendBy(sessionId: string, fold: Fold, rules: Rules): Promise<Spent> {
  const breathe = slicer(cache.sliceMs ?? FOLD_SLICE_MS);
  const pass: Pass = { rules, budget: cache.resultChars ?? foldResultCharsOf() };
  const spent: Spent = { events: 0, readMs: 0, redactMs: 0 };
  let ahead: Promise<SessionEventRow[]> | null = readPage(sessionId, fold.seq);
  while (ahead) {
    const asked = performance.now();
    const rows: SessionEventRow[] = await ahead;
    spent.readMs += performance.now() - asked;
    ahead = rows.length < FOLD_PAGE ? null : readPage(sessionId, rows[rows.length - 1].seq);
    for (const row of rows) {
      applyRow(fold, row, pass, spent);
      const pause = breathe();
      if (pause) await pause;
    }
  }
  return spent;
}

/** Apply one stored event to `fold`, as the redaction rules now read it, counting it and its redaction in `spent`. */
function applyRow(fold: Fold, row: SessionEventRow, { rules, budget }: Pass, spent: Spent): void {
  const event: SessionEvent = { ...row, payload: JSON.parse(row.payload) };
  // The read has already cut what this does on most rows (AFK-14905), but this decides it.
  const slim = slimEvent(event);
  const redacting = performance.now();
  const read = redactEvent(slim, rules);
  spent.redactMs += performance.now() - redacting;
  const cut = cutResults(fold, read);
  fold.transcript.apply(read);
  fold.seq = row.seq;
  fold.bytes = Math.max(0, fold.bytes + (row.payload.length - cut - shrinkOldest(fold, budget)) * 2);
  spent.events += 1;
}

/**
 * The words a cut result ends with (AFK-11515), which the page draws in the
 * row's OUT: how much is left out, naming no tool, since a person reads it.
 * read_session's answer says how an agent reads the result whole.
 */
export function cutLine(more: number): string {
  return `\n\n[afk left out ${more.toLocaleString("en-GB")} more characters of this result, to keep a long session's transcript light]`;
}

/**
 * `text` held to its first `chars`, with the line saying how much of
 * `whole` was cut, as a string of its own (AFK-11515): V8 keeps a slice of a
 * long string as a view onto all of it, so a kept head would hold the whole.
 */
export function headOf(text: string, chars: number, whole: number): string {
  return Buffer.from(text.slice(0, chars) + cutLine(whole - chars), "utf16le").toString("utf16le");
}

/**
 * Hold each tool result `event` carries to `RESULT_HEAD`, and note in
 * `fold.held` each one held past a stub (AFK-11515); a result whose rows
 * read it whole (`readsWholeResult`) stays as it is. Returns how many
 * characters it cut.
 */
function cutResults(fold: Fold, event: SessionEvent): number {
  let cut = 0;
  for (const block of toolResults(event)) cut += cutResult(fold, block, event.seq);
  return cut;
}

type ResultBlock = { type?: string; tool_use_id?: string; content?: unknown };

/** The tool results an `sdk` user message carries, as its blocks. */
function toolResults(event: SessionEvent): ResultBlock[] {
  const p = event.payload as { type?: string; message?: { content?: unknown } } | null;
  if (event.type !== "sdk" || p?.type !== "user") return [];
  const content = p.message?.content;
  return Array.isArray(content) ? (content as ResultBlock[]).filter((b) => b?.type === "tool_result" && b.tool_use_id) : [];
}

/** Cut one result block, from the event at `seq`, as `cutResults` says; how many characters it cut. */
function cutResult(fold: Fold, block: ResultBlock, seq: number): number {
  const toolId = block.tool_use_id!;
  // An orphan, whose call the fold can't name yet, stays whole: it may be one whose rows read it.
  const name = fold.transcript.toolName(toolId);
  if (!name || readsWholeResult(name)) return 0;
  const text = resultText(block.content);
  const chars = Math.min(text.length, RESULT_HEAD);
  if (chars > RESULT_STUB) {
    fold.held.push({ toolId, seq, chars, whole: text.length });
    fold.heldChars += chars;
  }
  if (text.length <= RESULT_HEAD) return 0;
  block.content = headOf(text, RESULT_HEAD, text.length);
  fold.cuts.set(toolId, seq);
  return text.length - RESULT_HEAD;
}

/** Shrink the oldest results `fold` holds to `RESULT_STUB` until they fit `budget` (AFK-11515). Returns how many characters it cut. */
function shrinkOldest(fold: Fold, budget: number): number {
  let cut = 0;
  while (fold.heldChars > budget && fold.from < fold.held.length) {
    const { toolId, seq, chars, whole } = fold.held[fold.from++];
    fold.transcript.recut(toolId, (text) => headOf(text, RESULT_STUB, whole));
    fold.cuts.set(toolId, seq);
    fold.heldChars -= chars;
    cut += chars - RESULT_STUB;
  }
  // The shrunk are let go of once they are most of the list.
  if (fold.from > 1024 && fold.from * 2 > fold.held.length) {
    fold.held = fold.held.slice(fold.from);
    fold.from = 0;
  }
  return cut;
}

/**
 * The snapshot's JSON a piece at a time, each about `PART_CHARS` long, with
 * the thread let go between slices (AFK-11490): a session of 21,186 events
 * folds to about 220 MB of it, which one `JSON.stringify` held the thread
 * for, and three times that is past the longest string V8 makes. The
 * pieces joined are the snapshot as JSON.
 */
export async function* foldJsonParts(read: FoldRead, sliceMs: number = cache.sliceMs ?? FOLD_SLICE_MS): AsyncGenerator<string> {
  const breathe = slicer(sliceMs);
  let part = '{"items":[';
  for (let i = 0; i < read.items.length; i++) {
    part += (i > 0 ? "," : "") + JSON.stringify(read.items[i]);
    if (part.length >= PART_CHARS) {
      yield part;
      part = "";
    }
    const pause = breathe();
    if (pause) await pause;
  }
  part += read.rest === "{}" ? "]}" : `],${read.rest.slice(1)}`;
  yield part;
}

/** Roughly how long a piece of `foldJsonParts` is: large enough that a stream writes few, small enough to hold no turn. */
const PART_CHARS = 256 * 1024;

/** The snapshot's JSON whole: for a fold small enough to be one string, such as a test's. */
export async function foldJson(read: FoldRead): Promise<string> {
  let json = "";
  for await (const part of foldJsonParts(read)) json += part;
  return json;
}

/** Keep `fold` as the most recently served, and evict what no longer fits; `was` is its size when the cache last counted it. */
function remember(sessionId: string, fold: Fold, was: number) {
  const old = cache.folds.get(sessionId);
  if (old) {
    cache.bytes -= old === fold ? was : old.bytes;
    cache.folds.delete(sessionId);
  }
  if (fold.bytes > cache.maxBytes) return;
  cache.folds.set(sessionId, fold);
  cache.bytes += fold.bytes;
  for (const [id, f] of cache.folds) {
    if (cache.bytes <= cache.maxBytes) break;
    cache.folds.delete(id);
    cache.bytes -= f.bytes;
  }
}

/** How many times a fold has been read from the store since the process began. */
export function foldReads(): number {
  return cache.reads;
}

/** How much the kept folds hold between them, as their budget counts it. */
export function keptBytes(): number {
  return cache.bytes;
}

/** Which sessions' folds are kept now, least recently served first. */
export function keptFolds(): string[] {
  return [...cache.folds.keys()];
}
