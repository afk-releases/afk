import type { ClockSpec } from "./clock";
import { deleteBrowserErrorsBefore } from "./store/bound/browser-errors";
import { deletePageWaitsBefore } from "./store/bound/page-waits";
import { log } from "./log";

/**
 * The retention of what people's browsers report:
 * - the browser errors (AFK-2872): a group last seen over 30 days ago is
 *   deleted. One DELETE on `last_seen`'s index, over a table bounded by 500
 *   groups a build;
 * - the page waits (AFK-14930): a wait recorded over 90 days ago is deleted.
 *   One DELETE on `idx_page_waits_at`, over at most an hour's waits past the
 *   cutoff once the first pass has run.
 *
 * So a pass holds neither the thread nor the pool. Hourly: retention is
 * measured in days, and nothing is waiting on it.
 */
export const BROWSER_ERROR_RETENTION_MS = 30 * 24 * 3600_000;
/**
 * 90 days, the figure AFK-14930 set: the readings of Q1 and Q2 take a week
 * (AFK-14907 reads 7 days), so a quarter keeps a long run of them to compare.
 */
export const PAGE_WAIT_RETENTION_MS = 90 * 24 * 3600_000;
export const BROWSER_ERRORS_SWEEP_MS = 60 * 60 * 1000;

/** Delete every group last seen before the retention's cutoff; returns how many. */
export async function sweepBrowserErrors(now: Date = new Date()): Promise<number> {
  return deleteBrowserErrorsBefore(new Date(now.getTime() - BROWSER_ERROR_RETENTION_MS).toISOString());
}

/** Delete every page wait recorded before the retention's cutoff; returns how many. */
export async function sweepPageWaits(now: Date = new Date()): Promise<number> {
  return deletePageWaitsBefore(new Date(now.getTime() - PAGE_WAIT_RETENTION_MS).toISOString());
}

export const browserErrorsClock: ClockSpec = {
  name: "browser errors sweep",
  everyMs: BROWSER_ERRORS_SWEEP_MS,
  tick: async () => {
    const n = await sweepBrowserErrors();
    if (n > 0) log.info("browser-errors-sweep", `browser errors sweep: deleted ${n} group${n === 1 ? "" : "s"}`);
    const w = await sweepPageWaits();
    if (w > 0) log.info("browser-errors-sweep", `browser errors sweep: deleted ${w} page wait${w === 1 ? "" : "s"}`);
  },
};
