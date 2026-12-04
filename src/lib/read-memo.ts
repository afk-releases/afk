import { createHash } from "node:crypto";
import { hasOwnSight, sightFrom } from "./sight-header";
import { PERSON_HEADER } from "./sign-in";
import { memoryVersion, nudgeForWrite } from "./live";
import { follow, noteMemo, outsideRequest, personPressCount, pressCount, requestNote, sharedRead, type RequestNote } from "./request-note";
import type { Sight } from "./sight";
import { inCountedCall } from "./store/connection";
import { bumpCount, currentRecorder, noteTables, outsideReads, recordReads, type Generations, type Recorder } from "./store/reads";
import { log } from "./log";

/**
 * Unchanged reads answer 304 (AFK-729, ADR 0062).
 *
 * A nudge names nothing (ADR 0032), so every mounted hook in every tab
 * refetches its endpoint, and most refetches ask for exactly what the tab
 * already holds. Two things answer that here:
 *
 * - **Every JSON GET the browser reads carries an ETag**, the hash of its
 *   body, and `Cache-Control: no-cache` (`readRoute`). A request whose
 *   `If-None-Match` names it gets a 304 with no body: no bytes, no parse, no
 *   render.
 * - **A memoised route remembers its last answer** (`remember`), with what
 *   computing it read: each table its statements named, at the generation
 *   it had (`store/reads.ts`), whether it read the live map, and the hand
 *   nudges so far (`memoryVersion`). While none of that has moved, the next
 *   request is answered from memory before any SQL runs, and a 304 where
 *   the tab already holds it. Requests that miss at once share one
 *   computation.
 *
 * The ETag is the hash and never the vector: the counters start again at
 * zero with the process, so a vector from before a restart could match
 * data that changed across it.
 *
 * Nothing stands longer than `MEMO_KEEP_MS`, so a dependency no vector
 * records (a route's own git read, say) is never older than half the
 * fallback poll. A time-dependent read adds a shorter bucket.
 *
 * **A settled answer** (AFK-9105). With `settleMs`, an answer stands for
 * that long after it began even where what it read has moved, unless a
 * person's press came since it began (`request-note.ts`): while sessions
 * work, the live map and their tables move every second, and the Inbox
 * and status were worked out again at nearly every move, mostly to the
 * answer the tab already held. A look answered from a settled answer whose
 * reads have moved arms one recompute at the end of its settle, nobody's
 * request, which nudges where the answer changed, so the last move of a
 * burst never waits for the fallback poll.
 */

/** How long a memoised answer may stand, at most, whatever its vector says. */
export const MEMO_KEEP_MS = 30_000;

interface Read {
  generations: Generations;
  /** With `*`, for writes whose tables could not be read. */
  tables: string[];
  seen: number[];
}

interface Entry<T> {
  value: T;
  at: number;
  /** When it stops standing, whatever else holds: the net, its bucket, or an answer it used. */
  until: number;
  /** When it names afk reading something again (`standUntil`): a settled answer is never answered past it, even to its net (AFK-12538). */
  stand?: number;
  memory: number;
  /** The presses so far when it began (AFK-9105), every one and a person's own: one since breaks its settle. */
  presses: Presses;
  /** The live map's fingerprint, where the computation read the map. */
  live: string | null;
  reads: Read[];
  /** Its size as noted when it was stored (`sizeOf`): a route's body length; absent where nothing notes one. */
  size?: number;
}

/** The presses so far (`request-note.ts`): every one, a summary's that follows a press included, and a person's own. */
interface Presses {
  all: number;
  person: number;
}

const pressesNow = (): Presses => ({ all: pressCount(), person: personPressCount() });

interface Flight<T> {
  bumps: number;
  memory: number;
  /** A person's presses when it began. */
  presses: number;
  live: string;
  done: Promise<Entry<T>>;
  /** Its own note (`sharedRead`): its starter and each request that joins follow its split (AFK-2213, AFK-2277). */
  note: RequestNote;
}

interface Memo {
  entries: Map<string, Entry<unknown>>;
  pending: Map<string, Flight<unknown>>;
  fingerprint: () => string;
  /** What it did since the profile last said, when `AFK_PG_PROFILE` is set. */
  said: { hit: number; joined: number; computed: number; direct: number; notModified: number };
  /** Per memoised read, what each fresh computation since the last log line was for (`droppedBy`), counted (AFK-3914). */
  fresh: Map<string, Map<string, number>>;
  /** Per key, the recompute armed at the end of a settled answer's settle (AFK-9105): at most one each. */
  trailing: Map<string, ReturnType<typeof setTimeout>>;
  /** The entries of each kind of key (`kindOf`) and the sizes they noted, kept as entries come and go (AFK-12742). */
  kinds: Map<string, { entries: number; size: number }>;
}

/**
 * On `globalThis`, since Next can load this module once per bundle: see
 * `store/reads.ts`. The key carries the shape's version, as the platform's store
 * does, so a dev server's hot reload builds a new one rather than reading
 * fields an older module never made.
 */
const g = globalThis as unknown as { __afkReadMemoV3?: Memo };

function memo(): Memo {
  if (g.__afkReadMemoV3) return g.__afkReadMemoV3;
  g.__afkReadMemoV3 = {
    entries: new Map(),
    pending: new Map(),
    fingerprint: () => "",
    said: { hit: 0, joined: 0, computed: 0, direct: 0, notModified: 0 },
    fresh: new Map(),
    trailing: new Map(),
    kinds: new Map(),
  };
  const fresh = g.__afkReadMemoV3.fresh;
  setInterval(() => sayFresh(fresh), FRESH_LOG_MS).unref();
  setInterval(() => sweepDead(), DEAD_SWEEP_MS).unref();
  const seconds = Number(process.env.AFK_PG_PROFILE ?? 0);
  if (seconds > 0) {
    const said = g.__afkReadMemoV3.said;
    setInterval(() => {
      log.info("read-memo", `${said.computed} computed, ${said.hit} answered from memory, ${said.joined} joined a computation, ${said.direct} unmemoised GETs, ${said.notModified} answered 304`);
      said.hit = said.joined = said.computed = said.direct = said.notModified = 0;
    }, seconds * 1000).unref();
  }
  return g.__afkReadMemoV3;
}

/** How many answers are kept, at most; the oldest goes first. A backstop behind `sweepDead`. */
const MAX_ENTRIES = 2_000;

/** How often the answers no request can be served are dropped (`sweepDead`). */
export const DEAD_SWEEP_MS = 60_000;

/**
 * A key as the memo's reading counts it (AFK-12742): its read's name, with
 * each id and number in it put as `<id>` and `<n>`, so a key minted afresh
 * for each reading, as `cell schedules <orders' uuid> <now>` is, counts
 * under one kind.
 */
export function kindOf(key: string): string {
  return readName(key)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\d+/g, "<n>")
    .trim();
}

/** Keep `entry` under `key`, its size noted by `sizeOf` and counted under its kind, the oldest dropped past `MAX_ENTRIES`. */
function store<T>(m: Memo, key: string, entry: Entry<T>, sizeOf?: (value: T) => number): void {
  drop(m, key);
  entry.size = sizeOf?.(entry.value);
  m.entries.set(key, entry as Entry<unknown>);
  const kind = kindOf(key);
  const k = m.kinds.get(kind) ?? { entries: 0, size: 0 };
  k.entries++;
  k.size += entry.size ?? 0;
  m.kinds.set(kind, k);
  if (m.entries.size > MAX_ENTRIES) drop(m, m.entries.keys().next().value!);
}

/** Drop `key`'s entry, where there is one, from the memo and its kind's count. */
function drop(m: Memo, key: string): void {
  const entry = m.entries.get(key);
  if (!entry) return;
  m.entries.delete(key);
  const kind = kindOf(key);
  const k = m.kinds.get(kind);
  if (!k) return;
  k.entries--;
  k.size -= entry.size ?? 0;
  if (k.entries <= 0) m.kinds.delete(kind);
}

/**
 * Drop every answer no request can be served any more (AFK-12742). An
 * answer is dead once `now` reaches its `at` + `MEMO_KEEP_MS`: its `until`
 * is never later than that (`untilFor`, and `pass` only shortens it), a
 * `lastRead` answer is served only inside it, and a settled one only while
 * `now < until`. Without this, a key asked once and never again, as each
 * shared orders reading's `cell schedules <uuid> …` is, stood until
 * `MAX_ENTRIES` pushed it out, so the memo held 2,000 answers, most dead,
 * on a leader that had led for hours. A key whose settle's recompute is
 * still armed keeps its entry, which that recompute reads. Every key is
 * walked, at most `MAX_ENTRIES`, never a value: the map is ordered by when
 * each answer was stored, not by `at`, so a walk that stopped at the first
 * live entry would leave an older answer stored late to the next sweep.
 */
export function sweepDead(now: number = Date.now()): number {
  const m = memo();
  let dropped = 0;
  for (const [key, entry] of m.entries) {
    if (now < entry.at + MEMO_KEEP_MS || m.trailing.has(key)) continue;
    drop(m, key);
    dropped++;
  }
  return dropped;
}

/** The memo's own reading (AFK-12742): each kind's entries and the sizes they noted, as `heap-keeps.ts` reads every keep. */
export function memoKeeps(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [kind, k] of memo().kinds) {
    out[`read memo ${kind}`] = k.entries;
    if (k.size) out[`read memo ${kind} size`] = k.size;
  }
  return out;
}

/** Called by `live-sessions.ts`: what a board reads of the live map, as one string. */
export function setLiveFingerprint(fingerprint: () => string): void {
  memo().fingerprint = fingerprint;
}

/** When an answer computed at `now` stops standing: the net, or the end of its bucket. */
function untilFor(now: number, bucketMs: number | undefined): number {
  const net = now + MEMO_KEEP_MS;
  return bucketMs ? Math.min(net, (Math.floor(now / bucketMs) + 1) * bucketMs) : net;
}

/** Whether anything an answer read has moved since: a table it read, the live map where it read it, or a hand nudge. */
function readsMoved(entry: Entry<unknown>): boolean {
  return movedRead(entry) !== null;
}

/** What an answer read that has moved since, named, or null where nothing has. */
function movedRead(entry: Entry<unknown>): string | null {
  if (entry.memory !== memoryVersion()) return "a hand nudge";
  if (entry.live !== null && entry.live !== memo().fingerprint()) return "the live map";
  for (const r of entry.reads) {
    const at = r.tables.findIndex((t, i) => r.generations.of(t) !== r.seen[i]);
    if (at >= 0) return r.tables[at] === "*" ? "every table" : r.tables[at];
  }
  return null;
}

/**
 * Why a remembered answer no longer stands (AFK-3914): what it read that has
 * moved, named as `movedRead` names it, else `time` where only its time has
 * run out, and null where it still stands.
 */
function droppedBy(entry: Entry<unknown>, now: number): string | null {
  return movedRead(entry) ?? (now >= entry.until || now < entry.at ? "time" : null);
}

/** How often the memo logs what its fresh computations were for. */
export const FRESH_LOG_MS = 10 * 60_000;

/** How many memoised reads each log line names, the most computed first. */
const FRESH_LOG_KEYS = 8;

/** A memoised read as the log names it: a route by its path, whoever asked and with whatever query. */
function readName(key: string): string {
  return key.replace(/ as .*$/, "").replace(/\?.*$/, "");
}

/** Count a fresh computation of `key`, for `cause`: `first` where nothing was remembered. */
function noteFresh(key: string, cause: string): void {
  const counts = memo().fresh;
  const name = readName(key);
  let causes = counts.get(name);
  if (!causes) counts.set(name, (causes = new Map()));
  causes.set(cause, (causes.get(cause) ?? 0) + 1);
}

/**
 * Log what the memoised reads computed afresh for, since the last line
 * (AFK-3914), and start counting again: which writer drops a shared read is
 * read off the server's log, as `read-memo: inbox computed 41 times: the
 * live map 22, time 9, sessions 6, first 4`.
 */
export function sayFresh(counts: Map<string, Map<string, number>> = memo().fresh): void {
  const total = (causes: Map<string, number>) => [...causes.values()].reduce((a, b) => a + b, 0);
  const named = [...counts].sort(([, a], [, b]) => total(b) - total(a)).slice(0, FRESH_LOG_KEYS);
  for (const [name, causes] of named) {
    const each = [...causes].sort(([, a], [, b]) => b - a).map(([cause, n]) => `${cause} ${n}`);
    log.info("read-memo", `${name} computed ${total(causes)} times: ${each.join(", ")}`);
  }
  counts.clear();
}

/**
 * A reading kept outside the memo by a module of its own (AFK-1832), such
 * as each product's Plan (`plan-kept.ts`): worked out with what it
 * read recorded as a memoised answer's is, so it is judged the same way.
 */
export type KeptRead<T> = Entry<T>;

/** `compute()` with what it read, standing at most `keepMs`, or less where an answer it used stands less. */
export async function keepRead<T>(compute: () => Promise<T>, keepMs: number): Promise<KeptRead<T>> {
  const now = Date.now();
  const memory = memoryVersion();
  const presses = pressesNow();
  const live = memo().fingerprint();
  const recorder: Recorder = { reads: new Map(), live: false, until: now + keepMs };
  const value = await recordReads(recorder, compute);
  return {
    value,
    at: now,
    until: recorder.until,
    memory,
    presses,
    live: recorder.live ? live : null,
    reads: [...recorder.reads].map(([generations, names]) => ({ generations, tables: [...names.keys()], seen: [...names.values()] })),
  };
}

/**
 * Everything a computation could read that has moved in this process: a
 * computation begun at one stamp reads at least as new as a request made at
 * the same stamp, which may then join it, as `remember`'s flights are joined.
 */
export function readStamp(): string {
  return `${bumpCount()} ${memoryVersion()} ${memo().fingerprint()}`;
}

/**
 * What has outdated a kept reading: `read` where something it read has
 * moved since, `time` where only its time has run out, and null where it
 * still stands.
 */
export function keptMoved(kept: KeptRead<unknown>, now: number = Date.now()): "read" | "time" | null {
  if (readsMoved(kept)) return "read";
  return now >= kept.until || now < kept.at ? "time" : null;
}

/**
 * Have the answer being worked out stand no later than `at` (AFK-11787):
 * one that names when afk reads something again is never served past that
 * time, and one whose time has already passed is not remembered at all.
 */
export function standUntil(at: number): void {
  const r = currentRecorder();
  if (!r) return;
  const stand = Math.max(at, Date.now());
  r.until = Math.min(r.until, stand);
  r.stand = Math.min(r.stand ?? stand, stand);
}

/** `done`, or `ms` gone, whichever comes first; the timer goes either way. */
export async function atMost(done: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** An answer used inside another computation: what it read, the outer one read too. */
function pass(outer: Recorder | undefined, entry: Entry<unknown>): void {
  if (!outer) return;
  for (const r of entry.reads) noteTables(outer, r.generations, r.tables, r.seen);
  if (entry.live !== null) outer.live = true;
  // An answer inside another stands no longer than the one it used: the
  // chrome's status holds the Inbox's keys, and the Inbox has a bucket.
  outer.until = Math.min(outer.until, entry.until);
  if (entry.stand !== undefined) outer.stand = Math.min(outer.stand ?? entry.stand, entry.stand);
}

/** Forget every answer: for tests. */
export function forgetReads(): void {
  memo().entries.clear();
  memo().kinds.clear();
  memo().pending.clear();
  for (const timer of memo().trailing.values()) clearTimeout(timer);
  memo().trailing.clear();
  for (const forget of forgets()) forget();
}

/**
 * Keeps outside the memo that `forgetReads` clears too, such as the cells'
 * kept projections (AFK-3312). On `globalThis`, as the memo is, so a keep
 * registered by either bundle's copy of its module is cleared by both.
 */
function forgets(): Set<() => void> {
  const held = globalThis as unknown as { __afkReadForgetsV1?: Set<() => void> };
  return (held.__afkReadForgetsV1 ??= new Set());
}

/** Have `forgetReads` clear this keep too. */
export function forgetWith(forget: () => void): void {
  forgets().add(forget);
}

/**
 * `compute()`, remembered under `key` while nothing it read has changed, for
 * at most `MEMO_KEEP_MS`, and within one `bucketMs` where given. A call the
 * suite is counting computes afresh, so a statement budget measures the read
 * and not the memo. `keep` says whether an answer is worth remembering.
 *
 * With `lastRead` (AFK-3914), an answer whose time alone has run out, read
 * within `MEMO_KEEP_MS`, is answered as it was while one computation runs
 * behind it, nobody's request: a caller then waits for a fresh read only
 * where something it read has moved. An answer used that way stands, inside
 * another, no longer than it did (`pass`).
 *
 * With `settleMs` (AFK-9105), an answer whose reads alone have moved stands
 * until `settleMs` after it began, within its bucket, unless a press came
 * since it began; `fresh` asks past that, as a decision acting on the read
 * does (Verification standard 2.16). Such a look arms the recompute at the
 * settle's end (`settleBehind`), and that nudges where `changed` says the
 * answer did.
 */
export async function remember<T>(
  key: string,
  compute: () => Promise<T>,
  opts: RememberOpts<T> = {},
): Promise<T> {
  if (inCountedCall()) return await compute();
  const m = memo();
  const outer = currentRecorder();
  const now = Date.now();
  const hit = m.entries.get(key) as Entry<T> | undefined;
  const dropped = hit ? droppedBy(hit, now) : "first";
  if (hit && dropped === null) {
    if (!outer) said("hit", "answered");
    pass(outer, hit);
    return hit.value;
  }
  if (hit && settles(hit, dropped, now, opts)) {
    settleBehind(key, compute, opts, hit.at + opts.settleMs! - now);
    if (!outer) said("hit", "answered");
    pass(outer, hit);
    return hit.value;
  }
  if (hit && dropped === "time" && opts.lastRead && now >= hit.at && now < hit.at + MEMO_KEEP_MS) {
    if (!m.pending.has(key)) {
      noteFresh(key, "time");
      const behind = outsideReads(() => outsideRequest(() => fly(key, compute, opts, Date.now())));
      behind.done.catch((e) => log.error("read-memo", `reading ${readName(key)} behind its last read failed`, e));
    }
    if (!outer) said("hit", "answered");
    pass(outer, hit);
    return hit.value;
  }
  const bumps = bumpCount();
  const memory = memoryVersion();
  const presses = personPressCount();
  const live = m.fingerprint();
  // A miss joins a computation already on its way, so long as nothing at
  // all has changed since it began: what it reads is then at least as new
  // as this request.
  const flying = m.pending.get(key) as Flight<T> | undefined;
  if (flying && flying.bumps === bumps && flying.memory === memory && flying.presses === presses && flying.live === live) {
    if (!outer) said("joined", "joined");
    const entry = await follow(flying.note, flying.done);
    pass(outer, entry);
    return entry.value;
  }
  if (!outer) said("computed", "computed");
  noteFresh(key, dropped ?? "first");
  const { note, done } = fly(key, compute, opts, now);
  const entry = await follow(note, done);
  pass(outer, entry);
  return entry.value;
}

/** Count how the memo answered a request's own read, and note it on the request (AFK-11001). */
function said(count: "hit" | "joined" | "computed", how: "answered" | "joined" | "computed"): void {
  memo().said[count]++;
  noteMemo(how);
}

/** What `remember` takes beside the key and the computation. */
export interface RememberOpts<T> {
  bucketMs?: number;
  keep?: (value: T) => boolean;
  lastRead?: boolean;
  /** How long an answer whose reads have moved still stands, with no press since it began (AFK-9105). */
  settleMs?: number;
  /**
   * Whether a settled answer stands until its net (`MEMO_KEEP_MS`), past
   * its bucket too, rather than `settleMs` (AFK-12538), though never past a
   * time it names afk reading something again (`standUntil`): its recompute is still armed
   * `settleMs` after it began, or at once where a look comes later, so a
   * look past `settleMs` is answered from it while one recompute runs
   * behind, and the tab is nudged once that changes the answer.
   */
  settlesToNet?: boolean;
  /** Read past a settle: a decision acts on this read. */
  fresh?: boolean;
  /**
   * Whether a change that follows a press breaks the settle too, as a
   * person's own press does (`noteFollowingPress`): for a read of the
   * Inbox's summary, which moves a moment after the press that moved it.
   */
  follows?: boolean;
  /** Whether a recompute at a settle's end changed the answer, and so nudges. Absent, it never nudges. */
  changed?: (before: T, after: T) => boolean;
  /** The answer's size, noted once as it is stored, for the memo's reading (`memoKeeps`, AFK-12742): never a walk of the value. */
  sizeOf?: (value: T) => number;
}

/**
 * Whether a remembered answer whose reads have moved still stands
 * (AFK-9105): asked with `settleMs` and not `fresh`, begun under `settleMs`
 * ago and within its bucket, or with `settlesToNet` within its net, past
 * its bucket too, but never past a time it names afk reading something
 * again (`stand`, AFK-12538), and no press since it began: a person's own, or
 * with `follows` one that follows a press too. A read that keeps the
 * Inbox's summary marks a following press itself, so the shared Inbox and
 * its route never take `follows`, or their own answer would never settle.
 */
function settles<T>(hit: Entry<T>, dropped: string | null, now: number, opts: RememberOpts<T>): boolean {
  if (!opts.settleMs || opts.fresh) return false;
  // One that settles to its net stands past its bucket too, so a look at a board whose bucket has passed is not cold.
  if (dropped === "time" && !opts.settlesToNet) return false;
  return now >= hit.at && withinSettle(hit, now, opts) && !pressedSince(hit, opts);
}

/** Whether `hit` is still within its settle: `settleMs` and its bucket, or with `settlesToNet` its net and any `stand`. */
function withinSettle<T>(hit: Entry<T>, now: number, opts: RememberOpts<T>): boolean {
  if (!opts.settlesToNet) return now - hit.at < opts.settleMs! && now < hit.until;
  return now - hit.at < MEMO_KEEP_MS && (hit.stand === undefined || now < hit.stand);
}

/** Whether a press came since `hit` began: a person's own, or with `follows` one that follows a press too. */
function pressedSince<T>(hit: Entry<T>, opts: RememberOpts<T>): boolean {
  return opts.follows ? hit.presses.all !== pressCount() : hit.presses.person !== personPressCount();
}

/**
 * Arm the recompute at the end of `key`'s settle, `inMs` from now, where
 * none is armed (AFK-9105): only a look answered from a settled answer arms
 * one, so nothing runs with no tab watching. It runs as a last read's does,
 * nobody's request, only where the answer still stands on moved reads and
 * no computation of it is on its way, and is counted as `settled` in the
 * memo's lines. Where `changed` says the answer moved, it nudges as a write
 * does (`nudgeForWrite`), which leaves every other memoised read standing.
 */
function settleBehind<T>(key: string, compute: () => Promise<T>, opts: RememberOpts<T>, inMs: number): void {
  const m = memo();
  if (m.trailing.has(key)) return;
  const timer = setTimeout(() => {
    m.trailing.delete(key);
    const entry = m.entries.get(key) as Entry<T> | undefined;
    // One that settles to its net is worked out again where only its bucket has passed, too.
    if (!entry || m.pending.has(key) || (opts.settlesToNet ? droppedBy(entry, Date.now()) : movedRead(entry)) === null) return;
    noteFresh(key, "settled");
    const behind = outsideReads(() => outsideRequest(() => fly(key, compute, opts, Date.now())));
    behind.done
      .then((after) => {
        if (opts.changed?.(entry.value, after.value)) nudgeForWrite();
      })
      .catch((e) => log.error("read-memo", `reading ${readName(key)} at the end of its settle failed`, e));
  }, Math.max(0, inMs));
  timer.unref?.();
  m.trailing.set(key, timer);
}

/**
 * One computation of `key`, begun at `now`, as the flight a miss may join:
 * once it ends its answer is remembered, where `keep` says it is worth it,
 * and the flight is gone either way.
 */
function fly<T>(key: string, compute: () => Promise<T>, opts: { bucketMs?: number; keep?: (value: T) => boolean; sizeOf?: (value: T) => number }, now: number): Flight<T> {
  const m = memo();
  const bumps = bumpCount();
  const memory = memoryVersion();
  const presses = pressesNow();
  const live = m.fingerprint();
  const recorder: Recorder = { reads: new Map(), live: false, until: untilFor(now, opts.bucketMs) };
  const { note, done: computed } = sharedRead(async (): Promise<Entry<T>> => {
    const value = await recordReads(recorder, compute);
    return {
      value,
      at: now,
      until: recorder.until,
      ...(recorder.stand !== undefined ? { stand: recorder.stand } : {}),
      memory,
      presses,
      live: recorder.live ? live : null,
      reads: [...recorder.reads].map(([generations, names]) => ({
        generations,
        tables: [...names.keys()],
        seen: [...names.values()],
      })),
    };
  }, readName(key));
  const flight: Flight<T> = { bumps, memory, presses: presses.person, live, note, done: computed };
  // A write while it computed needs no check here: each table was kept
  // at its generation when first read, and the memory and the live map
  // as they were at the start, so the next request sees what moved.
  flight.done = computed
    .then((entry) => {
      if (opts.keep?.(entry.value) ?? true) store(m, key, entry, opts.sizeOf);
      return entry;
    })
    .finally(() => {
      if (m.pending.get(key) === flight) m.pending.delete(key);
    });
  m.pending.set(key, flight as Flight<unknown>);
  return flight;
}

/** A response as the memo keeps it: the body read once, its hash beside it. */
interface Rendered {
  status: number;
  headers: [string, string][];
  body: string;
  /** Null for anything but a 200 of JSON, which neither a 304 nor the memo serves. */
  etag: string | null;
}

function isJson(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").includes("application/json");
}

async function render(res: Response): Promise<Rendered> {
  const body = await res.text();
  const etag =
    res.status === 200 && isJson(res) ? `"${createHash("sha1").update(body).digest("base64url")}"` : null;
  return { status: res.status, headers: [...res.headers], body, etag };
}

/** Does `If-None-Match` name this ETag? Weak or strong, and `*`. */
function matches(req: Request | undefined, etag: string): boolean {
  const asked = req?.headers.get("if-none-match");
  if (!asked) return false;
  return asked.split(",").some((tag) => {
    const t = tag.trim().replace(/^W\//, "");
    return t === "*" || t === etag;
  });
}

function respond(out: Rendered, req: Request | undefined): Response {
  const headers = new Headers(out.headers);
  if (out.etag === null) return new Response(out.body, { status: out.status, headers });
  headers.set("ETag", out.etag);
  // Asked again every time, and answered 304 where it has not changed.
  headers.set("Cache-Control", "no-cache");
  if (matches(req, out.etag)) {
    memo().said.notModified++;
    headers.delete("content-type");
    headers.delete("content-length");
    return new Response(null, { status: 304, headers });
  }
  return new Response(out.body, { status: out.status, headers });
}

/**
 * A JSON GET route: its answer carries an ETag and a 304 where the tab holds
 * it, and with `memo` it is remembered per URL (path and query) by
 * `remember`. Only a route whose reads are the store, the live map and
 * hand-nudged state may take `memo`: anything else it reads would stand for
 * up to `MEMO_KEEP_MS`. A call with no request (the suite's) is answered
 * as the route always was.
 */
export function readRoute<A extends unknown[], T = any>(
  handler: (...args: A) => Promise<Response>,
  opts: {
    memo?: boolean;
    bucketMs?: number;
    sight?: SightCut<T>;
    /**
     * Remembered per person on a hub (AFK-1040): for a read whose figures
     * are a person's own, such as Overview's Needs you, which a cut of the
     * shared answer cannot work out. A Mac's is remembered once, as before.
     */
    perPerson?: boolean;
    /** How long an answer stands while only the line has moved (AFK-9105): `remember`'s `settleMs`. */
    settleMs?: number;
    /** Whether a change that follows a press breaks the settle too: `remember`'s `follows`. */
    follows?: boolean;
    /** Whether a settled answer stands until its net, recomputed behind the look: `remember`'s `settlesToNet`. */
    settlesToNet?: boolean;
  } = {},
): (...args: A) => Promise<Response> {
  return async (...args: A): Promise<Response> => {
    const req = args[0] instanceof Request ? args[0] : undefined;
    if (!opts.memo || !req) {
      if (req) memo().said.direct++;
      const res = await handler(...args);
      // A stream, a file or a failure goes out as the handler made it.
      if (res.status !== 200 || !isJson(res)) return res;
      return respond(noted(await cut(await render(res), req, opts.sight)), req);
    }
    const url = new URL(req.url);
    const who = opts.perPerson && hasOwnSight(req) ? ` as ${req.headers.get(PERSON_HEADER)}` : "";
    const out = await remember(`route ${url.pathname}${url.search}${who}`, async () => render(await handler(...args)), {
      bucketMs: opts.bucketMs,
      keep: (r) => r.etag !== null,
      sizeOf: (r) => r.body.length,
      settleMs: opts.settleMs,
      follows: opts.follows,
      settlesToNet: opts.settlesToNet,
      // A recompute at a settle's end nudges only where the tab would draw something new.
      changed: (before, after) => before.etag !== after.etag,
    });
    return respond(noted(await cut(out, req, opts.sight)), req);
  };
}

/**
 * The answer's size on the request's note, for its route's timings
 * (AFK-1745): the body as rendered, which a tab already holding it is sent
 * as a 304 instead, so the reading is what a fresh read costs.
 */
function noted(out: Rendered): Rendered {
  const note = requestNote();
  if (note) note.bytes = Buffer.byteLength(out.body);
  return out;
}

/**
 * A read's answer cut to what one person may see (AFK-1039): the whole
 * answer is worked out and remembered once for everyone, and each person
 * on a hub is sent only the rows of the scopes they hold. A Mac's person, a
 * machine and a test are sent it whole.
 */
export type SightCut<T> = (body: T, sight: Sight, req: Request) => T | Promise<T>;

async function cut<T>(out: Rendered, req: Request | undefined, sightCut: SightCut<T> | undefined): Promise<Rendered> {
  if (!sightCut || !req || out.etag === null || !hasOwnSight(req)) return out;
  const body = JSON.stringify(await sightCut(JSON.parse(out.body) as T, sightFrom(req), req));
  const headers = out.headers.filter(([name]) => name.toLowerCase() !== "content-length");
  return { ...out, headers, body, etag: `"${createHash("sha1").update(body).digest("base64url")}"` };
}

