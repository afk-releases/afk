/**
 * One run of a pool backtest (AFK-12489): a dataset, a pick and the
 * ceilings it holds, replayed and reported.
 */
import { WEEK_MS } from "../limit-share";
import { meterStretchesOf, stretchesOf, type Dataset } from "./data";
import { ReplayPool, type Ceilings } from "./pool";
import { Replay, todaysPick, type ReplayPick } from "./replay";
import { reportOf, type Report } from "./report";
import { segmentsFrom } from "./windows";

/** How long past the last call a run goes on, so a stretch held back can still finish. */
const GRACE_MS = 24 * 3_600_000;

export interface BacktestOptions {
  ceilings: Ceilings;
  /** Today's pick unless named. */
  pick?: ReplayPick;
}

/** Replay every stretch of `data` and report it. */
export function backtest(data: Dataset, opts: BacktestOptions): Report {
  const stretches = stretchesOf(data);
  if (stretches.length === 0) throw new Error("the dataset holds no calls");
  const from = stretches[0].startAt;
  const until = Math.max(...stretches.map((s) => s.buckets[s.buckets.length - 1][0]));
  const pool = new ReplayPool(data.accounts, data.pool, segmentsFrom(data, from, until + WEEK_MS), opts.ceilings);
  const run = new Replay(pool, stretches, opts.pick ?? todaysPick, meterStretchesOf(stretches)).run(until + GRACE_MS);
  return reportOf(run, pool, { from, until });
}
