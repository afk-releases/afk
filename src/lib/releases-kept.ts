import { AsyncLocalStorage } from "node:async_hooks";
import { nudge } from "./live";
import { behindNote, behindRequest, enterStage, keptWaitMs, noteKeptWait, type KeptWait } from "./request-note";
import { inCountedCall } from "./store/connection";
import { outsideReads, recordReads, type Generations, type Recorder } from "./store/reads";
import { log } from "./log";

/* ---------------------------------------------------------------------------
 * Releases' slow reads, kept (AFK-1672): a gate's judgement, Install now's
 * evidence, a health URL, what App Store Connect sells. Every reader of
 * `readReleases` asks for them on every look, and each costs git, a fetch or
 * a range of verdicts.
 *
 * - **Inside its time-to-live a reading is served at once**, so long as what
 *   it stands on hasn't moved. A reading names what it read of the store with
 *   `still`, a cheap read whose answer changes exactly when the reading would
 *   (a chain step's deliveries, its overrides, the verdicts on its range and
 *   their held cards). The tables `still` read are watched at their
 *   generations, which every server's writes bump through the store's NOTIFY,
 *   so a write anywhere asks `still` again; only an answer that differs drops
 *   the reading. A verdict on a commit outside its range drops nothing.
 * - **A dropped or expired reading is read again behind the page.** The look
 *   that begins the read waits for it up to `waitMs`; past that, and for any
 *   look while it runs, the reading it had is served, marked with when it
 *   was read, or nothing where there was none yet, and the server nudges once
 *   the fresh one is in, so the page asks again.
 * - **A look's waits share one bound** (AFK-13821): its first wait takes a
 *   deadline, its start and `waitMs`, and each later wait it meets in series
 *   ends by then (`keptWaitMs`), so readings met one after another cost the
 *   look `KEPT_WAIT_MS` in all, not each. A wait behind the look, inside a
 *   nest's read, neither takes nor keeps it, since cutting it would leave
 *   the nest refreshing and read it again; nor does a cold wait given a
 *   longer `coldWaitMs`, a first reading after a boot, or a wait of none.
 * - **A press reads afresh** (`refreshKept`): Override drops the readings
 *   of its version on its target and waits for them read again up to its
 *   deadline, well inside the door's cut, then answers with the reading
 *   going on behind it (AFK-4714), nudging once it is in, so whoever acted
 *   never sees their act judged stale.
 * - **A reading may be made of others** (`nests`, AFK-2270): Releases whole,
 *   per product, holds each judgement and health it was served. It stands
 *   only while every one of them still does, so it lives no longer than the
 *   shortest; one served refreshing, or not yet at all, leaves it
 *   refreshing, read again once that one's flight has landed. One served
 *   so over a failure that still stands, or a nest still standing as it
 *   was served, is still on its way (AFK-9097), so a failing reading reads
 *   the nests made of it again at most once a minute too. A press on a
 *   tag re-reads such a reading after the tagged ones it holds, and one made
 *   of that after it, each once (AFK-6102), and no other.
 * - **A read that fails stands as a failure** for `KEPT_FAILED_MS`
 *   (AFK-8806, AFK-8952): a look inside that minute starts no read. With a
 *   good reading kept, it is served with when it was read, marked refreshing,
 *   for as long again as it would have stood, counted from when it was read;
 *   past that, or with nothing good kept, the look answers null at once, and
 *   `keptUnread` says when afk reads it again, so a page says it couldn't be
 *   read rather than that it is still being read. The first look after that
 *   time starts the read again, and so does a press (`refreshKept`).
 * - **A reading may watch its own read** (`watchRead`): a write to any table
 *   it named reads it again, unless every table written has a cheap read of
 *   its own (`stillFor`) and each answers as it did. What it reads outside
 *   the store and keeps in memory is named on each look (`beside`), and an
 *   answer that differs drops it.
 *
 * - **A look that waits says on what** (AFK-13204): each wait is noted on
 *   the request (`noteKeptWait`) by the reading's kind and why it had
 *   nothing fresh (`KeptWhy`), a joined read giving the reason it began, so
 *   a slow look's line names them. The keys let go at the cap or by a slot
 *   are remembered, keys alone, so a reading evicted reads apart from one
 *   never read.
 *
 * Module state, on `globalThis` as the read memo's is: a run can't
 * hot-reload it, so a change here wants a restart.
 * ------------------------------------------------------------------------- */

export interface Kept<T> {
  value: T;
  /** When it was read. */
  at: string;
  /** Older than it should be, and being read again. */
  refreshing: boolean;
}

export interface KeepSpec<T> {
  key: string;
  ttlMs: number;
  /** A reading's own time-to-live, where it depends on what was read: in place of `ttlMs`. */
  ttlOf?: (value: T) => number;
  read: () => Promise<T>;
  /** What the store holds under a reading, as one string: an answer that differs drops it. */
  still?: (value: T) => Promise<string>;
  /** Names `refreshKept` reads afresh by: `step:<product>:<target>:<version>`. */
  tags?: string[];
  /**
   * Where the reading stands, when its key says what it was made from (AFK-6102): a reading under a new key in the same
   * slot replaces the one before it, so a superseded reading is never read again by a refresh that reaches it.
   */
  slot?: string;
  /** Made of other kept readings, standing only while each does. */
  nests?: boolean;
  /** Watch the tables the read itself names, as well as `still`'s. */
  watchRead?: boolean;
  /** A watched table's cheap read, asked before reading it all again: the same answer keeps it. */
  stillFor?: Record<string, () => Promise<string>>;
  /** What the look holds of the world outside the store, as one string: an answer that differs drops it. */
  beside?: string;
}

interface Watched {
  generations: Generations;
  tables: string[];
  seen: number[];
}

/** A reading another was made of, as it was when served. */
interface Held {
  entry: Entry;
  at: number;
  drops: number;
  /** When its last read had failed, and whether it answered (AFK-9097). */
  failed: number | null;
  answered: boolean;
}

interface Entry {
  spec: KeepSpec<unknown>;
  value: unknown;
  has: boolean;
  at: number;
  answer: string | null;
  watched: Watched[];
  /** Bumped by each drop; a read clears only the drops it began after. */
  drops: number;
  readDrops: number;
  flight: Promise<void> | null;
  /** A look gave up waiting on the flight, so its end nudges. */
  late: boolean;
  /** The tables the read itself named (`watchRead`), and each `stillFor` answer. */
  readWatched: Watched[];
  answers: Map<string, string>;
  /** `beside` as it was when read. */
  besideRead: string | undefined;
  /** The readings it was made of (`nests`), and those of them served refreshing or not at all. */
  held: Held[];
  waitingOn: Entry[];
  /** When its last read failed (AFK-8806, AFK-8952), else null. */
  failed: number | null;
  /** Full reads made: for tests. */
  reads: number;
  /** Why the read on its way began (AFK-13204), so a look that joins it says why there was nothing to serve. */
  flightWhy: KeptWhy;
  /** When a look last asked for it, which keeps the map in that order: the idle are let go of from its front (`KEPT_IDLE_MS`). */
  looked: number;
  /** No look has asked for it in `KEPT_IDLE_MS`: its `spec` is a stub holding only tags, until a look puts its own back (AFK-15192). */
  idle: boolean;
}

/**
 * Why a look found nothing fresh to serve and waited on a read (AFK-13204),
 * as a slow look's line names it: `never-read`, no reading under its key on
 * this server since it started; `evicted`, let go at `MAX_ENTRIES`;
 * `replaced`, its slot took a new key, as a new version makes one; `failed`,
 * its last read failed; `dropped`, a press read it afresh; `expired`, past
 * its time to live; `beside-moved`, what it read outside the store differs;
 * `nest-moved`, a reading it is made of no longer stands; `store-moved`,
 * what it read of the store moved, so it is asked again.
 */
export type KeptWhy = "never-read" | "evicted" | "replaced" | "failed" | "dropped" | "expired" | "beside-moved" | "nest-moved" | "store-moved";

/** How long a look waits for readings on their way before it paints without them: all of them, from its first wait (AFK-13821). */
export const KEPT_WAIT_MS = 300;
/**
 * How long a reading whose git is keyed by commits stands, at most, while
 * what it read of the store reads the same (AFK-2109, AFK-3027): a backstop
 * for a git read that failed without throwing, which no `still` can see.
 */
export const KEPT_MAX_MS = 15 * 60_000;
const MAX_ENTRIES = 500;
/**
 * How long a reading no look has asked for keeps the context of the look
 * that made it (AFK-15042): an hour, past every reading's time to live and
 * twice it, the longest a failure serves its good one, so a look after it
 * reads it afresh anyway. An entry's `spec` holds that look's context, its
 * deliveries and chains among it, so a version's readings that no look
 * asks for once a newer version came held a look's world each until
 * `MAX_ENTRIES` more came: deliveries.ts held 36 MiB of a hub leader's heap
 * by its tenth hour, 40 MiB by its 22nd (AFK-14340). Past it the entry
 * keeps its reading and when it was read, and lets go of the rest
 * (`dropIdle`), so a look that comes back serves it, refreshing, inside
 * `KEPT_WAIT_MS` rather than waiting cold (AFK-15192).
 */
export const KEPT_IDLE_MS = 4 * KEPT_MAX_MS;
/**
 * How many let-go keys are remembered (AFK-13204), keys alone, so a look
 * can tell a reading evicted or replaced from one never read: four times
 * `MAX_ENTRIES`, enough for the map to turn over four times between two
 * looks at one product, at a few hundred bytes a key. Past it the oldest
 * is forgotten, and reads as never read.
 */
const MAX_LET_GO = 4 * MAX_ENTRIES;
/** How long a read that failed stands as a failure before a look starts it again (rule 2.14, AFK-8806, AFK-8952). */
export const KEPT_FAILED_MS = 60_000;

const g = globalThis as unknown as {
  __afkReleasesKeptV1?: Map<string, Entry>;
  __afkReleasesKeptSlotsV1?: Map<string, string>;
  __afkReleasesKeptGoneV1?: Map<string, number>;
  __afkReleasesKeptLetGoV1?: Map<string, "evicted" | "replaced">;
};
const entries = () => (g.__afkReleasesKeptV1 ??= new Map());
/** Each slot's key, as it was last kept. */
const slots = () => (g.__afkReleasesKeptSlotsV1 ??= new Map());
/** The reads made of the readings each slot has replaced, under the slot and a colon, as a key is: for tests. */
const gone = () => (g.__afkReleasesKeptGoneV1 ??= new Map());
/** The keys let go, oldest first, and how (AFK-13204): bounded by `MAX_LET_GO`, and read only for a key with no entry. */
const letGo = () => (g.__afkReleasesKeptLetGoV1 ??= new Map());

/**
 * Lets go of what the readings no look has asked for in `KEPT_IDLE_MS` hold
 * of the looks that made them, from the front of the map, kept in the order
 * looks asked (AFK-15192): each keeps its reading, when it was read and
 * what it read beside, and its `spec` becomes a stub holding only the tags
 * a press reaches it by, its own and those of the readings it held. A look
 * that comes back reads it `expired`, and serves it refreshing. One with a
 * read on its way is left to a later look, since the read puts back what
 * this lets go of.
 */
function dropIdle(m: Map<string, Entry>, now: number): void {
  for (const x of m.values()) {
    if (now - x.looked < KEPT_IDLE_MS) break;
    if (x.idle || x.flight) continue;
    const tags = heldTags(x, new Set());
    Object.assign(x, {
      spec: { key: x.spec.key, ttlMs: 0, read: unread, ...(tags.size ? { tags: [...tags] } : {}) },
      idle: true,
      answer: null,
      watched: [],
      readWatched: [],
      answers: new Map(),
      held: [],
      waitingOn: [],
    });
  }
}

/** An idle reading's read: never called, since a look puts its own `spec` back before it reads. */
const unread = (): Promise<never> => Promise.reject(new Error("an idle kept reading is read only through a look's own spec"));

/** A reading's tags, and those of every reading it holds, however deep. */
function heldTags(e: Entry, seen: Set<Entry>): Set<string> {
  const tags = new Set(e.spec.tags ?? []);
  seen.add(e);
  for (const h of e.held) if (!seen.has(h.entry)) for (const t of heldTags(h.entry, seen)) tags.add(t);
  return tags;
}

function forget(key: string, how: "evicted" | "replaced"): void {
  entries().delete(key);
  const m = letGo();
  m.delete(key);
  m.set(key, how);
  if (m.size > MAX_LET_GO) m.delete(m.keys().next().value!);
}

/** Forget every reading: for tests. */
export function forgetKept(): void {
  entries().clear();
  slots().clear();
  gone().clear();
  letGo().clear();
}

/** Wait for every read on its way, saying whether there was one: for tests. */
export async function keptSettled(): Promise<boolean> {
  const flights = [...entries().values()].map((e) => e.flight).filter((f) => f !== null);
  await Promise.all(flights);
  return flights.length > 0;
}

/** How many times a reading has been read whole: for tests. */
export function keptReads(key: string): number {
  return entries().get(key)?.reads ?? 0;
}

/** The spec a reading holds, a look's own or, while idle, the stub left in its place: for tests. */
export function keptSpecOf(key: string): KeepSpec<unknown> | undefined {
  return entries().get(key)?.spec;
}

/** The tables a reading watches, its read's and its `still`'s: for tests. */
export function keptWatches(key: string): { read: string[]; still: string[] } {
  const e = entries().get(key);
  const names = (ws: Watched[]) => [...new Set(ws.flatMap((w) => w.tables))].filter((t) => t !== "*").sort();
  return { read: e ? names(e.readWatched) : [], still: e ? names(e.watched) : [] };
}

/** The keys of every reading whose key starts so: for tests. */
export function keptKeys(prefix: string): string[] {
  return [...entries().keys()].filter((key) => key.startsWith(prefix));
}

/** How many times every reading whose key starts so has been read whole: for tests. */
export function keptReadsOf(prefix: string): number {
  const replaced = [...gone()].reduce((n, [key, reads]) => n + (key.startsWith(prefix) ? reads : 0), 0);
  return [...entries()].reduce((n, [key, e]) => n + (key.startsWith(prefix) ? e.reads : 0), replaced);
}

/** A nesting reading's collection, while it reads. */
interface Nest {
  held: Map<Entry, Held>;
  waitingOn: Set<Entry>;
}

const nesting = ((globalThis as unknown as { __afkKeptNestV1?: AsyncLocalStorage<Nest> }).__afkKeptNestV1 ??= new AsyncLocalStorage<Nest>());

async function watching<T>(fn: () => Promise<T>): Promise<{ value: T; watched: Watched[] }> {
  const recorder: Recorder = { reads: new Map(), live: false, until: Number.POSITIVE_INFINITY };
  const value = await recordReads(recorder, fn);
  return { value, watched: [...recorder.reads].map(([generations, names]) => ({ generations, tables: [...names.keys()], seen: [...names.values()] })) };
}

const movedIn = (ws: Watched[]) => ws.some((w) => w.tables.some((t, i) => w.generations.of(t) !== w.seen[i]));
const moved = (e: Entry) => movedIn(e.watched) || movedIn(e.readWatched);

/** How long a reading stands: its own `ttlOf` where it has one and has been read. */
const ttlOfEntry = (e: Entry): number => (e.has && e.spec.ttlOf ? e.spec.ttlOf(e.value) : e.spec.ttlMs);

/**
 * Whether a look may serve the good reading kept: always while its reads
 * succeed, and while they fail, for as long again as it stands, counted from
 * when it was read (rule 2.14, AFK-8952).
 */
const answering = (e: Entry): boolean => e.has && (e.failed === null || Date.now() - e.at < 2 * ttlOfEntry(e));

/**
 * Whether a reading held by another still stands as it was served, and so
 * do the readings it is made of, however deep (AFK-6102); with `watchOk`,
 * whatever its watched tables say, since its own `still` may yet answer as
 * it did (`recheckHeld`).
 */
function stands(h: Held, watchOk = false): boolean {
  return (
    h.entry.has &&
    h.entry.at === h.at &&
    h.entry.drops === h.drops &&
    h.entry.drops === h.entry.readDrops &&
    h.entry.failed === null &&
    Date.now() - h.entry.at < ttlOfEntry(h.entry) &&
    !(h.entry.spec.nests && nestExpired(h.entry, watchOk)) &&
    (watchOk || !movedDeep(h.entry))
  );
}

/**
 * Whether a reading a nest was served refreshing is still on its way as it
 * was served (AFK-9097): its read is, or the read that failed still stands
 * as a failure, answering or not as it did, or it is a nest that still
 * stands as served, itself waiting. So a failure that holds a reading for a
 * minute holds the nests made of it too, however deep, and a nest reads
 * again at most once a minute over it (rule 2.14).
 */
function onItsWay(h: Held): boolean {
  const w = h.entry;
  if (w.flight) return true;
  if (h.failed !== null && w.failed === h.failed && w.drops === h.drops && failedLately(w) && answering(w) === h.answered) return true;
  return !!w.spec.nests && stands(h);
}

/**
 * Why a nesting reading doesn't stand, past its own: one it holds stopped
 * standing, or one it was served refreshing has since landed. One still on
 * its way leaves it standing, refreshing. With `watchOk`, one whose watched
 * tables alone have moved still stands, until its `still` is asked.
 */
function nestExpired(e: Entry, watchOk = false): boolean {
  return e.held.some((h) => (e.waitingOn.includes(h.entry) ? !onItsWay(h) : !stands(h, watchOk)));
}

/** Whether a reading it holds has a watched table moved, standing otherwise: its `still` is asked before the nest is read again. */
function heldMoved(e: Entry): boolean {
  return e.held.some((h) => !e.waitingOn.includes(h.entry) && stands(h, true) && movedDeep(h.entry));
}

/** Whether a reading's watched tables have moved, or those of one it is made of. */
const movedDeep = (e: Entry): boolean => moved(e) || (!!e.spec.nests && heldMoved(e));

/**
 * Ask each reading a nest holds whose watched tables moved, its own or
 * those of one it is made of, whether it reads as it did (AFK-3378): each
 * is rechecked by its own `still`, and one that answers the same stands as
 * it was served, so the nest does too. One whose answer differs is read
 * again, and the nest with it.
 */
async function recheckHeld(e: Entry): Promise<void> {
  const due = e.held.filter((h) => !e.waitingOn.includes(h.entry) && stands(h, true) && movedDeep(h.entry));
  await Promise.all(due.map((h) => start(h.entry, true)));
}

/**
 * Whether each table the read named that has moved since has a `stillFor`
 * that answers as it did; the generations it reads them at become the ones
 * seen. False where any moved table has none.
 */
async function tablesStill(e: Entry): Promise<boolean> {
  const stillFor = e.spec.stillFor ?? {};
  for (const w of e.readWatched) {
    for (const [i, t] of w.tables.entries()) {
      const now = w.generations.of(t);
      if (now === w.seen[i]) continue;
      const read = stillFor[t];
      if (!read || (await read()) !== e.answers.get(t)) return false;
      w.seen[i] = now;
    }
  }
  return true;
}

async function readInto(e: Entry, recheck: boolean): Promise<void> {
  const spec = e.spec;
  if (recheck && e.has && e.drops === e.readDrops && (spec.still || spec.watchRead || spec.nests) && !(spec.nests && nestExpired(e, true))) {
    try {
      let same = true;
      if (spec.nests) {
        await recheckHeld(e);
        same = !nestExpired(e);
      }
      if (same && spec.still && movedIn(e.watched)) {
        const again = await watching(() => spec.still!(e.value));
        same = again.value === e.answer;
        if (same) e.watched = again.watched;
      }
      if (same && (await tablesStill(e))) return;
    } catch (err) {
      // A `still` or `stillFor` that throws reads as moved: read it all again, and the flight never rejects.
      log.warn("releases-kept", `Releases couldn't recheck ${spec.key}`, err instanceof Error ? err.message : err);
    }
  }
  const drops = e.drops;
  const besideRead = spec.beside;
  const started = Date.now();
  try {
    // Asked before the read, so a write between the two reads it all again rather than keeping what it missed.
    const answers = new Map<string, string>();
    for (const [t, read] of Object.entries(spec.watchRead ? (spec.stillFor ?? {}) : {})) answers.set(t, await read());
    const nest: Nest = { held: new Map(), waitingOn: new Set() };
    const reading = () => (spec.nests ? nesting.run(nest, () => spec.read()) : spec.read());
    const { value, watched: readWatched } = spec.watchRead ? await watching(reading) : { value: await reading(), watched: [] };
    const under = spec.still ? await watching(() => spec.still!(value)) : { value: null, watched: [] };
    Object.assign(e, {
      value,
      has: true,
      at: started,
      answer: under.value,
      watched: under.watched,
      readWatched,
      answers,
      besideRead,
      held: [...nest.held.values()],
      waitingOn: [...nest.waitingOn],
      readDrops: drops,
      failed: null,
      reads: e.reads + 1,
    });
  } catch (err) {
    // Nothing to keep: the failure stands `KEPT_FAILED_MS` (AFK-8806), and a good reading kept keeps when it was read (AFK-8952).
    log.warn("releases-kept", `Releases couldn't read ${spec.key}`, err instanceof Error ? err.message : err);
    e.readDrops = drops;
    e.failed = Date.now();
  }
}

function start(e: Entry, recheck: boolean, why: KeptWhy = recheck ? "store-moved" : "dropped"): Promise<void> {
  if (!e.flight) {
    e.flightWhy = why;
    // Behind the look that began it (AFK-2271): its forks are that look's `behind`, not its own. Outside
    // the reads of whatever began it (AFK-3378): a judgement read inside Releases' read is held by it as a
    // reading (`nests`), and the tables its read and its `still` name are its own to watch, never Releases'.
    e.flight = outsideReads(() => behindRequest(() => readInto(e, recheck))).finally(() => {
      e.flight = null;
      if (e.late) {
        e.late = false;
        nudge();
      }
    });
  }
  return e.flight;
}

const as = <T>(e: Entry, refreshing: boolean): Kept<T> => ({ value: e.value as T, at: new Date(e.at).toISOString(), refreshing });

/**
 * The reading `spec` names: fresh where it stands, else read again, waited
 * on for up to `waitMs`, or what is left of the look's bound where an
 * earlier wait took it (AFK-13821), then the reading it had marked
 * refreshing, or null where there is none yet. With nothing to serve it
 * waits `coldWaitMs`, its own where that is longer.
 */
export async function keep<T>(spec: KeepSpec<T>, waitMs = KEPT_WAIT_MS, coldWaitMs = waitMs): Promise<Kept<T> | null> {
  // A suite counting statements measures the read, never the cache.
  if (inCountedCall()) return { value: await spec.read(), at: new Date().toISOString(), refreshing: false };
  const m = entries();
  const slotMoved = spec.slot !== undefined && takeSlot(spec.slot, spec.key);
  let e = m.get(spec.key);
  // How a look that finds no entry came to (AFK-13204): the cap or its slot let it go, its slot moved on to it, or never read.
  const found: KeptWhy | null = e ? null : (letGo().get(spec.key) ?? (slotMoved ? "replaced" : "never-read"));
  if (!e) {
    e = {
      spec: spec as KeepSpec<unknown>,
      value: undefined,
      has: false,
      at: 0,
      answer: null,
      watched: [],
      drops: 0,
      readDrops: 0,
      flight: null,
      late: false,
      readWatched: [],
      answers: new Map(),
      besideRead: undefined,
      held: [],
      waitingOn: [],
      failed: null,
      reads: 0,
      flightWhy: "never-read",
      looked: 0,
      idle: false,
    };
    if (m.size >= MAX_ENTRIES) forget(m.keys().next().value!, "evicted");
  } else m.delete(spec.key);
  m.set(spec.key, e);
  e.looked = Date.now();
  dropIdle(m, e.looked);
  e.spec = spec as KeepSpec<unknown>;
  e.idle = false;
  const served = (k: Kept<T> | null) => {
    // A reading made of this one holds it as served, and stays refreshing while this one is.
    const nest = nesting.getStore();
    if (nest) {
      nest.held.set(e, { entry: e, at: e.at, drops: e.drops, failed: e.failed, answered: k !== null });
      if (!k || k.refreshing) nest.waitingOn.add(e);
    }
    return k;
  };
  // A read that failed lately starts nothing: the good reading kept, refreshing, or null at once; a press since (a drop) reads again.
  if (failedLately(e)) return served(answering(e) ? as<T>(e, true) : null);
  const expired =
    !e.has || e.failed !== null || e.drops !== e.readDrops || Date.now() - e.at >= ttlOfEntry(e) || spec.beside !== e.besideRead || (!!spec.nests && nestExpired(e, true));
  // Made of a reading still on its way, it is served as it is, refreshing.
  if (!expired && !moved(e) && !(spec.nests && heldMoved(e))) return served(as<T>(e, e.waitingOn.length > 0));
  // A look that finds a read already on its way, with a reading to show, shows it: only the look that began it waits.
  if (e.flight && answering(e)) {
    e.late = true;
    return served(as<T>(e, true));
  }
  const look = lookAt(e, found);
  const done = await waitOn(start(e, !expired, look.why), look.cold ? coldWaitMs : waitMs, look, sharesBound(look, waitMs, coldWaitMs));
  if (done) {
    if (!answering(e)) return served(null);
    // A read that failed, or a drop while it read, leaves it refreshing, and so does a reading it holds that was.
    return served(as<T>(e, e.failed !== null || e.drops !== e.readDrops || (!!spec.nests && e.waitingOn.length > 0)));
  }
  e.late = true;
  return served(answering(e) ? as<T>(e, true) : null);
}

/**
 * Put `key` in `slot`, letting go the reading under the key before it
 * (AFK-6102); whether the slot moved on from another key.
 */
function takeSlot(slot: string, key: string): boolean {
  const before = slots().get(slot);
  const moves = before !== undefined && before !== key;
  const old = moves ? entries().get(before) : undefined;
  if (old) {
    gone().set(`${slot}:`, (gone().get(`${slot}:`) ?? 0) + old.reads);
    forget(before!, "replaced");
  }
  slots().set(slot, key);
  return moves;
}

/**
 * What a look about to wait on `e`'s read notes of its wait (AFK-13204):
 * the reason the read it joins began, or why `e` has nothing fresh, where
 * `found` doesn't already say how it came to have no entry.
 */
function lookAt(e: Entry, found: KeptWhy | null): KeptWait & { why: KeptWhy } {
  const joined = e.flight !== null;
  return {
    kind: /^[a-z-]+(?=:|$)/.exec(e.spec.key)?.[0] ?? "other",
    why: joined ? e.flightWhy : (found ?? unservedWhy(e)),
    cold: !answering(e),
    joined,
    behind: behindNote() !== undefined,
  };
}

/**
 * Whether a wait shares the look's bound (AFK-13821): only the look's own,
 * never one behind it, and never a cold wait given longer, so a first
 * reading after a boot can land.
 */
const sharesBound = (look: KeptWait, waitMs: number, coldWaitMs: number): boolean => !look.behind && !(look.cold && coldWaitMs > waitMs);

/**
 * Wait on `flight` up to `waitMs`, or, where it `shares` the look's bound,
 * until that runs out (AFK-13821), saying whether it landed: the look's
 * wait, split apart in a slow look's reading (AFK-7934), with which reading
 * it waited on and why (`look`, AFK-13204).
 */
async function waitOn(flight: Promise<void>, waitMs: number, look: KeptWait & { why: KeptWhy }, shares: boolean): Promise<boolean> {
  const leave = enterStage("kept");
  const began = performance.now();
  const ms = shares ? keptWaitMs(waitMs, began) : waitMs;
  try {
    // With the look's bound spent it waits on nothing: the read on its way can't have landed, or the look would have served it.
    if (ms <= 0 && waitMs > 0) return false;
    return await Promise.race([flight.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), ms).unref?.())]);
  } finally {
    leave();
    noteKeptWait(look, performance.now() - began);
  }
}

/**
 * Why a kept entry with no read on its way has nothing fresh to serve
 * (AFK-13204), in the order `keep` reads it expired, else moved: what it
 * reads of the store, or of a reading it holds, has moved since. An entry
 * with no reading and no read on its way has always failed, since every
 * read ends with one or the other.
 */
function unservedWhy(e: Entry): KeptWhy {
  return UNSERVED.find(([, holds]) => holds(e))?.[0] ?? "store-moved";
}

/** Each reason a kept entry can't be served, with what makes it so, in the order `unservedWhy` asks. */
const UNSERVED: [KeptWhy, (e: Entry) => boolean][] = [
  ["failed", (e) => e.failed !== null],
  ["expired", (e) => Date.now() - e.at >= ttlOfEntry(e)],
  ["beside-moved", (e) => e.spec.beside !== e.besideRead],
  ["nest-moved", (e) => !!e.spec.nests && nestMoved(e)],
];

/** Whether a reading it is made of no longer stands, or has a watched table moved. */
const nestMoved = (e: Entry): boolean => nestExpired(e, true) || heldMoved(e);

/** Whether a reading's last read failed inside `KEPT_FAILED_MS`, with no drop since and no read on its way. */
const failedLately = (e: Entry): boolean => e.failed !== null && !e.flight && e.drops === e.readDrops && Date.now() - e.failed < KEPT_FAILED_MS;

/**
 * When afk reads again the reading `key` names, where its last read failed
 * and that failure still stands with no good reading to answer for it
 * (AFK-8806, AFK-8952), as an ISO time; null otherwise, as while it is still
 * being read. A reader that met
 * null from `keep` asks this to tell a failure from a reading under way.
 */
export function keptUnread(key: string): string | null {
  const e = entries().get(key);
  return e && failedLately(e) && !answering(e) ? new Date(e.failed! + KEPT_FAILED_MS).toISOString() : null;
}

/**
 * The reading `key` names as it stands, and what the look that read it held
 * beside it (AFK-4290): no read is begun and nothing is waited on, and
 * `beside` isn't asked, so a reader with no look of its own at the world
 * outside the store (the move sheet over Releases, whose page asks it on
 * every nudge) costs nothing. Null where there is none, or it has expired,
 * moved or been dropped; a reading made of one still on its way stands,
 * refreshing.
 */
export function standing<T>(key: string): { kept: Kept<T>; beside: string | undefined } | null {
  const e = entries().get(key);
  if (!e || !e.has || e.drops !== e.readDrops || Date.now() - e.at >= ttlOfEntry(e) || moved(e) || (!!e.spec.nests && nestExpired(e))) return null;
  return { kept: as<T>(e, e.failed !== null || e.waitingOn.length > 0), beside: e.besideRead };
}

/** Let go of each idle reading with this tag, which has no read to run, so the next look reads it afresh (AFK-15192): the readings let go. */
function forgetIdle(tag: string): Set<Entry> {
  const idle = new Set([...entries().values()].filter((e) => e.idle && e.spec.tags?.includes(tag)));
  for (const e of idle) forget(e.spec.key, "evicted");
  return idle;
}

/**
 * Drop every reading with this tag and read each again, waiting for them
 * all; then each reading made of one of them, however deep (AFK-6102), each
 * once and only after every reading it holds that this reads again, so it
 * is made of the fresh ones. A reading made of none of them is left alone.
 */
export async function refreshKept(tag: string): Promise<void> {
  const idle = forgetIdle(tag);
  const all = [...entries().values()];
  const tagged = all.filter((e) => e.spec.tags?.includes(tag) && !e.spec.nests);
  const nests = new Set(all.filter((e) => e.spec.nests && e.spec.tags?.includes(tag)));
  // A reading made of one let go idle is read again too.
  const reached = (h: Held) => tagged.includes(h.entry) || nests.has(h.entry) || idle.has(h.entry);
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of all) {
      if (e.spec.nests && !nests.has(e) && e.held.some(reached)) {
        nests.add(e);
        grew = true;
      }
    }
  }
  const readAgain = async (group: Entry[]) => {
    for (const e of group) {
      e.drops++;
      // A look that joins a flight begun before the drop waits for the press's read after it (AFK-13204).
      if (e.flight) e.flightWhy = "dropped";
    }
    await Promise.all(
      group.map(async (e) => {
        // A flight begun before the drop reads what it read then: read once more after it.
        while (e.drops !== e.readDrops) await start(e, false);
      }),
    );
  };
  await readAgain(tagged);
  let left = [...nests];
  while (left.length) {
    const ready = left.filter((e) => !e.held.some((h: Held) => h.entry !== e && left.includes(h.entry)));
    // Readings never hold one another round, but should they, the rest are read at once.
    const wave = ready.length ? ready : left;
    await readAgain(wave);
    left = left.filter((e) => !wave.includes(e));
  }
}
