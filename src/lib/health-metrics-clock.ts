import type { ClockSpec } from "./clock";
import { EVERY_MS, metricsTick } from "./health-metrics";
import { currentQueueStatus } from "./ready-sweep";

/*
 * The health metrics' clock (AFK-2223), above `health-metrics.ts`: it hands
 * the sender the ready sweep's last survey, since the ready sweep reaches the
 * sender back through the held settings and the Inbox (AFK-6048).
 */

/** The sender's clock: every replica's, started before a hub's lease. A no-op tick while it is off. */
export const healthMetricsClock: ClockSpec = {
  name: "health metrics",
  everyMs: EVERY_MS,
  first: EVERY_MS,
  tick: async () => {
    const { currentRules } = await import("./redaction-rules");
    await metricsTick({ rules: await currentRules(), queue: currentQueueStatus });
  },
};
