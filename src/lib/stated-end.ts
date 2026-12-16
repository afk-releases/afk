import type { RestVerdict } from "./domain/sessions";

/**
 * The end a `waiting` session named for its own wait (AFK-14267), which the
 * ceiling counts from where it is past the hour.
 *
 * A standing role has no `rest_until`, so its only wait on a clock is a
 * background task, and on 13 Dec the ops manager's wait for a maintenance
 * window to close ("When it finishes at about 08:01 UTC") rang as asking
 * you at the hour, 20 minutes before the time it had named. afk sees a
 * task's description, never its command, so the time is read from the
 * session's final message: the latest clock time it names after the rest
 * and within `STATED_END_HORIZON_MS` of it.
 *
 * A Do takes none: it hands a clock wait to the platform with `rest_until`
 * and gives its slot back, so a Do sitting on a long background wait is
 * told at the hour, as before.
 */

/**
 * How far after the rest a named time still counts. It bounds what a stray
 * time in the message can cost: a hung task whose message names an
 * unrelated time later the same morning rings that much late at most, and
 * never more than six hours after it came to rest. Longer waits are hours
 * nobody should spend on a background task.
 */
export const STATED_END_HORIZON_MS = 6 * 60 * 60_000;

/**
 * How long after the named time the ceiling waits before it lifts. It
 * covers what the task does once its clock comes (the ops manager's read the
 * nodes and then woke it) and a time said "about", so a wait that ends as
 * stated is never rung a minute early.
 */
export const STATED_END_GRACE_MS = 10 * 60_000;

/** "08:01 UTC", "8:01 UTC", "08:01Z". */
const CLOCK = /\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\s*(?:UTC|GMT|Z)\b/g;
/** "2026-12-13T08:01:00Z", "2026-12-13 08:01 UTC". */
const STAMP = /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(?:Z|UTC)\b/g;

const DAY_MS = 24 * 60 * 60_000;

/** Each moment the text names: a full stamp as written, and a bare clock time at its next coming after `at`. */
function namedMoments(text: string, at: number): number[] {
  const moments: number[] = [];
  for (const [, day, h, m, sec] of text.matchAll(STAMP)) moments.push(Date.parse(`${day}T${h}:${m}:${sec ?? "00"}Z`));
  const stamped = text.replace(STAMP, " ");
  const midnight = Math.floor(at / DAY_MS) * DAY_MS;
  for (const [, h, m] of stamped.matchAll(CLOCK)) {
    const t = midnight + (Number(h) * 60 + Number(m)) * 60_000;
    moments.push(t > at ? t : t + DAY_MS);
  }
  return moments.filter(Number.isFinite);
}

/** The latest moment the text names after `at` and within the horizon, as an ISO time, or null. */
export function statedEnd(text: string, at: number): string | null {
  const ahead = namedMoments(text, at).filter((t) => t > at && t - at <= STATED_END_HORIZON_MS);
  return ahead.length ? new Date(Math.max(...ahead)).toISOString() : null;
}

/** A judged verdict with the end its session named, where it is `waiting` and the session no Do; no verdict stays none. */
export function withStatedEnd<V extends RestVerdict | null>(verdict: V, turn: { kind: string; text: string }, at: number): V {
  if (verdict?.state !== "waiting" || turn.kind.startsWith("do/")) return verdict;
  const until = statedEnd(turn.text, at);
  return (until ? { ...verdict, until } : verdict) as V;
}

/** When the ceiling fires on a `waiting` rest: the hour from `since`, or past the named end where that is later. */
export function ceilingDue(since: number, until: string | null | undefined, ceilingMs: number): number {
  const hour = since + ceilingMs;
  const end = until ? Date.parse(until) : NaN;
  return Number.isFinite(end) ? Math.max(hour, end + STATED_END_GRACE_MS) : hour;
}

/** What the ceiling's lifted line opens with: "Still waiting past 08:01 UTC" for a rest that named its end, else `hourLine`. */
export function ceilingLead(until: string | undefined, hourLine: string): string {
  return until ? `Still waiting past ${until.slice(11, 16)} UTC` : hourLine;
}
