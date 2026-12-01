/**
 * How long the server's thread has been held, summed since the stall log
 * began measuring (AFK-7934): the lateness of every beat of the stall log's
 * own 20 ms meter (`stall-log.ts`), added up. Route timings read it at a
 * look's start and at its end, and the difference is how long the thread
 * was held while the look waited: by anything, the look's own synchronous
 * work included, so it overlaps every stage of the look's time. Holds under
 * the stall log's 500 ms are counted too, which no stall line shows.
 *
 * On `globalThis`, as the request note is (Verification standard 2.15):
 * the stall log runs in instrumentation's bundle, and route timings read it
 * from whichever bundle times the request.
 */

interface Held {
  /** The lateness of every beat so far, in ms. */
  sum: number;
  /** When the last beat ran. */
  last: number;
  /** How often the beat runs. */
  beatMs: number;
}

const g = globalThis as unknown as { __afkThreadHeldV1?: Held };

/** A beat of the stall log's meter at `now`: its lateness past `beatMs` is added to the sum. */
export function noteBeat(now: number, beatMs: number): void {
  const t = (g.__afkThreadHeldV1 ??= { sum: 0, last: now, beatMs });
  t.beatMs = beatMs;
  const late = now - t.last - beatMs;
  if (late > 0) t.sum += late;
  t.last = now;
}

/**
 * The thread held so far, in ms, as at `now`: the beats' sum, and the hold
 * still under way where the beat is late now. Null where nothing beats,
 * as in a process that never started the stall log.
 */
export function threadHeld(now = Date.now()): number | null {
  const t = g.__afkThreadHeldV1;
  if (!t) return null;
  return t.sum + Math.max(0, now - t.last - t.beatMs);
}

/** Forget the sum: for a test. */
export function forgetThreadHeld(): void {
  delete g.__afkThreadHeldV1;
}
