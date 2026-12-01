/**
 * What a check run said it ran (AFK-11880): the line any product's check may
 * print before it runs anything, `[afk] selected: N of M test files` where
 * it ran only the N its change reaches, or `[afk] whole: M test files, ‹why›`
 * where it ran them all, the counts written with thousands commas or none.
 * `selected` is null for the whole line; `of` is M either way.
 */
export interface CheckSelection {
  selected: number | null;
  of: number;
}

const COUNT = "(\\d{1,3}(?:,\\d{3})+|\\d+)";
const LINE = new RegExp(`\\[afk\\] (?:selected: ${COUNT} of ${COUNT}|whole: ${COUNT}) test files?\\b`);

const count = (s: string) => Number(s.replaceAll(",", ""));

/** The path a whole line names, `[afk] whole: M test files, since ‹path› …` (AFK-11886), or null. */
const SINCE = /\[afk\] whole: [\d,]+ test files?, since (\S+)/;

/** The path the first whole line in a run's output names, or null where it names none. */
export function wholeSince(output: string | null | undefined): string | null {
  return SINCE.exec(output ?? "")?.[1] ?? null;
}

/** The first selection line in a run's output, or null where it printed none. */
export function selectionOf(output: string | null | undefined): CheckSelection | null {
  const m = output ? LINE.exec(output) : null;
  if (!m) return null;
  return m[3] !== undefined ? { selected: null, of: count(m[3]) } : { selected: count(m[1]), of: count(m[2]) };
}
