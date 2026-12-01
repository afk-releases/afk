import type { Landing } from "./domain/chrome-status";
import { startsIn } from "./landing-words";

/** How near its turn a waiting landing is tried early (AFK-5118): one whose start is about this far off. */
export const NEAR_TURN_MS = 60 * 60 * 1000;
/** How many waiting landings are tried early where the repo has no median run to estimate starts from. */
export const NEAR_TURN_UNTIMED = 4;

/**
 * Which of a repo's queued landings are near enough their turn to be tried
 * early (AFK-5118), from its queue in order (`repoQueue`): those whose start,
 * estimated as a card's is (`startsIn`), is within `NEAR_TURN_MS`, or the
 * first `NEAR_TURN_UNTIMED` queued where the repo has no median run yet. A
 * re-ask after a conflict keeps its place, so a landing far from its turn
 * gains nothing by hearing early but another wake for each move of main; it
 * hears at its turn, or once it comes near.
 */
export function nearTurn(queue: readonly Pick<Landing, "id" | "state" | "startedAt">[], medianRun: number | null, now = Date.now()): Set<string> {
  const running = queue.filter((l) => l.state === "running");
  const oldest = running.map((l) => (l.startedAt ? Date.parse(l.startedAt) : now)).sort((a, b) => a - b)[0];
  const runningFor = oldest === undefined ? null : now - oldest;
  const queued = queue.filter((l) => l.state === "queued");
  if (medianRun === null) return new Set(queued.slice(0, NEAR_TURN_UNTIMED).map((l) => l.id));
  return new Set(queued.filter((_, i) => (startsIn({ runningFor, queuedAhead: i, medianRun }) ?? 0) <= NEAR_TURN_MS).map((l) => l.id));
}
