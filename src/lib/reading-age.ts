import { formatDistanceStrict } from "date-fns/formatDistanceStrict";

/**
 * How old a usage meter's reading is (AFK-2692). A reading comes only from a
 * turn on its account, so an account nothing on the board runs on keeps its
 * last figure indefinitely, and a meter drawn as current misleads: an 84%
 * stood for two and a half days while the account was really at 95%. The
 * age is from the window's last read (`LimitWindowStatus.readAt`), not its
 * last change.
 */

/** A card or a pool member says its reading's age past this. */
export const CARD_AGE_MS = 15 * 60_000;
/** The status bar's figure says its reading is old past this. */
export const BAR_AGE_MS = 60 * 60_000;

const ageOf = (readAt: string, now: number) => now - Date.parse(readAt);

/** "read 2 days ago": the age in full words, rounded down as the bar's are, for a name or a tooltip. */
export function readAgo(readAt: string, now: number): string {
  return `read ${formatDistanceStrict(Math.min(Date.parse(readAt), now), now, { roundingMethod: "floor" })} ago`;
}

/** "Read 2 days ago" once the reading is more than 15 minutes old; null while it is fresh. */
export function readAgoLine(readAt: string, now: number): string | null {
  if (ageOf(readAt, now) <= CARD_AGE_MS) return null;
  const words = readAgo(readAt, now);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The status bar's short words, "3h old" or "2d old", once the reading is
 * more than an hour old; null while it is fresh. Whole hours under a day,
 * whole days after, each rounded down so it never reads younger than it is
 * by more than the unit.
 */
export function oldOnBar(readAt: string, now: number): string | null {
  const age = ageOf(readAt, now);
  if (age <= BAR_AGE_MS) return null;
  const hours = Math.floor(age / BAR_AGE_MS);
  return hours < 24 ? `${hours}h old` : `${Math.floor(hours / 24)}d old`;
}
