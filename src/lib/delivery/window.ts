import type { OpsSchedule, PromotionWindow } from "../ops-schedule-types";
export type { PromotionWindow } from "../ops-schedule-types";

/**
 * The Ops policy's promotion windows (AFK-440): what a `window:` line means,
 * and whether one is open. The chain's window gate and a shared cluster's
 * gate deliver only inside one, and a delivery's judge reads when it opened,
 * so this is guardrail code, in a file of its own and listed (AFK-2036).
 * The rest of the policy's numbers are read in ops-schedule.ts.
 */

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function parseDays(text: string): number[] | null {
  const t = text.trim().toLowerCase();
  if (t === "daily" || t === "every day") return [0, 1, 2, 3, 4, 5, 6];
  const days = new Set<number>();
  for (const part of t.split(",")) {
    const [a, b] = part.split("-").map((s) => DAY_NAMES.indexOf(s.trim().slice(0, 3)));
    if (a < 0 || (b !== undefined && b < 0)) return null;
    if (b === undefined) {
      days.add(a);
      continue;
    }
    for (let d = a; ; d = (d + 1) % 7) {
      days.add(d);
      if (d === b) break;
    }
  }
  return [...days].sort();
}

function parseClock(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** "Mon-Fri 22:00-06:00 Europe/London" → a window; the zone defaults to UTC. */
export function parseWindow(text: string): PromotionWindow | string {
  const parts = text.trim().split(/\s+/);
  if (parts.length < 2 || parts.length > 3) return "a window is `<days> <HH:MM>-<HH:MM> [time zone]`";
  const days = parseDays(parts[0]);
  if (!days) return `"${parts[0]}" is not a day or range of days (Mon-Fri, Sat,Sun, daily)`;
  const [from, to] = parts[1].split("-");
  const start = from === undefined ? null : parseClock(from);
  const end = to === undefined ? null : parseClock(to);
  if (start === null || end === null) return `"${parts[1]}" is not a time range (22:00-06:00)`;
  const timeZone = parts[2] ?? "UTC";
  if (!validTimeZone(timeZone)) return `"${timeZone}" is not a time zone`;
  return { days, start, end, timeZone, text: text.trim() };
}

/** One formatter per time zone: `nextWindowOpening` asks the clock thousands of times. */
const CLOCKS = new Map<string, Intl.DateTimeFormat>();

/** The weekday (0 = Sunday) and minutes past midnight at `at` in `timeZone`. */
function localClock(at: Date, timeZone: string): { day: number; minutes: number } {
  let fmt = CLOCKS.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    CLOCKS.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    day: DAY_NAMES.indexOf(get("weekday").toLowerCase().slice(0, 3)),
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

/** Whether `at` falls inside this window, a window past midnight belonging to the day it opens on. */
export function insideWindow(w: PromotionWindow, at: Date): boolean {
  const { day, minutes } = localClock(at, w.timeZone);
  if (w.start < w.end) return w.days.includes(day) && minutes >= w.start && minutes < w.end;
  const yesterday = (day + 6) % 7;
  return (w.days.includes(day) && minutes >= w.start) || (w.days.includes(yesterday) && minutes < w.end);
}

/** Whether any of the policy's promotion windows is open — none set means never. */
export function promotionWindowOpen(schedule: Pick<OpsSchedule, "windows">, at: Date): boolean {
  return schedule.windows.some((w) => insideWindow(w, at));
}

/**
 * When a promotion window next opens after `at`, to the minute — null where
 * the policy sets none, or none opens within the next eight days. Where one
 * is open now, this is the opening after it closes: the Managers tab says
 * "open now" from `promotionWindowOpen` and "next" from here (AFK-441).
 */
export function nextWindowOpening(schedule: Pick<OpsSchedule, "windows">, at: Date): Date | null {
  if (schedule.windows.length === 0) return null;
  const step = 60_000;
  let t = Math.floor(at.getTime() / step) * step;
  let wasOpen = promotionWindowOpen(schedule, new Date(t));
  for (let i = 0; i < 8 * 24 * 60; i++) {
    t += step;
    const open = promotionWindowOpen(schedule, new Date(t));
    if (open && !wasOpen) return new Date(t);
    wasOpen = open;
  }
  return null;
}

/**
 * When the promotion window open at `at` opened, or null where none is open.
 * A delivery's judge reads it as "the same window" (AFK-636): a backup a
 * destructive migration needs must have finished since then.
 */
export function windowOpenedAt(schedule: Pick<OpsSchedule, "windows">, at: Date): Date | null {
  let opened: Date | null = null;
  for (const w of schedule.windows) {
    if (!insideWindow(w, at)) continue;
    const { minutes } = localClock(at, w.timeZone);
    const since = (minutes - w.start + 1440) % 1440;
    const start = new Date(at.getTime() - since * 60_000 - (at.getTime() % 60_000));
    if (!opened || start < opened) opened = start;
  }
  return opened;
}
