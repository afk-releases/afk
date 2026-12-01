import { describe, expect, it, vi } from "vitest";

/** Two bundles' copies of the module (Verification standard 2.15): run_eval's says a start, and the delivery judge's reads it. */
async function twoCopies() {
  vi.resetModules();
  const a = await import("./live-evals");
  vi.resetModules();
  const b = await import("./live-evals");
  return [a, b] as const;
}

describe("the evals running now (AFK-9442)", () => {
  it("are one register for every bundle's copy, from a start to its end", async () => {
    const [tool, judge] = await twoCopies();
    expect(tool).not.toBe(judge);
    tool.liveEvalStarted("s-1", "cell-1", "2026-11-23T16:00:00.000Z");
    expect(judge.liveEvalRuns()).toEqual([{ sessionId: "s-1", cellId: "cell-1", startedAt: "2026-11-23T16:00:00.000Z" }]);
    judge.liveEvalEnded("s-1");
    expect(tool.liveEvalRuns()).toEqual([]);
  });
});
