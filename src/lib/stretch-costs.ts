/**
 * What a stretch of each job's work costs (AFK-12488), read from the
 * gateway's meter. A stretch is one session's model calls under one job
 * with no gap of an hour or more between them (`meterStretches`): a session
 * that rests an hour or more writes its context again on any account, so
 * its next stretch can start anywhere at no extra cost.
 *
 * The estimate is the mean cost of a stretch over the trailing 7 days, read
 * only from stretches that ended before the moment it is read: per job, and
 * per todo size for a Do. The mean, not the median, since what reads it sums
 * it over many sessions. A job, or a size of Do, with fewer than 20 stretches
 * in the week reads the mean of every job's stretches, and with none at all
 * there is no estimate, so a reader of it constrains nothing.
 *
 * A decider of its own, beside the meter guard's `startSpend` (one figure
 * for every Do start in a pool, in points) and the projection's per-size
 * averages (per todo, per product): see the deciders register. Read hourly
 * on the hub's leader and kept on `globalThis`; `stretchCostsAt` reads the
 * same figures at any moment, for a backtest.
 */
import type { ClockSpec } from "./clock";
import type { TodoSize } from "./domain/todos";
import { log } from "./log";
import { meterStretches } from "./store/bound/meter-stretches";
import type { MeterStretch } from "./store/meter-stretches";

const HOUR = 3_600_000;

/** A gap between two calls this long or longer ends a stretch, as `meterStretches` cuts them. */
export const STRETCH_GAP_MS = HOUR;

/** How far back the estimate reads. */
export const STRETCH_WEEK_MS = 7 * 24 * HOUR;

/** The fewest stretches a job, or a size of Do, reads its own mean from; below it, every job's mean. */
export const STRETCHES_OWN_MEAN = 20;

/** The estimates as they stood at `at`, in dollars a stretch. */
export interface StretchCosts {
  at: number;
  /** Every job's mean, null with no stretch in the week. */
  all: number | null;
  /** Each job's own mean, where it had enough stretches. */
  byJob: ReadonlyMap<string, number>;
  /** Each size of Do's own mean, where it had enough stretches. */
  doBySize: ReadonlyMap<TodoSize, number>;
  /** How many stretches it read. */
  stretches: number;
}

function add<K>(groups: Map<K, number[]>, key: K, usd: number): void {
  const group = groups.get(key);
  if (group) group.push(usd);
  else groups.set(key, [usd]);
}

function means<K>(groups: Map<K, number[]>): Map<K, number> {
  const out = new Map<K, number>();
  for (const [key, usd] of groups) if (usd.length >= STRETCHES_OWN_MEAN) out.set(key, usd.reduce((a, b) => a + b, 0) / usd.length);
  return out;
}

/**
 * The estimates at `at` from `stretches`, which must hold every stretch
 * read from at least an hour before `at` less a week: a stretch counts
 * where it started inside the week and its last call came an hour or more
 * before `at`, so it has ended. One that started in the hour before the
 * week may be the tail of an older one, and one still running has more to
 * spend, so neither counts.
 */
export function stretchCostsAt(stretches: readonly MeterStretch[], at: number): StretchCosts {
  const byJob = new Map<string, number[]>();
  const doBySize = new Map<TodoSize, number[]>();
  let sum = 0;
  let n = 0;
  for (const s of stretches) {
    if (s.startAt < at - STRETCH_WEEK_MS || s.endAt > at - STRETCH_GAP_MS) continue;
    sum += s.usd;
    n++;
    add(byJob, s.job, s.usd);
    if (s.job === "do" && s.size) add(doBySize, s.size, s.usd);
  }
  return { at, all: n > 0 ? sum / n : null, byJob: means(byJob), doBySize: means(doBySize), stretches: n };
}

/**
 * What a stretch of `job`'s work is expected to cost: a Do's by its todo's
 * size, or every Do's where it has none; null where the week had no stretch.
 */
export function stretchCostOf(costs: StretchCosts, job: string, size?: TodoSize | null): number | null {
  if (job === "do" && size) return costs.doBySize.get(size) ?? costs.all;
  return costs.byJob.get(job) ?? costs.all;
}

/** On `globalThis` (Verification standard 2.15): every bundle reads the one the leader's clock keeps. */
const kept = globalThis as unknown as { __afkStretchCostsV1?: { costs: StretchCosts | null; failing: boolean } };
const keep = (kept.__afkStretchCostsV1 ??= { costs: null, failing: false });

/** The estimates the last good read kept, null before one. */
export function keptStretchCosts(): StretchCosts | null {
  return keep.costs;
}

/** What a stretch of `job`'s work is expected to cost now, from the kept read; null before one, or with no stretch in its week. */
export function stretchCostNow(job: string, size?: TodoSize | null): number | null {
  return keep.costs ? stretchCostOf(keep.costs, job, size) : null;
}

/**
 * Read the estimates at `now` from the meter and keep them. A failed read
 * keeps the last good one, and is logged once until a read succeeds again.
 */
export async function readStretchCosts(now = Date.now(), read = meterStretches): Promise<StretchCosts | null> {
  try {
    const stretches = await read({ from: new Date(now - STRETCH_WEEK_MS - STRETCH_GAP_MS).toISOString(), to: new Date(now).toISOString() });
    keep.costs = stretchCostsAt(stretches, now);
    keep.failing = false;
  } catch (e) {
    if (!keep.failing) log.warn("stretch-costs", "✗ the meter's stretches could not be read, so the last estimates stand", e);
    keep.failing = true;
  }
  return keep.costs;
}

/** Forget the kept estimates, for a test. */
export function forgetStretchCosts(): void {
  keep.costs = null;
  keep.failing = false;
}

/** The read, hourly on the hub's leader, the first soon after it leads. */
export const stretchCostsClock: ClockSpec = {
  name: "stretch costs",
  everyMs: HOUR,
  first: 60_000,
  on: "hub",
  tick: (now) => readStretchCosts(now.getTime()),
};
