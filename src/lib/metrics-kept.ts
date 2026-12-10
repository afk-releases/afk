import { AsyncLocalStorage } from "node:async_hooks";
import { addDays, dayStart } from "./board-calendar";
import type { MetricsScreenDeps } from "./metrics-screen-types";
import { outsideRequest } from "./request-note";
import type { Store } from "./store";
import type { DoEnd, DoEvent, DoEventType } from "./store/measures";
import { countClocked, inCountedCall } from "./store/connection";
import { outsideReads } from "./store/reads";
import { CUT_KEYS, type SpendQuery } from "./store/spend";
import type { SpendCut, SpendRollup } from "./domain/spend";
import type { MetricsReading, MetricsUnread } from "./domain/chrome-status";
import { log } from "./log";

/**
 * Metrics' finished weeks, kept (AFK-1989). The screen's read works six
 * weeks of figures out of a dozen range reads of the store, each over all
 * six. On the real board that was 216 to 371 statements and a median of
 * about 6 s a visit (22 to 24 Oct 2026).
 *
 * **Rows are kept, never figures.** Each range read is split at `split`,
 * today's midnight (AFK-8511): the part before it is read once and kept, and
 * only the part from it, today, is read on each visit. The same code then works the
 * figures out of the merged rows, so a figure that runs across weeks (a
 * change's rounds since its last pass, a wait over a Monday, a Do's last
 * end) reads exactly as a fresh read works it out. Scope is cut in code, so
 * one keep serves All, every client and every product, as Overview's minute
 * does (AFK-979). A past week's view is all finished, so it is all kept.
 *
 * **Behind the visit, never in front of it.** A kept part stands an hour.
 * Past that it is still served, and read again behind the visit that found
 * it old; only the first visit to need it waits. A finished week can still
 * change, a little: a todo reopened, a Do revived after its last end, spend
 * placed late. Those show within the hour. Releases' `keep` answers nothing
 * on a first look and nudges every tab once a read lands, and Overview's
 * minute keeps one value, so neither fits.
 *
 * **Session events a day to a part.** The Do ends and events are the slow
 * reads: each `status` row sits on a heap page of its own among the sdk
 * rows, so the week of 19 Oct 2026 read 24,025 pages. The replica keeps
 * them cached for its readers (about 2.3 s), but the primary serves old
 * days to nothing but Metrics, from a disk capped at 500 reads a second, so
 * a week to a statement passed the 30 s statement timeout at boot
 * (AFK-8041). So each finished day is kept under one key Overview's minute
 * shares (`keptWeekly`), standing a day, and read a statement each, one
 * after another (`byParts`): the week's busiest day was 6,405 pages, 12.8 s
 * at the cap. The running week's finished days are kept too, and today's
 * finished hours, so a look reads only the hour it is in, the newest pages,
 * which the board's own writes keep in its shared buffers: by Thursday 19
 * Nov the running week read live was about 29,000 pages (AFK-8511). A day's
 * turn then reads one new day, and so does a Monday's.
 *
 * **A look waits a bounded time.** A look waits on a part nobody holds yet
 * for `METRICS_COLD_WAIT_MS` at most (`withinLookWait`), then `kept` throws
 * `StillReading` and the route answers in words; the read runs on behind it
 * (rule 2.33). The fill (`metrics-fill.ts`) reads every scope behind each
 * start and each day's turn, so a person's look seldom meets one. A part
 * whose read failed, with nothing good kept, throws `PartUnread`, naming
 * when it may be read again, and the route answers that in words too
 * (AFK-8041).
 *
 * **A count tells the clock's parts apart.** Inside a suite's count every
 * part is read afresh, so how many statements a look makes moves as an hour
 * or a day turns. Each part the clock cuts tells the count so
 * (`countClocked`), and a budget compares what is left (AFK-9248).
 *
 * Module state, on `globalThis` as the read memo's is: a run can't
 * hot-reload it, so a change here wants a restart.
 */

/** How long a kept part stands before a visit reads it again behind itself. */
export const METRICS_KEEP_MS = 60 * 60 * 1000;
/** How long a failed read stands before a visit starts it again (rule 2.14). */
export const KEEP_FAILED_MS = 60 * 1000;
/**
 * How long a finished day of Do ends or events stands, for every caller,
 * since `kept` reads a shared part again behind whichever caller finds it
 * past its own stand: a day, as Overview's minute keeps its weeks, since
 * each re-read is a cold read of session events (AFK-3862).
 */
export const WEEKS_KEEP_MS = 24 * 60 * 60 * 1000;
/** How long a look waits on a part nobody holds yet before it answers that the weeks are still being read (rule 2.33). */
export const METRICS_COLD_WAIT_MS = 3_000;
/**
 * The parts kept at once, past which the least recently used goes. A fill
 * of 13 scopes left 80 with the session events a week to a part (AFK-3862,
 * 16 Nov 2026); a day to a part, the ends and each event type keep one a
 * day back to the oldest Do a look reads, about 8 names over 60 to 90 days
 * (AFK-8511). The rest is room for the weeks a person steps back to.
 */
const MAX_ENTRIES = 2_000;

interface Entry {
  value: unknown;
  has: boolean;
  /** When the kept value was read. */
  at: number;
  flight: Promise<unknown> | null;
  /** The last read's failure, cleared once a read answers. */
  failure: { error: unknown; at: number } | null;
}

const g = globalThis as unknown as {
  __afkMetricsKeptV2?: Map<string, Entry>;
  __afkMetricsKeptBehind?: Promise<unknown>;
  __afkMetricsLookWait?: AsyncLocalStorage<{ until: number }>;
  __afkMetricsMerged?: Map<string, unknown>;
  __afkMetricsItems?: Map<string, { value: unknown; at: number }>;
};
const entries = () => (g.__afkMetricsKeptV2 ??= new Map());
const lookWait = (g.__afkMetricsLookWait ??= new AsyncLocalStorage<{ until: number }>());

/** What a look throws once it has waited its bound on a part still being read: the route answers it in words. */
export class StillReading extends Error {
  readonly stillReading = true;
  constructor() {
    super("Metrics' finished weeks are still being read");
  }
}

/** Whether `e` is `StillReading`, from this module's copy or another bundle's. */
export const isStillReading = (e: unknown): e is StillReading =>
  typeof e === "object" && e !== null && (e as { stillReading?: unknown }).stillReading === true;

/**
 * What `kept` throws for a part whose read failed while nothing good is kept
 * (AFK-8041): the failure, as `cause`, and when a look may start the read
 * again, `KEEP_FAILED_MS` after it failed.
 */
export class PartUnread extends Error {
  readonly partUnread = true;
  constructor(
    readonly key: string,
    readonly cause: unknown,
    /** When a look starts the read again, as epoch ms. */
    readonly retryAt: number,
  ) {
    super(`Metrics couldn't read ${key}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/** Whether `e` is `PartUnread`, from this module's copy or another bundle's. */
export const isPartUnread = (e: unknown): e is PartUnread =>
  typeof e === "object" && e !== null && (e as { partUnread?: unknown }).partUnread === true;

/**
 * A person's look at Metrics, as `/api/metrics` answers it: `read`'s answer
 * where every part it needs comes within `ms`; `{ reading: true }` where one
 * is still being read past that (rule 2.33); and `{ unread: true, retryAt }`
 * where one failed to read and nothing good is kept, so the page says so in
 * its own words, never a 500, and asks again at `retryAt`, when its look
 * starts the read again (AFK-8041). Anything else still throws.
 */
export async function metricsLook<T>(ms: number, read: () => Promise<T>): Promise<T | MetricsReading | MetricsUnread> {
  try {
    return await withinLookWait(ms, read);
  } catch (e) {
    if (isStillReading(e)) return { reading: true };
    if (isPartUnread(e)) return { unread: true, retryAt: new Date(e.retryAt).toISOString() };
    throw e;
  }
}

/** Run a look: every part it waits on that nobody holds yet, it waits on until `ms` from now at most, together. */
export function withinLookWait<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return lookWait.run({ until: Date.now() + ms }, fn);
}

/** `p`, or `StillReading` once the look's bound has passed; `p` itself where no look bounds the wait. */
async function bounded<T>(p: Promise<T>): Promise<T> {
  const look = lookWait.getStore();
  if (!look) return await p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StillReading()), Math.max(0, look.until - Date.now()));
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Re-reads behind a visit, one at a time: a visit after a day away finds
 * every kept part of Overview's minute past its stand at once, and four cold
 * reads together held the pool the visit's own reads wait for (AFK-5423).
 */
function oneBehind<T>(read: () => Promise<T>): Promise<T> {
  const p = (g.__afkMetricsKeptBehind ?? Promise.resolve()).then(read, read);
  g.__afkMetricsKeptBehind = p.catch(() => undefined);
  return p;
}

/** How many parts are kept with a good value: the fill reads whether a failed try kept any new (AFK-8041). */
export function keptParts(): number {
  let n = 0;
  for (const e of entries().values()) if (e.has) n++;
  return n;
}

/** Forget every kept part: for tests. */
export function forgetMetricsKept(): void {
  entries().clear();
  g.__afkMetricsMerged?.clear();
  g.__afkMetricsItems?.clear();
  g.__afkMetricsKeptBehind = undefined;
}

/** The items kept at once by `keptByItem`, past which the least recently read go: a few weeks of done todos. */
const MAX_ITEMS = 5_000;

/**
 * Each of `keys`' values, kept one by one (AFK-8511): a key kept less than
 * `standMs` answers from the keep, and the rest are read together in one
 * call of `read`, in front of the look, since they are the few a look meets
 * for the first time, such as the todos closed since the last look. A key
 * names everything that moves its value, so a todo's names its close.
 */
export async function keptByItem<T>(name: string, keys: readonly string[], read: (missing: string[]) => Promise<Map<string, T>>, now = Date.now(), standMs = METRICS_KEEP_MS): Promise<Map<string, T>> {
  // A suite counting statements measures the read, never the keep.
  if (inCountedCall()) return await read([...keys]);
  const m = (g.__afkMetricsItems ??= new Map());
  const k = (key: string) => `${name} ${key}`;
  const missing = keys.filter((key) => {
    const e = m.get(k(key));
    return !e || now - e.at >= standMs;
  });
  if (missing.length) {
    const got = await read(missing);
    for (const key of missing) if (got.has(key)) m.set(k(key), { value: got.get(key), at: now });
  }
  const out = new Map<string, T>();
  for (const key of keys) {
    const e = m.get(k(key));
    if (!e) continue;
    m.delete(k(key));
    m.set(k(key), e);
    out.set(key, e.value as T);
  }
  while (m.size > MAX_ITEMS) m.delete(m.keys().next().value!);
  return out;
}

/**
 * The part `key` names: kept, read again behind the visit once `standMs`
 * old, waited on only where there is none. A failed read starts again at
 * most once a minute, and the last good part answers for at most as long
 * again as its stand, then lets the failure through (rule 2.14).
 */
export async function kept<T>(key: string, read: () => Promise<T>, now = Date.now(), standMs = METRICS_KEEP_MS): Promise<T> {
  // A suite counting statements measures the read, never the keep.
  if (inCountedCall()) return await read();
  const m = entries();
  let e = m.get(key);
  if (!e) {
    e = { value: undefined, has: false, at: 0, flight: null, failure: null };
    if (m.size >= MAX_ENTRIES) m.delete(m.keys().next().value!);
  } else m.delete(key);
  m.set(key, e);
  const entry = e;
  const refresh = () =>
    (entry.flight ??= outsideRequest(() =>
      outsideReads(() =>
        (entry.has ? oneBehind(read) : read())
          .then(
            (value) => {
              Object.assign(entry, { value, has: true, at: Date.now(), failure: null });
              return value;
            },
            (error: unknown) => {
              entry.failure = { error, at: Date.now() };
              // Every failed read is logged, naming its part, whoever waits on it (rule 2.14).
              log.error("metrics-kept", `Metrics couldn't read ${key}${entry.has ? " again" : ""}`, error);
              throw error;
            },
          )
          .finally(() => {
            entry.flight = null;
          }),
      ),
    ));
  const failedLately = entry.failure !== null && now - entry.failure.at < KEEP_FAILED_MS;
  if ((!entry.has || now - entry.at >= standMs) && !entry.flight && !failedLately) {
    // Logged in `refresh`; a re-read behind a good part has nobody waiting on it.
    if (entry.has) refresh().catch(() => undefined);
    else refresh();
  }
  // A good part answers past its stand while nothing failed, and up to twice its stand while its re-reads fail.
  if (entry.has && (entry.failure === null || now - entry.at < 2 * standMs)) return entry.value as T;
  const unread = () => new PartUnread(key, entry.failure!.error, entry.failure!.at + KEEP_FAILED_MS);
  if (entry.flight) {
    try {
      return (await bounded(entry.flight)) as T;
    } catch (e) {
      throw isStillReading(e) || !entry.failure ? e : unread();
    }
  }
  throw unread();
}

/** `kept` and `live` together, each row of `live` taking the place of a kept one with its key. */
function merge<T>(kept: T[], live: T[], key?: (row: T) => string): T[] {
  if (!key) return [...kept, ...live];
  const fresh = new Set(live.map(key));
  return [...kept.filter((r) => !fresh.has(key(r))), ...live];
}

/**
 * Two rollups of one cut over adjoining ranges, as one over both: their
 * sums added, bucket by bucket. A distinct count adds too, which is what
 * nothing on Metrics reads.
 */
function sumRollups(a: SpendRollup[], b: SpendRollup[], by: readonly SpendCut[]): SpendRollup[] {
  const keyOf = (r: SpendRollup) => JSON.stringify(by.map((cut) => r[CUT_KEYS[cut]] ?? null));
  const out = new Map<string, SpendRollup>();
  for (const r of [...a, ...b]) {
    const k = keyOf(r);
    const had = out.get(k);
    if (!had) out.set(k, { ...r });
    else {
      had.costUsd += r.costUsd;
      had.guessedUsd += r.guessedUsd;
      had.rows += r.rows;
      had.sessions += r.sessions;
      had.inputTokens += r.inputTokens;
      had.outputTokens += r.outputTokens;
      had.cacheReadTokens += r.cacheReadTokens;
      had.cacheCreationTokens += r.cacheCreationTokens;
    }
  }
  return [...out.values()].sort((x, y) => y.costUsd - x.costUsd);
}

/**
 * The reads `keptWeekly` splits a day at a time, and the Do sessions live
 * now, whose kept ends it drops; and, where given, the store's finished days
 * (`doEndsOfDay`, `doEventsOfDay`), which a finished day is read from in
 * place of the event log (AFK-8736).
 */
export type WeeklyReads = Pick<Store, "doEndsSince" | "doEndsBetween" | "doEventsBetween" | "liveDoSessionIds"> &
  Partial<Pick<Store, "doEndsOfDay" | "doEventsOfDay">>;

const HOUR_MS = 60 * 60 * 1000;
/** How long an hour stays live once it ends, so a write stamped just before the hour that commits just after it is still read live. */
export const HOUR_GRACE_MS = 60 * 1000;

/** The start of the hour `now` is in, counted in whole hours from `split`, and never before it; for `HOUR_GRACE_MS` after an hour ends, the start of the hour before. */
export function hourAfter(split: string, now: number): string {
  const t = Date.parse(split);
  return new Date(t + Math.max(0, Math.floor((now - HOUR_GRACE_MS - t) / HOUR_MS)) * HOUR_MS).toISOString();
}

/**
 * The parts of `[from, cut)`: a day each before `split`, from `from`'s
 * midnight and then midnight to midnight, and an hour each from `split` to
 * `cut`, so a part's key never moves with `from`, `split` or `cut`. Each is
 * kept for `WEEKS_KEEP_MS` by its bounds, and they are read one after
 * another, a statement each, never at once: parts read together share the
 * disk (AFK-5423, AFK-8041). The chain runs outside any look's bound, so a
 * look that stops waiting leaves it reading on, and the look waits on the
 * whole chain within its bound. A finished day is read by `day`, which
 * `keptWeekly` points at the store's kept days (AFK-8736).
 */
async function byParts<T>(
  name: string,
  from: string,
  split: string,
  cut: string,
  read: (from: string, to: string) => Promise<T[]>,
  day: (from: string, to: string) => Promise<T[]> = read,
): Promise<T[][]> {
  const bounds: string[] = [];
  if (from < split) for (let d = dayStart(new Date(from)).toISOString(); d < split; d = addDays(new Date(d), 1).toISOString()) bounds.push(d);
  // The bounds before this one start the finished days, which `day` reads.
  const days = bounds.length;
  for (let h = from < split ? split : hourAfter(split, Date.parse(from)); h < cut; h = new Date(Date.parse(h) + HOUR_MS).toISOString()) bounds.push(h);
  bounds.push(cut);
  const chain = lookWait.exit(async () => {
    const parts: T[][] = [];
    for (let i = 0; i + 1 < bounds.length; i++) {
      const [a, b] = [bounds[i], bounds[i + 1]];
      // How many parts there are is the clock's, each day's and hour's turn moving it, so each part's read tells the count so (AFK-9248).
      parts.push(await kept(`${name} ${a} ${b}`, () => clockedRead(true, () => (i < days ? day(a, b) : read(a, b))), Date.now(), WEEKS_KEEP_MS));
    }
    return parts;
  });
  chain.catch(() => undefined);
  return await bounded(chain);
}

/**
 * `read` over `[from, cut)` an hour to a part, each kept for `WEEKS_KEEP_MS`
 * by its bounds and read one after another (`byParts`), as `keptWeekly`
 * keeps today's finished hours: for rows that never change once their hour
 * has ended, such as a check run's judgement (AFK-12250). `from` is a
 * midnight and `cut` an hour after it (`hourAfter`).
 */
export async function keptHours<T>(name: string, from: string, cut: string, read: (from: string, to: string) => Promise<T[]>): Promise<T[]> {
  return (await byParts(name, from, from, cut, read)).flat();
}

const byTime = <T extends { at: string }>(a: T, b: T) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);

/**
 * The merges kept at once, past which the least recently used goes
 * (AFK-13541). Each holds a rows array over every event its range reads, six
 * to eight weeks of Do events, and the parts it merged, so one kept past its
 * use holds the days it read even after `kept` reads them again. A merge is
 * wanted while its look is: one for Overview's minute (`HANDS_OFF_EVENTS`),
 * and one for each scope Metrics shows (`DO_EVENT_TYPES`), whose `since`
 * is its own (`metrics-screen.ts`), for the running week and each week a
 * person steps back to (rule 2.47). The hub shows 14 scopes (All, 4 clients
 * and 9 products on 9 Dec 2026), so 64 holds each of them at the running
 * week and three weeks back; a merge beyond that is worked out again.
 */
const MAX_MERGED = 64;

/**
 * How long a merge stands unused before it goes, whatever the count
 * (AFK-13541): its rows hold the events of the day parts it merged, so one
 * kept past `WEEKS_KEEP_MS`, when `kept` reads those parts afresh, holds a
 * day's copy of them that nothing else does.
 */
export const MERGED_UNUSED_MS = WEEKS_KEEP_MS;

/**
 * The kept days' events of each type, cut to the range asked and in time
 * order, as the store sorts them: worked out again only once a part is read
 * afresh, since a look at All merges tens of thousands of rows (AFK-3862).
 * `key` names the range without the hour it runs to while that hour is the
 * one now (AFK-13541), so a merge up to now takes its last hour's place
 * rather than sitting beside it.
 */
function merged<T extends { at: string }>(key: string, parts: T[][], keep: (row: T) => boolean, now = Date.now()): T[] {
  const m = (g.__afkMetricsMerged ??= new Map());
  const had = m.get(key) as { parts: T[][]; rows: T[]; at: number } | undefined;
  m.delete(key);
  // Least recently used first, so the unused stop at the first one used within its stand.
  for (const [k, e] of m as Map<string, { at: number }>) {
    if (now - e.at < MERGED_UNUSED_MS) break;
    m.delete(k);
  }
  if (had && had.parts.length === parts.length && had.parts.every((p, i) => p === parts[i])) {
    m.set(key, { ...had, at: now });
    return had.rows;
  }
  const rows = parts.flat().filter(keep).sort(byTime);
  while (m.size >= MAX_MERGED) m.delete(m.keys().next().value!);
  m.set(key, { parts, rows, at: now });
  return rows;
}

/**
 * `deps`' Do ends and Do events with their finished days, those before
 * `split`, read and kept a day at a time, today's finished hours an hour at
 * a time (`byParts`), and the hour `now` is in read afresh, for Metrics and
 * Overview's minute alike (AFK-3862, AFK-8511). A day's pages are about
 * 9,000 by evening, 18 s cold at the primary's 2 ms a page, and an hour's
 * a few hundred, the newest, which the board's own writes keep in its
 * shared buffers. A part
 * starts at a midnight, so a `from` inside a day is read from its midnight
 * and cut to `from` here. A session's ends merge by session, a later day's
 * taking the place of an earlier one's, so a Do revived and ended again
 * counts once, at its later end, as an unsplit read counts it; a Do revived
 * and live now counts no end at all, as the store leaves it out of an
 * unsplit read, so its kept ends are dropped. The events are kept a type to
 * a part, as the store reads them a type to a statement, so the minute's
 * types are read once for both, and come back in time order, as the store
 * sorts them.
 */
export function keptWeekly(deps: WeeklyReads, split: string, now = Date.now()): Pick<WeeklyReads, "doEndsSince" | "doEventsBetween"> {
  const hour = hourAfter(split, now);
  return {
    doEndsSince: async (from) => {
      if (from >= hour) return await deps.doEndsSince(from);
      const past = (await byParts("ends", from, split, hour, deps.doEndsBetween, deps.doEndsOfDay)).flat();
      // Read only once an end has fallen into a finished part, which an hour's turn can do, so the clock sets it too (AFK-9248).
      if (past.length) countClocked();
      const live = new Set(past.length ? await deps.liveDoSessionIds() : []);
      const last = new Map<string, DoEnd>();
      for (const e of past) if (!live.has(e.sessionId)) last.set(e.sessionId, e);
      for (const e of await deps.doEndsSince(hour)) last.set(e.sessionId, e);
      // The store's times and `from` are both ISO strings in UTC, so they compare as text.
      return [...last.values()].filter((e) => e.endedAt >= from);
    },
    doEventsBetween: async (types, from, to) => {
      const end = to < hour ? to : hour;
      // Every type's parts in one chain, so they too are read one at a time.
      const chain = lookWait.exit(async () => {
        const parts: DoEvent[][] = [];
        if (from < end) {
          for (const type of types) {
            const events = (a: string, b: string) => deps.doEventsBetween([type] as DoEventType[], a, b);
            const day = deps.doEventsOfDay;
            parts.push(...(await byParts(`events ${type}`, from, end < split ? end : split, end, events, day ? (a, b) => day(type, a, b) : events)));
          }
        }
        return parts;
      });
      chain.catch(() => undefined);
      const past = merged(`${types.join(",")} ${from} ${to < hour ? to : "now"}`, await bounded(chain), (e) => e.at >= from && e.at < to);
      const live = to > hour ? await deps.doEventsBetween(types, from > hour ? from : hour, to) : [];
      return [...past, ...live];
    },
  };
}

/**
 * Where a process's finished days of session events came from so far
 * (AFK-8736), as the store counts them (`keptDayReads`): its kept days, or
 * the event log, which a day is read from once, to keep it. The boot's log
 * lines say it, so an install whose boot read none from the event log can
 * be told from one that read them.
 */
export function daysReadLine({ store, events }: { store: number; events: number }): string {
  return `finished days of session events: ${store} from the store, ${events} from session_events`;
}

/** The range reads Overview's minute makes as Metrics does, which `keptRangesBefore` splits for both. */
export type KeptRanges = Pick<MetricsScreenDeps, "doEndsSince" | "doEndsBetween" | "doEventsBetween" | "liveDoSessionIds" | "doneTodosBetween" | "rollupSpend" | "doEndsOfDay" | "doEventsOfDay">;

/** `read`, telling the count it is there because of the clock where `clocked` says so (`countClocked`, AFK-9248). */
function clockedRead<T>(clocked: boolean, read: () => Promise<T>): Promise<T> {
  if (clocked) countClocked();
  return read();
}

/** One visit's split: its live reads, each run once, and its range reads with the part before `split` kept for `standMs`. */
function splitAt(split: string, standMs: number, now: number) {
  const once = new Map<string, Promise<unknown>>();
  const live = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    let p = once.get(key) as Promise<T> | undefined;
    if (!p) once.set(key, (p = read()));
    return p;
  };
  /** A read over `[from, to)`, the part before `split` kept. */
  const range = <T>(
    name: string,
    from: string,
    to: string,
    read: (from: string, to: string) => Promise<T[]>,
    key?: (row: T) => string,
  ): Promise<T[]> => {
    const past = (a: string, b: string, clocked = false) => kept(`${name} ${a} ${b}`, () => clockedRead(clocked, () => read(a, b)), Date.now(), standMs);
    const now = (a: string, b: string) => live(`${name} ${a} ${b}`, () => read(a, b));
    if (to <= split) return past(from, to);
    if (from >= split) return now(from, to);
    // A range across today's midnight reads two parts, where the running week on a Monday reads one: the part before it is the clock's (AFK-9248).
    return Promise.all([past(from, split, true), now(split, to)]).then(([k, l]) => merge(k, l, key));
  };
  /** `deps`' range reads that Overview's minute shares with Metrics, split: the Do ends and events a day at a time. */
  const ranges = (deps: KeptRanges): KeptRanges => ({
    doEndsBetween: deps.doEndsBetween,
    liveDoSessionIds: deps.liveDoSessionIds,
    ...keptWeekly(deps, split, now),
    doneTodosBetween: (from, to) => range("done", from, to, deps.doneTodosBetween, (t) => t.id),
    // The ledger all time, or a week of it: summed across the split.
    rollupSpend: async (query: SpendQuery = {}) => {
      const from = query.from ?? "";
      const to = query.to ?? "infinity";
      const by = query.by ?? [];
      const name = `spend ${JSON.stringify({ ...query, from: undefined, to: undefined })}`;
      const read = (a: string, b: string) =>
        deps.rollupSpend({ ...query, ...(a ? { from: a } : {}), ...(b !== "infinity" ? { to: b } : {}) });
      const past = (a: string, b: string, clocked = false) => kept(`${name} ${a} ${b}`, () => clockedRead(clocked, () => read(a, b)), Date.now(), standMs);
      const now = (a: string, b: string) => live(`${name} ${a} ${b}`, () => read(a, b));
      if (to <= split) return past(from, to);
      if (from >= split) return now(from, to);
      // As `range`'s two parts, the one before `split` the clock's.
      const [k, l] = await Promise.all([past(from, split, true), now(split, to)]);
      return sumRollups(k, l, by);
    },
  });
  return { live, range, ranges };
}

/**
 * `deps` with the range reads Overview's minute makes split at `split`, as
 * `keptBefore` splits Metrics' (AFK-5423): the same keys, so a part either
 * read is kept for both. Wrap `deps` afresh for each computation.
 */
export function keptRangesBefore<D extends KeptRanges>(deps: D, split: string, standMs = METRICS_KEEP_MS, now = Date.now()): D {
  return { ...deps, ...splitAt(split, standMs, now).ranges(deps) };
}

/**
 * `deps` with every range read split at `split`: what falls before it kept,
 * what falls from it read on this visit. Each live read runs once a visit,
 * however many sections ask it, so wrap `deps` afresh for each.
 */
export function keptBefore(deps: MetricsScreenDeps, split: string, standMs = METRICS_KEEP_MS, now = Date.now()): MetricsScreenDeps {
  const { live, range, ranges } = splitAt(split, standMs, now);
  return {
    ...deps,
    ...ranges(deps),
    filedTodosBetween: (from, to) => range("filed", from, to, deps.filedTodosBetween),
    wontDoTodosBetween: (from, to) => range("wont do", from, to, deps.wontDoTodosBetween),
    asksBetween: (from, to) => range("asks", from, to, deps.asksBetween, (t) => t.id),
    handEventsBetween: (from, to) => range("hands", from, to, deps.handEventsBetween),
    // A change's rounds come with every round before its latest, so the two parts overlap: each round once, oldest first.
    verdictRoundsFor: async (from, to) => {
      const rows = await range("rounds", from, to, deps.verdictRoundsFor, (r) => `${r.todoId} ${r.repoName} ${r.endedAt} ${r.state}`);
      return [...rows].sort((a, b) => (a.endedAt < b.endedAt ? -1 : a.endedAt > b.endedAt ? 1 : 0));
    },
    firstDoAt: () => live("first do", deps.firstDoAt),
    // Code health's three records (AFK-11279), kept as the others are; when each began, and the policies, are read on each look.
    codeHealthLandedBetween: (from, to) => range("health landed", from, to, deps.codeHealthLandedBetween),
    verifyAsksBetween: (from, to) => range("health asks", from, to, deps.verifyAsksBetween),
    mainReadingsBetween: (from, to) => range("main readings", from, to, deps.mainReadingsBetween, (r) => r.id),
    // The readings standing at a Monday six weeks back are all before today, so kept whole (AFK-13691).
    mainReadingsStandingAt: (at) => kept(`main standing ${at}`, () => deps.mainReadingsStandingAt(at), Date.now(), standMs),
    codeHealthBegan: () => live("health began", deps.codeHealthBegan),
  };
}
