import { constants, PerformanceObserver } from "node:perf_hooks";
import { getHeapSpaceStatistics, type HeapSpaceInfo } from "node:v8";

/**
 * What this server's heap holds and can't give back (AFK-13490): its old
 * generation as a mark-compact leaves it, every heap space but the young
 * generation's, at its lowest over the last {@link LOW_MS}. The working set,
 * and V8's `heapUsed` between collections, count garbage not yet collected
 * and a new space that refills towards its size (128 MiB on a pinned copy of
 * afk, 9 Dec 2026), so they rise for an hour or two after a start with
 * nothing kept: on that copy a forced full collection took RSS from 836 to
 * 432 MiB. A heap that keeps more, as the read memo did (AFK-12742), raises
 * this.
 *
 * Read at the gc observer's callback, which runs a moment after the
 * collection: new space has refilled a little by then, and the old
 * generation not at all, bar what a scavenge promotes in between. One
 * collection's figure moves with what the sessions of the moment hold (221
 * to 268 MiB within ten minutes on a copy of this change), so the lowest in
 * the window is kept, which a heap that keeps more raises all the same.
 */

/** How long a reading counts towards a figure's low (`server-readings.ts` writes it each minute). */
export const LOW_MS = 10 * 60_000;

/** A reading, and when it was taken. */
export interface Kept {
  at: number;
  bytes: number;
}

/**
 * `bytes` at `at` into `kept`, dropping what is older than `windowMs`; the
 * reading just kept always stays, so a figure still reads where nothing new
 * comes for a while ({@link lowestReading}). Exported for
 * `server-readings.ts`, which keeps `external` and native memory the same
 * way.
 */
export function keepReading(kept: Kept[], at: number, bytes: number, windowMs: number = LOW_MS): void {
  kept.push({ at, bytes });
  while (kept[0].at <= at - windowMs) kept.shift();
}

/** The lowest of `kept` within `windowMs` of `now`, or its newest where none is; null where it is empty. */
export function lowestReading(kept: Kept[], now: number, windowMs: number = LOW_MS): number | null {
  const recent = kept.filter((k) => k.at > now - windowMs);
  if (recent.length === 0) return kept.at(-1)?.bytes ?? null;
  return Math.min(...recent.map((k) => k.bytes));
}

/** The young generation's spaces, which refill between collections. */
const YOUNG = new Set(["new_space", "new_large_object_space"]);

/** The heap spaces' used bytes, less the young generation's. Pure, for the suite. */
export function oldGenerationBytes(spaces: Pick<HeapSpaceInfo, "space_name" | "space_used_size">[]): number {
  return spaces.reduce((n, s) => (YOUNG.has(s.space_name) ? n : n + s.space_used_size), 0);
}

const g = globalThis as unknown as { __afkLiveHeap?: { kept: Kept[]; observer: PerformanceObserver | null } };
const state = () => (g.__afkLiveHeap ??= { kept: [], observer: null });

/** A gc entry, kept where it is a mark-compact. Exported for the suite. */
export function noteGc(
  entry: { detail?: unknown },
  spaces: () => Pick<HeapSpaceInfo, "space_name" | "space_used_size">[] = getHeapSpaceStatistics,
  at: number = Date.now(),
): void {
  const kind = (entry.detail as { kind?: number } | null | undefined)?.kind;
  if (kind !== constants.NODE_PERFORMANCE_GC_MAJOR) return;
  keepReading(state().kept, at, oldGenerationBytes(spaces()));
}

/** The old generation's lowest after a mark-compact over the last {@link LOW_MS}, in bytes; null before the first. */
export function liveHeapBytes(now: number = Date.now()): number | null {
  return lowestReading(state().kept, now);
}

/** Observes this process's collections, once per process (`server-readings.ts`). */
export function observeLiveHeap(): void {
  const s = state();
  if (s.observer) return;
  s.observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) noteGc(entry as { detail?: unknown });
  });
  s.observer.observe({ entryTypes: ["gc"] });
}

/** Forgets what was kept, for the suite. */
export function resetLiveHeap(): void {
  const s = state();
  s.observer?.disconnect();
  g.__afkLiveHeap = { kept: [], observer: null };
}
