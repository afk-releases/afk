import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The reset asks are one per process (AFK-10638, Verification standard
 * 2.15): the ready sweep's copy of `reset-asks-board.ts` in
 * instrumentation keeps them, and the Inbox route's copy reads them. Loading
 * it twice under `vi.resetModules` makes those two copies. Its own file,
 * because it resets the module registry.
 */

afterEach(() => {
  vi.resetModules();
});

describe("the kept reset asks, across bundles", () => {
  it("are what the sweep's copy kept, read from the route's", async () => {
    vi.resetModules();
    const sweep = await import("./reset-asks-board");
    vi.resetModules();
    const route = await import("./reset-asks-board");
    expect(route.keptResetAsks).not.toBe(sweep.keptResetAsks);
    const ask = {
      accountId: "a1",
      accountName: "ops@acme",
      holder: null,
      when: "now" as const,
      weekResetsAt: null,
      percent: 100,
      held: 1,
      until: "2026-12-10",
      holds: false,
      levels: [],
      waiting: [],
      since: "2026-11-26T10:00:00.000Z",
    };
    sweep.setKeptResetAsks([ask]);
    expect(route.keptResetAsks()).toEqual([ask]);
    sweep.setKeptResetAsks(undefined);
  });
});
