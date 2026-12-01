/**
 * How the meter guard names the accounts it read (AFK-10678): subscriptions
 * alone as they always were, Kiro seats alone as seats on their months, and
 * the two together as model accounts on their weeks and months. The noun
 * and the count follow the accounts the guard read, so a seat with no cap,
 * which it never reads, changes neither. Pure and in the browser's bundle:
 * the guard's line, the Held pill and Plan's pace popover say it alike.
 */

/**
 * How far ahead of an even week the accounts may run before new starts
 * wait, in points, where the rate can't be read: the default, as AFK-1946's
 * decision 9 set it. An installation sets its own in the setting
 * `meter_guard_points` (`METER_GUARD_SETTING`, AFK-8998), which every
 * reader of the guard takes through `meterGuardPoints`.
 */
export const METER_GUARD_POINTS = 10;

/** What the guard read: every account, and how many of them are Kiro seats. */
export interface MeterRead {
  accounts: number;
  seats: number;
}

const mixOf = ({ accounts, seats }: MeterRead) => (seats === 0 ? "subscriptions" : seats >= accounts ? "seats" : "mixed");

/** "subscription", "subscriptions", "Kiro seat", "Kiro seats" or "model accounts". */
export function meterNoun(read: MeterRead): string {
  const many = read.accounts > 1;
  switch (mixOf(read)) {
    case "subscriptions":
      return many ? "subscriptions" : "subscription";
    case "seats":
      return many ? "Kiro seats" : "Kiro seat";
    case "mixed":
      return "model accounts";
  }
}

/** Whose windows a lead is measured on: "its week", "their weeks", "its month", "their months", or "their weeks and months". */
export function meterWindows(read: MeterRead): string {
  const many = read.accounts > 1;
  switch (mixOf(read)) {
    case "subscriptions":
      return many ? "their weeks" : "its week";
    case "seats":
      return many ? "their months" : "its month";
    case "mixed":
      return "their weeks and months";
  }
}

/** The fallback's catching up: "its week catches", "their months catch", "their weeks and months catch". */
export function meterCatchUp(read: MeterRead): string {
  const windows = meterWindows(read);
  return `${windows} ${windows.startsWith("its ") ? "catches" : "catch"}`;
}

/** The account the guard waits on: "ops@acme.com's week resets", "kiro@acme.com's credits reset" or "ops@acme.com is usable again". */
export function meterWhen(back: { name: string; resets: boolean; seat?: boolean }): string {
  if (!back.resets) return `${back.name} is usable again`;
  return back.seat ? `${back.name}'s credits reset` : `${back.name}'s week resets`;
}
