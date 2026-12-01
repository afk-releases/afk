/**
 * Which todo a commit landed (AFK-2220): the one its `Afk-Todo` trailer
 * names, which the lander writes on every commit it lands. Every reader of
 * the trailer asks git for it with this placeholder and reads its value with
 * `todoOfTrailer`, so they all agree on which todo a commit is.
 */

/** `git log`'s placeholder for the todos a commit's `Afk-Todo` trailer names, comma-separated. */
export const AFK_TODO_FORMAT = "%(trailers:key=Afk-Todo,valueonly,separator=%x2C)";

/** The todo the placeholder's value names: the first where it names several, trimmed; null where it names none. */
export function todoOfTrailer(value: string | undefined): string | null {
  return value?.split(",")[0]?.trim() || null;
}
