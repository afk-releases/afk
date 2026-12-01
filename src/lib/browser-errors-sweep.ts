import type { ClockSpec } from "./clock";
import { deleteBrowserErrorsBefore } from "./store/bound/browser-errors";
import { log } from "./log";

/**
 * The browser errors' retention (AFK-2872): a group last seen over 30 days
 * ago is deleted. One DELETE on `last_seen`'s index, over a table bounded by
 * 500 groups a build, so a pass holds neither the thread nor the pool.
 *
 * Hourly: retention is measured in days, and nothing is waiting on it.
 */
export const BROWSER_ERROR_RETENTION_MS = 30 * 24 * 3600_000;
export const BROWSER_ERRORS_SWEEP_MS = 60 * 60 * 1000;

/** Delete every group last seen before the retention's cutoff; returns how many. */
export async function sweepBrowserErrors(now: Date = new Date()): Promise<number> {
  return deleteBrowserErrorsBefore(new Date(now.getTime() - BROWSER_ERROR_RETENTION_MS).toISOString());
}

export const browserErrorsClock: ClockSpec = {
  name: "browser errors sweep",
  everyMs: BROWSER_ERRORS_SWEEP_MS,
  tick: async () => {
    const n = await sweepBrowserErrors();
    if (n > 0) log.info("browser-errors-sweep", `browser errors sweep: deleted ${n} group${n === 1 ? "" : "s"}`);
  },
};
