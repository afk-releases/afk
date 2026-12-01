import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { format } from "date-fns/format";
import { isSameYear } from "date-fns/isSameYear";
import { isSameDay } from "date-fns/isSameDay";

/**
 * A moment as afk says it (AFK-1991), whatever the reader's browser locale:
 * "21 Oct 2026, 10:11", in the reader's own zone. Never `toLocaleString`,
 * which reads "10/21/2026, 10:11:55 AM" in an en-US browser; the
 * `dates-locale` guard fails on one.
 */
export function momentWords(at: string | number | Date): string {
  return format(new Date(at), "d MMM yyyy, HH:mm");
}

/** A day as afk says it: "21 Oct 2026". */
export function momentDayWords(at: string | number | Date): string {
  return format(new Date(at), "d MMM yyyy");
}

/**
 * A moment gone by, as a line beside it says it: "17:20" today, "Mon 17:20"
 * within six calendar days, "Fri 16 Oct" beyond, since the same weekday a
 * week back reads as this week's.
 */
export function sinceWords(at: string | number | Date, now = new Date()): string {
  const d = new Date(at);
  const days = differenceInCalendarDays(now, d);
  if (days <= 0) return format(d, "HH:mm");
  if (days < 7) return format(d, "EEE HH:mm");
  return format(d, "EEE d MMM");
}

/**
 * A moment to come (AFK-4754): "21:00" today, "Thu 21:00" within six
 * calendar days, "Thu 6 Nov, 21:00" a week or more away, since a weekly
 * reset seven days off falls on today's weekday.
 */
export function aheadWords(at: string | number | Date, now = new Date()): string {
  const d = new Date(at);
  const days = differenceInCalendarDays(d, now);
  if (days <= 0) return format(d, "HH:mm");
  if (days < 7) return format(d, "EEE HH:mm");
  return format(d, "EEE d MMM, HH:mm");
}

/**
 * A moment that can be days old, as afk says it: "08:00" today, "15 Nov,
 * 08:00" earlier this year, and `momentWords` past that, so a pause or a
 * rest days old never reads as a bare time (AFK-5156).
 */
export function momentNearWords(at: string | number | Date, now: Date = new Date()): string {
  const d = new Date(at);
  if (isSameDay(d, now)) return format(d, "HH:mm");
  return isSameYear(d, now) ? format(d, "d MMM, HH:mm") : momentWords(d);
}

/**
 * The one form a delivery's gate line names a moment in (AFK-12231): "2026-11-28
 * 17:38 UTC". The stored judgement and `list_deliveries` keep it as written,
 * since neither has a reader's zone, and every screen that draws the line
 * redraws it with `localMoments`, which reads this same pattern back.
 */
export function utcWords(at: string | number | Date): string {
  return `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** `utcWords`' form, and only it: a date, a minute and the zone. */
const UTC_MOMENT = "(\\d{4}-\\d\\d-\\d\\d) (\\d\\d:\\d\\d) UTC";
const UTC_SPAN = new RegExp(`${UTC_MOMENT} to ${UTC_MOMENT}`, "g");
const UTC_ONE = new RegExp(UTC_MOMENT, "g");

const parsed = (day: string, minute: string) => new Date(`${day}T${minute}:00.000Z`);

/**
 * A gate line as a person reads it (AFK-12231): each moment in `utcWords`'
 * form redrawn in afk's own, in the reader's zone. A span (`… to …`) keeps
 * both its times, as `momentNearWords` says them; a lone moment reads as
 * `sinceWords` before now and `aheadWords` from now. Anything else in the
 * line, an older line's own forms included, is left as written.
 */
export function localMoments(line: string, now: Date = new Date()): string {
  const one = (day: string, minute: string) => {
    const d = parsed(day, minute);
    return d.getTime() < now.getTime() ? sinceWords(d, now) : aheadWords(d, now);
  };
  return line
    .replace(UTC_SPAN, (...m: string[]) => `${momentNearWords(parsed(m[1], m[2]), now)} to ${momentNearWords(parsed(m[3], m[4]), now)}`)
    .replace(UTC_ONE, (_, d: string, m: string) => one(d, m));
}
