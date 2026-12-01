/**
 * A paid account's budget periods (AFK-840): calendar periods in London
 * time, as the user settled them. Today runs from 00:00, this week from
 * Monday 00:00 and this month from the 1st, each until the next one starts.
 *
 * Pure: an instant in, the period holding it out, as ISO instants, so the
 * ledger can be read `[start, end)` without a fencepost. London's offset is
 * read for each boundary, so a period that spans a clock change is 23 or 25
 * hours a day where it should be.
 *
 * The arithmetic is board-calendar's (AFK-2761), but the zone stays London's
 * whatever the installation's: the spend ceiling is the user's (Security
 * standard), and where its periods start is theirs to move.
 */

import { boardFormat, midnightOn, wallClock, weekdayOf } from "./board-calendar";

export const BUDGET_PERIODS = ["daily", "weekly", "monthly"] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

export const BUDGET_TIME_ZONE = "Europe/London";

export interface PeriodBounds {
  period: BudgetPeriod;
  /** Inclusive. */
  start: string;
  /** Exclusive: when the period resets. */
  end: string;
}

/** London's wall clock at `at`, as numbers. */
const londonParts = (at: Date) => wallClock(at, BUDGET_TIME_ZONE);

/** The instant London's clocks read 00:00 on this date. `m` is 1–12 and may overflow, as `Date.UTC` allows. */
const londonMidnight = (y: number, m: number, d: number) => midnightOn(y, m, d, BUDGET_TIME_ZONE);

/** The period of this kind holding `now`. */
export function periodBounds(period: BudgetPeriod, now: Date = new Date()): PeriodBounds {
  const { y, m, d } = londonParts(now);
  let start: Date;
  let end: Date;
  if (period === "daily") {
    start = londonMidnight(y, m, d);
    end = londonMidnight(y, m, d + 1);
  } else if (period === "weekly") {
    const weekday = weekdayOf(now, BUDGET_TIME_ZONE);
    start = londonMidnight(y, m, d - weekday);
    end = londonMidnight(y, m, d - weekday + 7);
  } else {
    start = londonMidnight(y, m, 1);
    end = londonMidnight(y, m + 1, 1);
  }
  return { period, start: start.toISOString(), end: end.toISOString() };
}

/** All three periods holding `now`. */
export function allPeriodBounds(now: Date = new Date()): Record<BudgetPeriod, PeriodBounds> {
  return {
    daily: periodBounds("daily", now),
    weekly: periodBounds("weekly", now),
    monthly: periodBounds("monthly", now),
  };
}

/** The month (London's) that `monthKey` names, `YYYY-MM`, as bounds. Null for anything else. */
export function monthBounds(monthKey: string): PeriodBounds | null {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  if (m < 1 || m > 12) return null;
  return {
    period: "monthly",
    start: londonMidnight(y, m, 1).toISOString(),
    end: londonMidnight(y, m + 1, 1).toISOString(),
  };
}

/** London's `YYYY-MM` holding `at`. */
export function monthKeyOf(at: Date = new Date()): string {
  const { y, m } = londonParts(at);
  return `${y}-${String(m).padStart(2, "0")}`;
}

/** London's `YYYY-MM-DD` holding `at`: the day a ledger row falls on, for a paid account's month. */
export function londonDayKey(at: Date): string {
  const { y, m, d } = londonParts(at);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** London's wall clock at `at`, `HH:mm`. */
export function londonClock(at: Date): string {
  const { h, min } = londonParts(at);
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/**
 * When a period resets, in words the user reads on a card, a push and the
 * dialog: "at 00:00" for a day, "Mon 24 Nov" for a week, "1 Nov" for a month.
 * Each reset is London's midnight, so the clock is only worth saying for a day.
 * A week's carries its date, since on a Monday the next is seven days off and
 * "Monday" alone reads as today (AFK-4754). Worded by `boardFormat` in
 * London's zone, the formatter usage-limit's `resetWords` takes in the
 * board's (AFK-8754).
 */
export function resetWords(bounds: PeriodBounds): string {
  const end = new Date(bounds.end);
  if (bounds.period === "daily") return `at ${boardFormat(end, "HH:mm", BUDGET_TIME_ZONE)}`;
  return boardFormat(end, bounds.period === "weekly" ? "EEE d MMM" : "d MMM", BUDGET_TIME_ZONE);
}

/** What a period is called in a sentence: "daily", "weekly", "monthly". */
export const PERIOD_ADJECTIVE: Record<BudgetPeriod, string> = {
  daily: "daily",
  weekly: "weekly",
  monthly: "monthly",
};

/** When a period resets as an "until": "00:00", "Mon 24 Nov", "1 Nov". */
export function untilWords(bounds: PeriodBounds): string {
  const words = resetWords(bounds);
  return words.startsWith("at ") ? words.slice(3) : words;
}
