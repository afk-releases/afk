/**
 * The account's own window, and the share rule that turns a dollar figure
 * into a slice of it (AFK-316).
 *
 * Pure over plain data — no database here — so the arithmetic is tested
 * without a store, the same split `spend.ts` draws between `startsNewProcess`
 * / `tokenDelta` (the rule) and the store module that feeds them rows.
 * `store/limit-readings.ts` is the DB-touching half: it reads `limit_readings`
 * and calls `rollupSpend`, and hands what it reads to the functions here.
 */

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;

/**
 * The allowance Kiro answers for a seat with no cap, such as one with
 * overage on (AFK-7193): kiro-cli 3.x's engine reads any limit at or over
 * it as `hasLimit: false`, so its `/usage` shows the credits used alone.
 */
export const KIRO_NO_CAP = 999_999;

/**
 * Whether a Kiro seat's month of credits has a cap (AFK-10873): an
 * allowance above 0 and below `KIRO_NO_CAP`. A null allowance is no cap
 * (AFK-7193), and so are `KIRO_NO_CAP` on readings stored before that null
 * and a 0, which no month can be read against. The one decider for the
 * gauge, the meter guard, the schedule's pool and the credits reading.
 */
export function creditsCapped(limit: number | null | undefined): boolean {
  return limit != null && limit > 0 && limit < KIRO_NO_CAP;
}

/**
 * A Kiro seat's credits window (AFK-6742) runs a calendar month, not a fixed
 * stride: it resets on the date GetUsageLimits names, and the window before
 * it began the same instant one month earlier, in UTC. A day past the end of
 * a shorter month clamps to its last day, as Kiro's own reset on the 31st
 * would.
 */
export function monthsFrom(iso: string, months: number): string {
  const d = new Date(iso);
  const day = d.getUTCDate();
  const out = new Date(d.getTime());
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out.toISOString();
}

/** When the credits window resetting at `resetsAt` began. */
export function monthStart(resetsAt: string): string {
  return monthsFrom(resetsAt, -1);
}

/**
 * The credits windows from the one holding `from` to the one holding `to`,
 * oldest first, anchored on a reset the seat reported.
 */
export function monthsBetweenResets(from: string, to: string, resetsAt: string): WindowBounds[] {
  const fromMs = Date.parse(from);
  let w = monthNow(resetsAt, Date.parse(to));
  const out: WindowBounds[] = [w];
  for (let i = 0; i < 600 && Date.parse(w.startsAt) > fromMs; i++) {
    w = { startsAt: monthStart(w.startsAt), resetsAt: w.startsAt };
    out.unshift(w);
  }
  return out;
}

/** The credits window holding `now`, rolled on a month at a time from a reset already past. */
export function monthNow(resetsAt: string, now: number): WindowBounds {
  let resets = resetsAt;
  for (let i = 0; i < 1200 && Date.parse(resets) <= now; i++) resets = monthsFrom(resets, 1);
  return { startsAt: monthStart(resets), resetsAt: resets };
}

/**
 * A hard backstop on how far `windowsInRange` will stride, so a caller that
 * passes an unbounded `from` (or one far in the past) generates a bounded
 * list rather than looping toward the epoch. Ten years of weekly windows —
 * far past anything a real query needs, and never reached by the gauge or a
 * todo's own lifetime.
 */
const MAX_WINDOWS = 520;

/** A window's bounds — half-open, `[startsAt, resetsAt)`. */
export interface WindowBounds {
  startsAt: string;
  resetsAt: string;
}

/**
 * Every window of `strideMs` whose interval intersects `[from, to)`,
 * derived from the `resetsAt` values actually observed rather than a
 * calendar boundary — the account's own week resets Monday 21:00Z, not
 * midnight, and its five-hour window is on no clock at all.
 *
 * Anchored on whichever observed `resetsAt` is earliest, and strided by
 * exactly `strideMs` in both directions: the three seven-day resets ever
 * seen on this board (2026-09-07, -14, -21) are exactly a week apart, and a
 * window nothing was read in — before the account started reporting
 * `unifiedWindows`, or a quiet week to come — is generated in the same
 * stride rather than left a gap the share rule has no window to price
 * against.
 *
 * `observedResetsAt` empty (no reading of this kind has ever been stored)
 * answers no windows at all: there is nothing to anchor a stride to.
 */
export function windowsInRange(
  from: string,
  to: string,
  observedResetsAt: string[],
  strideMs: number,
): WindowBounds[] {
  if (observedResetsAt.length === 0) return [];
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  const anchor = Math.min(...observedResetsAt.map((r) => Date.parse(r)));
  // A window `k` resets at `anchor + k*strideMs` and covers the stride
  // before it. `kLow`/`kHigh` bracket with a stride of slack on each side,
  // clamped by `MAX_WINDOWS`; the intersection test below is what actually
  // decides which are kept.
  const kLowWanted = Math.floor((fromMs - anchor) / strideMs) - 1;
  const kHigh = Math.ceil((toMs - anchor) / strideMs) + 1;
  const kLow = Math.max(kLowWanted, kHigh - MAX_WINDOWS);
  const windows: WindowBounds[] = [];
  for (let k = kLow; k <= kHigh; k++) {
    const resetsAtMs = anchor + k * strideMs;
    const startsAtMs = resetsAtMs - strideMs;
    if (startsAtMs < toMs && resetsAtMs > fromMs) {
      windows.push({
        startsAt: new Date(startsAtMs).toISOString(),
        resetsAt: new Date(resetsAtMs).toISOString(),
      });
    }
  }
  return windows;
}

/** Every seven-day window intersecting `[from, to)` — see `windowsInRange`. */
export function accountWindows(
  from: string,
  to: string,
  observedResetsAt: string[],
): WindowBounds[] {
  return windowsInRange(from, to, observedResetsAt, WEEK_MS);
}

/** The window of `strideMs` containing `now` — null with no reading to anchor to. */
export function currentStrideWindow(
  now: string,
  observedResetsAt: string[],
  strideMs: number,
): WindowBounds | null {
  const nowMs = Date.parse(now);
  // A half-open interval `[nowMs, nowMs + 1)` intersects exactly the window
  // containing `now`.
  const windows = windowsInRange(now, new Date(nowMs + 1).toISOString(), observedResetsAt, strideMs);
  return windows[0] ?? null;
}

/** The seven-day window containing `now`. */
export function currentWindow(now: string, observedResetsAt: string[]): WindowBounds | null {
  return currentStrideWindow(now, observedResetsAt, WEEK_MS);
}

/** A reading as the rate rule needs it: when, and what it read. */
export interface RateReading {
  at: string;
  utilization: number;
}

/** How a window's rate was obtained. */
export type RateSource = "read" | "nearest" | "none";

/** What a point of utilisation cost, and how confidently. */
export interface WindowRate {
  usdPerPoint: number | null;
  source: RateSource;
}

/**
 * A window is dry — no usable rate of its own — below this much movement in
 * its readings. Below it, dividing by the delta is dividing by noise: two
 * readings 1 point apart turn a few cents into a rate the size of the whole
 * week's spend.
 */
const MIN_USABLE_DELTA_POINTS = 5;

/**
 * This window's own rate: Δ$ between its first and last reading ÷ the
 * utilisation it rose by between them, in points (0–100) — never the
 * window's whole dollar figure divided by one reading. A window priced
 * across a reset can rise by more than 100 points, and is left so.
 *
 * **Why the delta and not the whole window.** `unifiedWindows` only started
 * appearing 2026-09-06, 5½ days into the window resetting 2026-09-07: that
 * window's last reading (33%) describes only the 34 hours it was read over,
 * so dividing the *whole* window's $2,810.70 by it priced a point at
 * $85.17 — against $42–48 either side. The delta prices only the spend the
 * readings actually watched.
 *
 * `null` when there are fewer than two readings, or they moved by less than
 * `MIN_USABLE_DELTA_POINTS` — nothing to divide by with any confidence — or
 * when the ledger recorded no spend across them at all.
 */
export function ownWindowRate(readings: RateReading[], spendBetweenUsd: number): WindowRate {
  if (readings.length < 2) return { usdPerPoint: null, source: "none" };
  const sorted = [...readings].sort((a, b) => a.at.localeCompare(b.at));
  // The rises, added up (AFK-852): a drop is a provider-side reset, not
  // usage running backwards, so a window that only climbs moves last − first
  // and one reset partway is priced on everything it climbed either side.
  let deltaPoints = 0;
  for (let i = 1; i < sorted.length; i++) {
    deltaPoints += Math.max(0, sorted[i].utilization - sorted[i - 1].utilization) * 100;
  }
  if (deltaPoints < MIN_USABLE_DELTA_POINTS) return { usdPerPoint: null, source: "none" };
  // The account moved and the ledger saw nothing move it — use outside afk, a
  // window whose sessions predate the ledger. A rate of $0 a point is not a
  // rate: every dollar priced on it (a neighbouring window borrows it) would
  // be infinitely many points.
  if (!(spendBetweenUsd > 0)) return { usdPerPoint: null, source: "none" };
  return { usdPerPoint: spendBetweenUsd / deltaPoints, source: "read" };
}

/** One window with its own rate attempt, ready to have gaps filled. */
export interface RatableWindow {
  bounds: WindowBounds;
  own: WindowRate;
}

/** A window with every gap in its rate filled. */
export interface RatedWindow extends WindowBounds {
  usdPerPoint: number | null;
  rateSource: RateSource;
}

/**
 * Every window priced: its own rate where the readings support one, else
 * the chronologically nearest window's that has one, marked `nearest`
 * (the plan's `≈`); `none` only when nothing on the whole list has a rate.
 */
export function fillRates(windows: RatableWindow[]): RatedWindow[] {
  const out: RatedWindow[] = windows.map((w) => ({
    ...w.bounds,
    usdPerPoint: w.own.usdPerPoint,
    rateSource: w.own.usdPerPoint !== null ? "read" : "none",
  }));
  for (let i = 0; i < out.length; i++) {
    if (out[i].usdPerPoint !== null) continue;
    let best: number | null = null;
    let bestDist = Infinity;
    for (let j = 0; j < out.length; j++) {
      if (out[j].usdPerPoint === null) continue;
      const dist = Math.abs(Date.parse(out[j].resetsAt) - Date.parse(out[i].resetsAt));
      if (dist < bestDist) {
        bestDist = dist;
        best = out[j].usdPerPoint;
      }
    }
    if (best !== null) {
      out[i].usdPerPoint = best;
      out[i].rateSource = "nearest";
    }
  }
  return out;
}

/**
 * A dollar figure's points on one window's rate — `null` with no usable
 * rate anywhere to borrow.
 */
export function pointsFor(costUsd: number, usdPerPoint: number | null): number | null {
  if (usdPerPoint === null) return null;
  return costUsd / usdPerPoint;
}

/** The three tones a usage meter takes. */
export type GaugeTone = "neutral" | "warning" | "destructive";

/**
 * A service quota's tone, by the fixed thresholds settled with AFK-312:
 * warning from 75%, destructive from 95%. Spend's list of service quotas
 * keeps it, since a quota has no reset to pace against; the weekly Claude
 * meter takes `weekPace`'s tone instead (AFK-1024).
 */

export function gaugeTone(percent: number): GaugeTone {
  if (percent >= 95) return "destructive";
  if (percent >= 75) return "warning";
  return "neutral";
}

/** How far amber stretches past pace before the meter turns red, in points. */
const PACE_AMBER_POINTS = 5;

/** Where a weekly meter stands against an even pace through its window. */
export interface WeekPace {
  /** Whole percent used, as the meter shows it. */
  percent: number;
  /** Whole percent the meter would read had the week been used evenly, 0–100. */
  pace: number;
  /** `percent − pace`, in points: positive when usage is ahead of pace. */
  ahead: number;
  tone: GaugeTone;
}

/**
 * The weekly meter against pace (AFK-1024): pace is where it would stand had
 * usage been spread evenly from the last reset to the next. At or under pace
 * the meter is neutral, up to 5 points over it amber, more than 5 red — and
 * red at 100% whatever the pace, since that is where the sweep stops starting
 * work, and just before a reset pace is near 100% too.
 *
 * Both sides are rounded before they are compared, so the colour always
 * agrees with the words beside it ("8 points ahead"). A stale (≈) meter
 * follows the same rule: its `resetsAt` is already the current window's.
 */
export function weekPace(
  window: { utilization: number | null; resetsAt: string; startsAt?: string },
  nowMs: number,
): WeekPace {
  const percent = Math.round(window.utilization ?? 0);
  // A credits window names its own start (AFK-6742): its pace runs through the month.
  const startsMs = window.startsAt ? Date.parse(window.startsAt) : Date.parse(window.resetsAt) - WEEK_MS;
  const spanMs = Math.max(1, Date.parse(window.resetsAt) - startsMs);
  const pace = Math.round(Math.min(100, Math.max(0, ((nowMs - startsMs) / spanMs) * 100)));
  const ahead = percent - pace;
  const tone: GaugeTone =
    percent >= 100 || ahead > PACE_AMBER_POINTS ? "destructive" : ahead > 0 ? "warning" : "neutral";
  return { percent, pace, ahead, tone };
}

/** The words that explain a weekly meter's colour: "Pace 54%", "Pace 54% · 8 points ahead". */
export function paceLine({ pace, ahead }: WeekPace): string {
  if (ahead <= 0) return `Pace ${pace}%`;
  return `Pace ${pace}% · ${ahead} ${ahead === 1 ? "point" : "points"} ahead`;
}

/**
 * The meter guard's lead in words (AFK-1946): whole points for one
 * account, as its meter shows them, and to a tenth for a pool's mean, so a
 * held figure never reads as the 10 it is past. "12 points", "10.5 points".
 */
export function meterPoints(ahead: number): string {
  const n = Number.isInteger(ahead) ? `${ahead}` : ahead.toFixed(1);
  return `${n} ${n === "1" ? "point" : "points"}`;
}

/**
 * A week figure that sits beside a threshold, a ceiling or 100% (AFK-2757,
 * the UX standard's AFK-2068 rule): rounded down, so it reads on the same
 * side of the threshold as the raw reading the pick compares. 89.6% beside
 * Stop at 90 reads 89, and 99.6% reads 99; at or over a whole threshold the
 * figure is that threshold or more. The nudge absorbs a percentage held in
 * binary (0.29 × 100 is 28.999…), which a whole threshold never sits under.
 */
export function figureBeside(percent: number): number {
  return Math.min(100, Math.max(0, Math.floor(percent + 1e-9)));
}
