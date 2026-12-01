import { formatDistanceStrict } from "date-fns/formatDistanceStrict";
import { dayKey, dayOfKey } from "./board-calendar";
import type { ListedTodo } from "./domain/todos";

/**
 * Scheduled todos: open intent that is not work until a day (AFK-153).
 *
 * The rules every surface reads the same way — the board and the pane in the
 * browser, the tools, the briefing and the sweep on the server — so this
 * module is pure and imports no store. The column is `todos.surfaces_on`; the
 * write is `setTodoSurfacesOn`; the clock that surfaces them is
 * `surface-sweep.ts`.
 *
 * A day is a calendar date, `YYYY-MM-DD`, on the board's calendar
 * (`board-calendar.ts`, AFK-2778): a todo scheduled for 11 Aug 2027 surfaces
 * at the installation's midnight that day, London's where it names no zone,
 * whatever zone the server or the browser runs in. Today is `dayKey(now)`.
 */

/** Whether this todo is waiting on its day — open, with one set. */
export function isScheduled(todo: Pick<ListedTodo, "state" | "surfacesOn">): boolean {
  return todo.state === "open" && todo.surfacesOn !== null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Why `value` cannot be the day a todo surfaces on, or null when it can.
 *
 * After today and never on it: a todo that is work today is simply open, and
 * scheduling it for today would only hide it until the next sweep. The words
 * are the error a tool call gets back, so they say what to write instead.
 */
export function surfacesOnProblem(value: string, today: string): string | null {
  if (!DAY.test(value) || !isRealDay(value)) {
    return `"${value}" is not a day — write it YYYY-MM-DD, like 2027-08-11`;
  }
  if (value <= today) {
    return `${value} is not after today (${today}) — a todo that is work already is simply open, so leave surfaces_on out`;
  }
  return null;
}

/**
 * Why this todo cannot be scheduled for a day because somebody is on it, or
 * null when nobody is (AFK-417). A schedule is a plan for a todo nobody is
 * on: handed to a live Do it gives the Do no exit and a card that is both
 * scheduled and in flight, and beside a rest it puts two clocks on one card.
 * A wait on an event is the same: the Do is still on it, and the schedule
 * would surface a card the wait is about to revive (AFK-575). A parked card
 * with nothing live, no rest and no wait is nobody's, and may be.
 *
 * Every surface that schedules runs it before it writes, with the live
 * todos from the manager's map (`liveTodoIds`) — never the store, which
 * cannot see liveness (ADR 0003) — as the Ready mark's `readySelfBlock`
 * runs beside `readyClosure`.
 */
export function scheduleBlock(
  todo: Pick<ListedTodo, "id" | "ref" | "restAt" | "waitOn">,
  liveOn: ReadonlySet<string>,
): string | null {
  if (liveOn.has(todo.id)) return `${todo.ref} has a live session on it — end it before scheduling`;
  if (todo.restAt !== null) {
    return `${todo.ref}'s Do is resting on the clock until ${todo.restAt} — a message or Start on it ends the rest first`;
  }
  if (todo.waitOn !== null) {
    return `${todo.ref}'s Do is waiting on an event (${todo.waitOn.kind}) — a message or Start on it ends the wait first`;
  }
  return null;
}

/** The calendar date `day` names, at UTC's midnight: for its spelling and counting, never for when it starts. */
function dateOf(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function isRealDay(value: string): boolean {
  const [y, m, d] = value.split("-").map(Number);
  const date = dateOf(value);
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * "11 Aug 2027" — how a day is written wherever a schedule is shown; with the
 * weekday where you are choosing one, since which day of the week it lands on
 * is what picking a date is usually about.
 *
 * Spelled from a table rather than `toLocaleDateString`, because the server
 * writes it into a push and the browser onto the board, and the two ICUs
 * disagree — Chrome's en-GB says "Sept" and puts a comma after the weekday.
 */
export function formatDay(day: string, withWeekday = false): string {
  const date = dateOf(day);
  const written = `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
  return withWeekday ? `${WEEKDAYS[date.getUTCDay()]} ${written}` : written;
}

/**
 * "in 11 months" — how far off a day is, in the app's one relative-time
 * vocabulary (ADR 0001: date-fns strict, never "about").
 *
 * Under a month it counts calendar days, not elapsed time (AFK-785): the 15th
 * is "in 2 days" all through the 13th and "in 1 day" from its midnight, where
 * strict's rounding would flip it at noon. On the day itself, strict's hours.
 * Both on the board's calendar: the days between today's date and the day's,
 * and the time to the board's midnight starting it.
 */
export function untilDay(day: string, now: Date = new Date()): string {
  const start = dayOfKey(day);
  if (!start) return day;
  const days = Math.round((dateOf(day).getTime() - dateOf(dayKey(now)).getTime()) / (24 * 60 * 60 * 1000));
  if (days === 0 || Math.abs(days) >= 30) {
    return formatDistanceStrict(start, now, { addSuffix: true });
  }
  const n = `${Math.abs(days)} ${Math.abs(days) === 1 ? "day" : "days"}`;
  return days > 0 ? `in ${n}` : `${n} ago`;
}

/**
 * The push's headline when a todo surfaces: due today on its day, and saying
 * so plainly when the platform was down and the day has already gone by.
 */
export function surfacedTitle(ref: string, day: string, today: string): string {
  return day === today ? `${ref} is due today` : `${ref} was due on ${formatDay(day)}`;
}
