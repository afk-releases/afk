/**
 * What V8's collections took inside a stall (AFK-6912). A `held="none"`
 * stall is a route, a callback no clock times, GC, or a starved machine, and
 * nothing in the stall line told a collection from code: the hub's leader
 * held its thread 2 to 3 s dozens of times an hour on 13 Nov 2026 while its
 * heap climbed towards a gigabyte, and nobody could say which.
 *
 * So this keeps V8's `gc` performance entries for the last two minutes, and
 * `gcAcross` reads the time collections took inside a window, by kind. Node
 * hands a `gc` entry over by a native immediate and then a JS
 * `setImmediate` after the collection ends, so an entry for a collection
 * inside a hold is there only once the loop has turned after it: the stall
 * log reads a hold's at the next window's read, never in the one that found
 * it.
 */
import { constants, performance, PerformanceObserver, type PerformanceEntry } from "node:perf_hooks";

/** How long entries are kept: longer than any hold the stall log reads. */
export const KEEP_MS = 120_000;

/** One collection, on `Date.now()`'s clock. */
export interface Collection {
  kind: string;
  from: number;
  ms: number;
}

/** The time collections took inside a window, in all and by kind. */
export interface GcTime {
  ms: number;
  byKind: Record<string, number>;
}

const KINDS: Record<number, string> = {
  [constants.NODE_PERFORMANCE_GC_MAJOR]: "major",
  [constants.NODE_PERFORMANCE_GC_MINOR]: "minor",
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: "incremental",
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: "weakcb",
};

/**
 * A `gc` entry as a collection on the wall clock. `performance.timeOrigin`
 * drifts from `Date.now()` by a millisecond or so over a process's life, so
 * the offset is read as the entry is taken, within a moment of it.
 */
export function collectionOf(e: PerformanceEntry, timeOrigin = Date.now() - performance.now()): Collection {
  const kind = (e as PerformanceEntry & { detail?: { kind?: number } }).detail?.kind;
  return { kind: (kind !== undefined && KINDS[kind]) || "other", from: timeOrigin + e.startTime, ms: e.duration };
}

/** The part of each collection that falls inside `[from, to]`, summed by kind. */
export function gcWithin(collections: readonly Collection[], from: number, to: number): GcTime {
  const byKind: Record<string, number> = {};
  let ms = 0;
  for (const c of collections) {
    const inside = Math.min(to, c.from + c.ms) - Math.max(from, c.from);
    if (inside <= 0) continue;
    byKind[c.kind] = (byKind[c.kind] ?? 0) + inside;
    ms += inside;
  }
  return { ms, byKind };
}

/** How a stall line writes it: `gc=412ms(major 380, minor 32)`, kinds by time. */
export function gcWords(t: GcTime): string {
  const kinds = Object.entries(t.byKind)
    .sort((a, b) => b[1] - a[1])
    .map(([k, ms]) => `${k} ${Math.round(ms)}`);
  return `gc=${Math.round(t.ms)}ms${kinds.length ? `(${kinds.join(", ")})` : ""}`;
}

interface Watch {
  observer: PerformanceObserver;
  kept: Collection[];
}

const g = globalThis as unknown as { __afkGcWatch?: Watch };

/** Takes in what the observer hands over, and forgets from the front what ended `KEEP_MS` before `now`: entries arrive in order. */
function take(w: Watch, entries: readonly PerformanceEntry[], now: number): void {
  for (const e of entries) w.kept.push(collectionOf(e));
  const cut = now - KEEP_MS;
  let old = 0;
  while (old < w.kept.length && w.kept[old].from + w.kept[old].ms < cut) old++;
  if (old > 0) w.kept.splice(0, old);
}

/** Starts keeping collections, once per process however often it is called. */
export function startGcWatch(): void {
  if (g.__afkGcWatch) return;
  const w: Watch = {
    kept: [],
    // Forgets as it takes, so a server that never stalls keeps two minutes too.
    observer: new PerformanceObserver((list) => take(w, list.getEntries(), Date.now())),
  };
  w.observer.observe({ entryTypes: ["gc"] });
  g.__afkGcWatch = w;
}

/**
 * The collections inside `[from, to]` (`Date.now()`'s clock), taking first
 * what the observer holds but hasn't handed over, and forgetting what is
 * older than `KEEP_MS`. Null where the watch never started.
 */
export function gcAcross(from: number, to: number, now = Date.now()): GcTime | null {
  const w = g.__afkGcWatch;
  if (!w) return null;
  take(w, w.observer.takeRecords(), now);
  return gcWithin(w.kept, from, to);
}

/**
 * The collections that reach into `[from, to]`, as `gcAcross` takes them
 * (AFK-9105): for a reading that takes their overlap out of spans of its own
 * (`thread-share.ts`). Empty where the watch never started.
 */
export function collectionsAcross(from: number, to: number, now = Date.now()): Collection[] {
  const w = g.__afkGcWatch;
  if (!w) return [];
  take(w, w.observer.takeRecords(), now);
  return w.kept.filter((c) => c.from < to && c.from + c.ms > from);
}

/** How many collections are kept: for tests. */
export function keptCount(): number {
  return g.__afkGcWatch?.kept.length ?? 0;
}

/** Stops keeping them: for tests. */
export function stopGcWatch(): void {
  g.__afkGcWatch?.observer.disconnect();
  delete g.__afkGcWatch;
}
