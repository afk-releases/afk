import { pruneRunnerCalls } from "./store/bound/sessions";
import type { ClockSpec } from "./clock";

/**
 * The runner-calls sweep (AFK-718): a finished tool call's result is kept a
 * day under the id its runner retries it with, which is far longer than any
 * restart, and then forgotten. It was pruned at every tool call, a write per
 * call; hourly is plenty for a day's retention.
 */
export const RUNNER_CALLS_SWEEP_MS = 60 * 60 * 1000;

/** The sweep's clock: within seconds of boot, then hourly. */
export const runnerCallsClock: ClockSpec = {
  name: "runner-calls sweep",
  everyMs: RUNNER_CALLS_SWEEP_MS,
  tick: () => pruneRunnerCalls(),
};
