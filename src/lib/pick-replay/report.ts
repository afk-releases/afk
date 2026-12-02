/**
 * What a pool backtest reports (AFK-12489, its plan's Derived 10): the
 * rewrites of moves after a window filled, each stretch's wait for an
 * account, the points left unspent at each reset, the points spent past
 * each ceiling, and the work given to an account other than the first in
 * the pool's order.
 */
import type { ReplayPool } from "./pool";
import type { ReplayRun, StretchOutcome } from "./replay";
import { weekOf } from "../utc-week";
import { usageOf } from "./windows";

const MINUTE = 60_000;

function round(n: number, places = 2): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

/** The value at fraction `p` of `sorted`, nearest rank. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

export interface Waits {
  stretches: number;
  waited: number;
  /** Minutes, over every stretch of the kind. */
  meanMin: number;
  p95Min: number;
  maxMin: number;
  /** Stretches that never started before the replay ended. */
  unstarted: number;
}

/** The waits of `outcomes`, a stretch that never started counted as waiting until the replay ended. */
export function waitsOf(outcomes: StretchOutcome[], endedAt: number): Waits {
  const mins = outcomes.map((o) => (o.accountId ? o.waitedMs : endedAt - o.stretch.startAt) / MINUTE).sort((a, b) => a - b);
  const sum = mins.reduce((a, b) => a + b, 0);
  return {
    stretches: mins.length,
    waited: mins.filter((m) => m > 0).length,
    meanMin: round(mins.length ? sum / mins.length : 0),
    p95Min: round(percentile(mins, 0.95)),
    maxMin: round(mins[mins.length - 1] ?? 0),
    unstarted: outcomes.filter((o) => !o.accountId).length,
  };
}

export interface Rewrites {
  moves: number;
  usd: number;
  /** By the window that filled. */
  byWindow: Record<string, { moves: number; usd: number }>;
  /** By the week each move fell in. */
  byWeek: Record<string, number>;
}

/** The moves after a window filled, and what their rewrites cost. */
export function rewritesOf(outcomes: StretchOutcome[]): Rewrites {
  const out: Rewrites = { moves: 0, usd: 0, byWindow: {}, byWeek: {} };
  for (const m of outcomes.flatMap((o) => o.moves)) {
    out.moves++;
    out.usd += m.rewriteUsd;
    const w = (out.byWindow[m.filled] ??= { moves: 0, usd: 0 });
    w.moves++;
    w.usd += m.rewriteUsd;
    out.byWeek[weekOf(m.at)] = (out.byWeek[weekOf(m.at)] ?? 0) + m.rewriteUsd;
  }
  out.usd = round(out.usd);
  for (const w of Object.values(out.byWindow)) w.usd = round(w.usd);
  for (const k of Object.keys(out.byWeek)) out.byWeek[k] = round(out.byWeek[k]);
  return out;
}

export interface AccountWeek {
  accountId: string;
  resetsAt: string;
  /** What the week read at its reset, in points. */
  read: number;
  /** Points left below 100 at its reset, and below the ceiling then. */
  unspent: number;
  unspentBelowCeiling: number;
  /** Its furthest reading past the ceiling in force, in points; 0 where it never passed it. */
  pastCeiling: number;
}

/** Each member's week that reset inside the span, or ran on to its end. */
export function weeksOf(pool: ReplayPool, from: number, until: number): AccountWeek[] {
  const members = new Set(pool.membersIn(until).map((m) => m.accountId));
  return pool
    .allWindows()
    .filter((s) => s.kind === "seven_day" && members.has(s.accountId) && s.endsAt > from && s.from < until)
    .sort((a, b) => a.accountId.localeCompare(b.accountId) || a.endsAt - b.endsAt)
    .map((s) => {
      const read = usageOf(s, s.endsAt) * 100;
      const ceiling = pool.ceilingOf(s.accountId, s.endsAt - 1) * 100;
      return {
        accountId: s.accountId,
        resetsAt: new Date(s.endsAt).toISOString(),
        read: round(read),
        unspent: round(Math.max(0, 100 - read)),
        unspentBelowCeiling: round(Math.max(0, ceiling - read)),
        pastCeiling: round(Math.max(0, pool.pastCeiling.get(s) ?? 0)),
      };
    });
}

export interface OffFirst {
  stretches: number;
  usd: number;
}

function usdOf(o: StretchOutcome): number {
  return o.stretch.buckets.reduce((sum, b) => sum + b[1], 0);
}

/** The work given an account other than the first in the pool's order at its start. */
export function offFirstOf(outcomes: StretchOutcome[]): OffFirst {
  const off = outcomes.filter((o) => o.offFirst);
  return { stretches: off.length, usd: round(off.reduce((sum, o) => sum + usdOf(o), 0)) };
}

export interface Report {
  /** The last call replayed: a week that reset by then reset inside the span. */
  until: number;
  stretches: number;
  usd: number;
  rewrites: Rewrites;
  /** Waits of the stretches that wait for an account, and of those that start at once. */
  waits: { waiting: Waits; atOnce: Waits; dos: Waits };
  weeks: AccountWeek[];
  /** The weeks that reset inside the span: their points unspent at reset, and every week's points past its ceiling. */
  unspentAtResets: number;
  unspentBelowCeilingAtResets: number;
  pastCeiling: number;
  offFirst: OffFirst;
}

/** The report of one run. */
export function reportOf(run: ReplayRun, pool: ReplayPool, span: { from: number; until: number }): Report {
  const o = run.outcomes;
  const weeks = weeksOf(pool, span.from, span.until);
  const reset = weeks.filter((w) => Date.parse(w.resetsAt) <= span.until);
  const sum = (list: AccountWeek[], f: (w: AccountWeek) => number) => round(list.reduce((s, w) => s + f(w), 0));
  return {
    until: span.until,
    stretches: o.length,
    usd: round(o.reduce((s, x) => s + usdOf(x), 0)),
    rewrites: rewritesOf(o),
    waits: {
      waiting: waitsOf(o.filter((x) => x.stretch.waits), run.endedAt),
      atOnce: waitsOf(o.filter((x) => !x.stretch.waits), run.endedAt),
      dos: waitsOf(o.filter((x) => x.stretch.job === "do"), run.endedAt),
    },
    weeks,
    unspentAtResets: sum(reset, (w) => w.unspent),
    unspentBelowCeilingAtResets: sum(reset, (w) => w.unspentBelowCeiling),
    pastCeiling: sum(weeks, (w) => w.pastCeiling),
    offFirst: offFirstOf(o),
  };
}

/** How a run of another pick reads against today's under the same ceilings (AFK-12490, its plan's Derived 10's bars). */
export interface Bars {
  /** Its rewrites after a window filled cost at most half of today's. */
  rewrites: boolean;
  /** A stretch that waits for an account waits at most 15 minutes longer on average, and 60 at the 95th percentile. */
  waits: boolean;
  /** Each week that reset in the span leaves at most 2 points more below its ceiling than today's; the most it left more. */
  unspent: boolean;
  unspentMost: number;
  /**
   * No account-week reads further past its ceiling than today's worst, and
   * the points past ceilings summed over every week are at most half of
   * today's (Laurence's call of 1 Dec 2026, the plan's Decided 10).
   */
  pastCeiling: boolean;
  pastCeilingMost: number;
  pastCeilingSum: number;
  /** All four. */
  met: boolean;
}

/** `run`'s bars against `today`, both under the same ceilings over the same span. */
export function barsOf(today: Report, run: Report): Bars {
  const key = (w: AccountWeek) => `${w.accountId}|${w.resetsAt}`;
  const todays = new Map(today.weeks.map((w) => [key(w), w]));
  const reset = run.weeks.filter((w) => Date.parse(w.resetsAt) <= run.until);
  const unspentMost = round(Math.max(0, ...reset.map((w) => w.unspentBelowCeiling - (todays.get(key(w))?.unspentBelowCeiling ?? 0))));
  const most = (r: Report) => round(Math.max(0, ...r.weeks.map((w) => w.pastCeiling)));
  const sum = (r: Report) => round(r.weeks.reduce((s, w) => s + w.pastCeiling, 0));
  const pastCeilingMost = most(run);
  const pastCeilingSum = sum(run);
  const a = today.waits.waiting;
  const b = run.waits.waiting;
  const bars = {
    rewrites: run.rewrites.usd <= today.rewrites.usd / 2,
    waits: b.meanMin - a.meanMin <= 15 && b.p95Min - a.p95Min <= 60,
    unspent: unspentMost <= 2,
    unspentMost,
    pastCeiling: pastCeilingMost <= most(today) && pastCeilingSum <= sum(today) / 2,
    pastCeilingMost,
    pastCeilingSum,
  };
  return { ...bars, met: bars.rewrites && bars.waits && bars.unspent && bars.pastCeiling };
}
