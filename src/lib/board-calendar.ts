/**
 * Where the board's days and weeks start (AFK-2761): the decider of that
 * fact (Verification standard 2.8). Every day and week the board counts,
 * Overview's Landed today and This week, Metrics' weeks and Speed's days,
 * Spend's days and the Delivery lead's day, starts at the installation's own
 * midnight. That is `AFK_TIME_ZONE`, an IANA zone the hub chart sets from its
 * `timeZone` value beside `TZ`, and London's where it names none.
 *
 * Never the process's own zone: a hub's container runs in UTC, the M5 in
 * London, and a day cut by the process would start an hour apart on the two
 * from the cutover (AFK-815). So nothing here reads a `Date`'s local fields,
 * and a reader never calls date-fns' `startOfDay`, `startOfWeek`, `addDays`
 * or `format` on a day: each is the process's zone. A moment the server
 * words for a person is `boardFormat`'s, with `sameBoardDay` and
 * `boardDaysBetween` for its "today" (AFK-8754). A guard test holds
 * Overview's and Metrics' reads to this module.
 *
 * The arithmetic takes a zone too, so a calendar fixed by a decision of its
 * own, as the spend ceiling's London periods are (AFK-840), is worked out
 * here without following the installation's zone.
 *
 * Each midnight is found from the zone's offset at it, so a day that spans a
 * clock change is 23 or 25 hours long, as London's 25 Oct 2026 was.
 *
 * The browser cuts the same days (AFK-2778): a scheduled todo's Today and
 * Tomorrow, how far off its day is, a rest's day. It reads only the zone the
 * server resolved, which the root layout writes on `<html>` as
 * `data-board-zone` before anything hydrates, and throws where it finds
 * none, since a zone of its own would be a second decider. So this module
 * imports nothing of the server's: an unreadable `AFK_TIME_ZONE` is logged
 * at boot, from `zoneProblem`.
 */

/** The zone where the installation names none. */
export const DEFAULT_TIME_ZONE = "Europe/London";

/** Whether `zone` is an IANA zone this runtime knows. */
export function validTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The attribute on `<html>` that carries the board's zone to the browser. */
export const ZONE_ATTRIBUTE = "data-board-zone";

let resolved: { from: string | undefined; zone: string } | null = null;

/**
 * The installation's zone: `AFK_TIME_ZONE`, or London's where it is unset or
 * names no zone this runtime knows (`zoneProblem` says which). In the
 * browser, with no `env` given, the zone the root layout wrote on `<html>`.
 */
export function boardTimeZone(env?: Record<string, string | undefined>): string {
  if (env === undefined && typeof document !== "undefined") return seededZone();
  const from = (env ?? process.env).AFK_TIME_ZONE?.trim() || undefined;
  if (resolved && resolved.from === from) return resolved.zone;
  const zone = from && validTimeZone(from) ? from : DEFAULT_TIME_ZONE;
  resolved = { from, zone };
  return zone;
}

/**
 * Why the installation's `AFK_TIME_ZONE` isn't the board's zone, or null
 * where it is or none is set: the words the server logs once at boot.
 */
export function zoneProblem(env: Record<string, string | undefined> = process.env): string | null {
  const from = env.AFK_TIME_ZONE?.trim() || undefined;
  if (!from || validTimeZone(from)) return null;
  return `AFK_TIME_ZONE "${from}" is not a time zone: the board's days start at ${DEFAULT_TIME_ZONE}'s midnight`;
}

function seededZone(): string {
  const zone = document.documentElement.getAttribute(ZONE_ATTRIBUTE);
  if (!zone) throw new Error(`the board's time zone is not on <html> (${ZONE_ATTRIBUTE}): the root layout writes it`);
  return zone;
}

const FORMATS = new Map<string, Intl.DateTimeFormat>();

function formatIn(zone: string): Intl.DateTimeFormat {
  let f = FORMATS.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
    });
    FORMATS.set(zone, f);
  }
  return f;
}

export interface WallClock {
  y: number;
  /** 1–12. */
  m: number;
  d: number;
  h: number;
  min: number;
  s: number;
}

/** The zone's wall clock at `at`, as numbers. */
export function wallClock(at: Date, zone: string = boardTimeZone()): WallClock {
  const parts = formatIn(zone).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), min: get("minute"), s: get("second") };
}

/** The zone's offset from UTC at `at`, in ms (London: 0 in winter, an hour in summer). */
function offsetAt(at: Date, zone: string): number {
  const p = wallClock(at, zone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant the zone's clocks read 00:00 on this date. `m` is 1–12 and
 * `m` or `d` may overflow, as `Date.UTC` allows.
 */
export function midnightOn(y: number, m: number, d: number, zone: string = boardTimeZone()): Date {
  const guess = Date.UTC(y, m - 1, d);
  // The offset at the guess, then at the answer: a zone whose clocks never
  // move at midnight (London's move at 01:00 UTC) is settled by the second.
  const first = guess - offsetAt(new Date(guess), zone);
  return new Date(guess - offsetAt(new Date(first), zone));
}

/** The start of the zone's day holding `at`. */
export function dayStart(at: Date, zone: string = boardTimeZone()): Date {
  const { y, m, d } = wallClock(at, zone);
  return midnightOn(y, m, d, zone);
}

/** The weekday of the zone's date at `at`, Monday 0 to Sunday 6. */
export function weekdayOf(at: Date, zone: string = boardTimeZone()): number {
  const { y, m, d } = wallClock(at, zone);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

/** The start of the zone's week holding `at`: Monday's midnight. */
export function weekStart(at: Date, zone: string = boardTimeZone()): Date {
  const { y, m, d } = wallClock(at, zone);
  return midnightOn(y, m, d - weekdayOf(at, zone), zone);
}

/** The midnight `n` of the zone's days after the day holding `at`, whatever their lengths. */
export function addDays(at: Date, n: number, zone: string = boardTimeZone()): Date {
  const { y, m, d } = wallClock(at, zone);
  return midnightOn(y, m, d + n, zone);
}

/** The midnight `n` weeks after the day holding `at`. */
export function addWeeks(at: Date, n: number, zone: string = boardTimeZone()): Date {
  return addDays(at, n * 7, zone);
}

/** The zone's `YYYY-MM-DD` holding `at`. */
export function dayKey(at: Date, zone: string = boardTimeZone()): string {
  const { y, m, d } = wallClock(at, zone);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** The midnight starting the day a `YYYY-MM-DD` names, or null where it names none. */
export function dayOfKey(key: string | null | undefined, zone: string = boardTimeZone()): Date | null {
  const match = key ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(key) : null;
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const real = new Date(Date.UTC(y, m - 1, d));
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) return null;
  return midnightOn(y, m, d, zone);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** Monday first, as `weekdayOf` counts. */
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAYS_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const TOKENS = /'([^']*)'|yyyy|MMMM|MMM|MM|EEEE|EEE|dd|d|HH|mm/g;

/**
 * A moment as the zone's clocks read it (AFK-8754), in date-fns' pattern
 * words for the tokens afk says: `yyyy`, `MMMM`, `MMM`, `MM`, `EEEE`, `EEE`,
 * `dd`, `d`, `HH`, `mm`, and `'quoted'` words as they stand. Where date-fns'
 * `format` reads the process's zone, this reads the board's, or the zone it
 * is given, so a hub's container in UTC says London's hour. Month and
 * weekday names come from a table, never Intl, whose en-GB short month for
 * September is "Sept".
 */
export function boardFormat(at: Date | number | string, pattern: string, zone: string = boardTimeZone()): string {
  const when = new Date(at);
  const c = wallClock(when, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  return pattern.replace(TOKENS, (token, words: string | undefined) => {
    if (words !== undefined) return words;
    switch (token) {
      case "yyyy":
        return String(c.y);
      case "MMMM":
        return MONTHS_LONG[c.m - 1];
      case "MMM":
        return MONTHS[c.m - 1];
      case "MM":
        return two(c.m);
      case "EEEE":
        return WEEKDAYS_LONG[weekdayOf(when, zone)];
      case "EEE":
        return WEEKDAYS[weekdayOf(when, zone)];
      case "dd":
        return two(c.d);
      case "d":
        return String(c.d);
      case "HH":
        return two(c.h);
      default:
        return two(c.min);
    }
  });
}

/** Whether two moments fall on one of the zone's days. */
export function sameBoardDay(a: Date | number | string, b: Date | number | string, zone: string = boardTimeZone()): boolean {
  return dayKey(new Date(a), zone) === dayKey(new Date(b), zone);
}

/** How many of the zone's midnights lie from `earlier`'s day to `later`'s, as date-fns' `differenceInCalendarDays` counts the process's. */
export function boardDaysBetween(later: Date | number | string, earlier: Date | number | string, zone: string = boardTimeZone()): number {
  const day = (at: Date | number | string) => {
    const { y, m, d } = wallClock(new Date(at), zone);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((day(later) - day(earlier)) / 86_400_000);
}
