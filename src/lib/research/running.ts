/**
 * The local research turns running now, which the kill switch aborts
 * (AFK-1062). Apart from `research.ts`, which refuses a turn on the switch,
 * so the switch stops them without loading the research it refuses
 * (AFK-5214).
 */
export const runningResearch = new Set<AbortController>();

/** Abort every local research turn: the kill switch's stop, since a research runner is a session of no cell. */
export function stopLocalResearch(): number {
  const n = runningResearch.size;
  for (const a of runningResearch) a.abort();
  runningResearch.clear();
  return n;
}
