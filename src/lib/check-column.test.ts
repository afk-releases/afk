import { describe, expect, it } from "vitest";
import type { CheckRunState } from "./domain/check-runs";
import { CHECK_RUN_STATES, LOST_STATES, RAN_STATES, checkColumn, failedOrLost, type CheckColumn } from "./check-column";

/** Every state where it counts, written out (AFK-2560). */
const PLACED: Record<CheckRunState, CheckColumn> = {
  running: "running",
  passed: "passed",
  failed: "failed",
  timed_out: "lost",
  error: "lost",
  interrupted: "lost",
  skipped: "not_run",
  stopped: "not_run",
};

describe("checkColumn", () => {
  it.each(Object.entries(PLACED) as [CheckRunState, CheckColumn][])("places %s in %s", (state, column) => {
    expect(checkColumn(state)).toBe(column);
  });

  it("lists every state once", () => {
    expect([...CHECK_RUN_STATES].sort()).toEqual(Object.keys(PLACED).sort());
  });

  it("derives what a check's runs count, and what lost them, from the switch", () => {
    expect([...RAN_STATES].sort()).toEqual(["error", "failed", "interrupted", "passed", "timed_out"]);
    expect([...LOST_STATES].sort()).toEqual(["error", "interrupted", "timed_out"]);
  });

  it("calls a run failed or lost only where it ran and didn't pass", () => {
    expect(CHECK_RUN_STATES.filter(failedOrLost).sort()).toEqual(["error", "failed", "interrupted", "timed_out"]);
  });
});
