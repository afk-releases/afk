/**
 * The mark a person's tab sets on a fetch of an answer it already draws
 * (AFK-6307): a nudge's, a poll's or a kept answer's remount. Route timings
 * tally such a request apart (`isRefetch` in `route-timings.ts`), so Q1's
 * and Q2's speeds read the looks people wait on. Never on a view's first
 * look, with nothing drawn yet, nor on a fetch a press awaits.
 */
export const REFETCH_HEADER = "x-afk-refetch";

/** The headers a refetch carries beside any of its own. */
export function refetchHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return { ...headers, [REFETCH_HEADER]: "1" };
}

/**
 * The mark on a look's 409 whose answer a later ask made moot (AFK-11366):
 * a tried pace no viewer still wants. A tab draws it as still loading, never
 * as a failure, and asks again at its next poll while it still wants it.
 */
export const SUPERSEDED_HEADER = "x-afk-superseded";
