import type { ClockSpec } from "./clock";
import { log } from "./log";
import { closeUnneededRequests } from "./requests/close";
import { sweepIssues } from "./upstream/follow";

/**
 * The issue sweep (AFK-2656): every five minutes, each unmanaged product's
 * tracker connection is asked what moved among afk's issues since its last
 * look, and each linked todo follows its issue (`upstream/follow.ts`). Then
 * every open request no open work needs any more closes by itself
 * (AFK-14295), since a request waits on a team as a linked todo does.
 */
export const ISSUE_SWEEP_MS = 5 * 60_000;

export const issueClock: ClockSpec = {
  name: "issue sweep",
  everyMs: ISSUE_SWEEP_MS,
  tick: async (now) => {
    const t = await sweepIssues(now);
    const unneeded = await closeUnneededRequests();
    const said = [...Object.entries(t), ["unneeded requests", unneeded] as const].filter(([, n]) => n > 0);
    if (said.length) log.info("issue-sweep", said.map(([k, n]) => `${k} ${n}`).join(", "));
  },
};
