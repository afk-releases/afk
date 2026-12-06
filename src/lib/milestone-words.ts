import { format } from "date-fns/format";
import type { MilestoneDate } from "./milestone-date";
import { paceDollars } from "./plan-rows";

/**
 * How a milestone's standing reads (AFK-2905), for its line on the Roadmap's
 * strip and *Where it stands* on its page alike. Days arrive as the board's
 * `YYYY-MM-DD` and are said as dates, never moved into the reader's zone;
 * the schedule's date (AFK-3146) is an instant, said in the reader's zone
 * as the Roadmap's other times are.
 */

/** "Wed 28 Oct" for a board day. */
export function dayWords(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  // Local midnight of that calendar day, so the reader's zone can't move it.
  return format(new Date(y, m - 1, d), "EEE d MMM");
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** When it became a milestone, as the movement line says it: "earlier today", "yesterday", "on Sunday". */
export function becameWords(became: { day: string; daysAgo: number }): string {
  if (became.daysAgo === 0) return "earlier today";
  if (became.daysAgo === 1) return "yesterday";
  const [y, m, d] = became.day.split("-").map(Number);
  return `on ${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}`;
}

/** The movement's lead: "Up from 6 a week ago", "Down from 9 on Sunday, when it became a milestone", "Level at 0 since Friday, when it became a milestone". */
export function movementLead(left: number, movement: { became: { day: string; daysAgo: number } | null; was: number }): string {
  const when = movement.became ? `${becameWords(movement.became)}, when it became a milestone` : "a week ago";
  // "since Friday", never "since on Friday" (AFK-13313).
  if (left === movement.was) return `Level at ${left} since ${when.replace(/^on /, "")}`;
  return `${left > movement.was ? "Up" : "Down"} from ${movement.was} ${when}`;
}

/** What closed and joined since: "31 closed and 36 joined in the last 7 days", "1 closed and 2 joined since then". */
export function movementSince(movement: { became: unknown; closed: number; joined: number }): string {
  return `${movement.closed} closed and ${movement.joined} joined ${movement.became ? "since then" : "in the last 7 days"}`;
}

/** "Thu 29 Oct, 15:00": a date's instant, in the reader's own zone, as the Roadmap's times are. */
export function whenWords(iso: string): string {
  return format(new Date(iso), "EEE d MMM, HH:mm");
}

/** A need a date names: its ref, or that it is on a product the reader can't see. */
export function needName(ref: string | null): string {
  return ref ?? "a todo on another product";
}

/** The date's headline: when, or *No date yet*. */
export function dateHead(date: MilestoneDate): string {
  return date.kind === "at" ? whenWords(date.at) : "No date yet";
}

/** "and 2 more" after a named need, or nothing. */
export function moreWords(more: number, comma = false): string {
  return more > 0 ? `${comma ? "," : ""} and ${more} more` : "";
}

/** Why there's no date, as one line says it: "AFK-12 is iced, and 1 more", "it is stopped", "no pace yet". */
export function causeWords(date: Extract<MilestoneDate, { kind: "none" }>): string {
  const why = date.why;
  if (!why) return "no pace yet";
  if (why.itself) return `it ${why.words}`;
  return `${needName(why.ref)} ${why.words}${moreWords(why.more, true)}`;
}

/** "Counts on you for AFK-2989 and 1 more". */
export function yoursWords(yours: NonNullable<Extract<MilestoneDate, { kind: "at" }>["yours"]>): string {
  return `Counts on you for ${needName(yours.ref)}${moreWords(yours.more)}`;
}

/**
 * One sentence on what the date is, for the milestone's page (AFK-3146):
 * "That is when the schedule finishes it at $1,700 a day, this product's
 * pace." The pace is the product's own: the one chosen, else last week's rate.
 */
export function dateWhy(date: MilestoneDate, pace: { perDay: number; chosen: boolean }): string {
  const at = `${paceDollars(pace.perDay)} a day`;
  if (date.kind === "at") return `That is when the schedule finishes it at ${at}, ${pace.chosen ? "this product's pace" : "last week's rate"}.`;
  if (!date.why) return "There's no pace yet, so the schedule gives it no date.";
  return `The schedule never reaches it at ${at}: ${causeWords(date)}.`;
}
