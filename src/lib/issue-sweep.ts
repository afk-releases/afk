import type { ClockSpec } from "./clock";
import { log } from "./log";
import { sweepIssues } from "./upstream/follow";

/**
 * The issue sweep (AFK-2656): every five minutes, each unmanaged product's
 * tracker connection is asked what moved among afk's issues since its last
 * look, and each linked todo follows its issue (`upstream/follow.ts`).
 */
export const ISSUE_SWEEP_MS = 5 * 60_000;

export const issueClock: ClockSpec = {
  name: "issue sweep",
  everyMs: ISSUE_SWEEP_MS,
  tick: async (now) => {
    const t = await sweepIssues(now);
    const said = Object.entries(t).filter(([, n]) => n > 0);
    if (said.length) log.info("issue-sweep", said.map(([k, n]) => `${k} ${n}`).join(", "));
  },
};
