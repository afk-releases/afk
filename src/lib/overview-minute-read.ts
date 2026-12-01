import { dayStart } from "./board-calendar";
import { log } from "./log";
import { daysReadLine, keptRangesBefore } from "./metrics-kept";
import { computeOverviewMinute, keptFinishedWindows, OVERVIEW_KEEP_MS, overviewMinute, type OverviewMinute } from "./overview-minute";
import { listAccounts } from "./store/bound/accounts";
import { accountsWithReadings, latestReadingsOf, limitWindowBounds } from "./store/bound/limit-readings";
import { doEndsBetween, doEndsOfDay, doEndsSince, doEventsBetween, doEventsOfDay, doneTodosBetween, firstDoAtFor, keptDayReads, liveDoSessionIds } from "./store/bound/measures";
import { sessionsByIds } from "./store/bound/sessions";
import { firstSpendAtOf, rollupSpend, rollupSpendIn } from "./store/bound/spend";

/**
 * Overview's minute as the live board reads it (AFK-5423): the store's reads,
 * with the finished days kept for `OVERVIEW_KEEP_MS`, so a refresh reads
 * only today's ends, events, done todos and spend afresh, all as Metrics
 * keeps them (`keptRangesBefore`, under the same keys): the Do ends and
 * events a day per statement, one at a time (`keptWeekly`, AFK-3862,
 * AFK-8511). Each account's
 * finished windows are kept the same way (`keptFinishedWindows`), so only the
 * window running now is read again. `/api/overview`
 * reads it, and the server starts it as it begins to serve, so the first
 * look after a boot finds it kept.
 */
function computeNow(): Promise<OverviewMinute> {
  const now = new Date();
  const split = dayStart(now).toISOString();
  const deps = keptRangesBefore(
    { doEndsSince, doEndsBetween, doEventsBetween, liveDoSessionIds, doneTodosBetween, rollupSpend, doEndsOfDay, doEventsOfDay },
    split,
    OVERVIEW_KEEP_MS,
    now.getTime(),
  );
  return computeOverviewMinute(
    {
      ...deps,
      firstDoAtFor,
      accountsWithReadings,
      listAccounts,
      firstSpendAtOf,
      latestReadingsOf,
      limitWindowBounds,
      rollupSpendIn: (spans, by) => keptFinishedWindows(rollupSpendIn, spans, by, now.toISOString()),
      sessionsByIds,
    },
    now.toISOString(),
  );
}

/** What Overview's read takes of the minute. */
export function liveOverviewMinute(): Promise<OverviewMinute> {
  return overviewMinute(computeNow);
}

/**
 * The minute's first computation, as the server begins to serve and off any
 * look: one a look joins rather than starts again. Logged, never thrown, and
 * settled once it ends, so Metrics' fill can follow it (AFK-3862).
 */
export function startOverviewMinute(): Promise<void> {
  return liveOverviewMinute().then(
    (m) => log.info("overview-minute", `Overview's minute was read at boot, ${m.ends.length} Do ends and ${m.done.length} done todos; ${daysReadLine(keptDayReads())}`),
    (e: unknown) => log.error("overview-minute", "Overview's minute failed at boot", e),
  );
}

