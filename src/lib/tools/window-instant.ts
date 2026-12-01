/**
 * How the history-by-date tools (list_todos, doc_history, read_spend,
 * list_explorations, AFK-10471, and read_readings, AFK-10536) read a
 * window's ISO date or time: one reading for all five, whatever zone the server runs in, so their windows
 * name the same stretch of time.
 */

/** The rule as each of those tools' descriptions says it. */
export const WINDOW_TIME = "a bare date is 00:00 UTC, and a time with no zone is UTC";

/**
 * An ISO date or time as an instant: a bare date is 00:00 UTC that day,
 * and a time with no zone is read as UTC too, whatever the server's own.
 */
export function windowInstant(value: string, name: string): number {
  const bare = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const at = /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(bare ? `${value}T00:00:00Z` : zoned ? value : `${value}Z`) : NaN;
  if (!Number.isFinite(at)) throw new Error(`${name} must be an ISO date or time, such as 2026-11-18 or 2026-11-18T09:30:00Z, not "${value}"`);
  return at;
}

/** The same instant as the ISO stamp, in UTC, that the store compares. */
export function windowIso(value: string, name: string): string {
  return new Date(windowInstant(value, name)).toISOString();
}
