import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The thread held is summed once per process (AFK-7934, Verification
 * standard 2.15): the stall log beats in instrumentation's bundle and route
 * timings read the sum from a route's. Loading `thread-held.ts` twice under
 * `vi.resetModules` makes those two copies, and what one beats the other
 * reads. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const stallLog = await import("./thread-held");
  vi.resetModules();
  const routes = await import("./thread-held");
  expect(routes.threadHeld).not.toBe(stallLog.threadHeld);
  return { stallLog, routes };
}

describe("the thread held, across bundles", () => {
  it("is read by one copy as the other beats it, late beats summed and a hold under way counted", async () => {
    const { stallLog, routes } = await twoCopies();
    stallLog.forgetThreadHeld();
    expect(routes.threadHeld(1_000)).toBeNull();
    stallLog.noteBeat(1_000, 20);
    stallLog.noteBeat(1_020, 20);
    // 300 ms late, then on time.
    stallLog.noteBeat(1_340, 20);
    stallLog.noteBeat(1_360, 20);
    expect(routes.threadHeld(1_370)).toBe(300);
    // A hold still under way: 100 ms past the beat that was due.
    expect(routes.threadHeld(1_480)).toBe(400);
    routes.forgetThreadHeld();
    expect(stallLog.threadHeld(1_480)).toBeNull();
  });
});
