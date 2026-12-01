import type { ReplayStep } from "./domain/journeys";
import type { TimedStep } from "./journey-blob";

/**
 * A replayed journey's steps judged for speed (AFK-4637, T1b of AFK-4596's
 * plan): every step the journey's `waiting:` doesn't name is held to the
 * product's Q2 target, the cold first run as it ran, with no rerun. A step
 * over it fails `journeys-replayed` for that version, as `overTarget` in
 * `delivery/journeys-gates.ts` judges it.
 */

/** The run's timed steps, each marked where the journey's `waiting:` names it by title. */
export function markWaiting(timed: TimedStep[], waiting: readonly string[]): ReplayStep[] {
  const named = new Set(waiting);
  return timed.map((s) => ({ title: s.title, ms: s.ms, waiting: named.has(s.title) }));
}
