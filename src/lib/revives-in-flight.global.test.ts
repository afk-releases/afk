import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The revives in flight are one per process (AFK-3979, AFK-9330, Verification
 * standard 2.15). Next loads `revives-in-flight.ts` once per bundle: the lost
 * runner's revive marks a session in the manager's copy, and the ready
 * sweep's and the peer relay's copies read it. Loading it twice under
 * `vi.resetModules` makes those two copies. Its own file, because it resets
 * the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("the revives in flight, across bundles", () => {
  it("are marked in one copy and read in another", async () => {
    vi.resetModules();
    const manager = await import("./revives-in-flight");
    vi.resetModules();
    const sweep = await import("./revives-in-flight");
    expect(sweep.isReviving).not.toBe(manager.isReviving);

    manager.markReviving("s-two-copies");
    expect(sweep.isReviving("s-two-copies")).toBe(true);
    expect(sweep.anyReviving()).toBe(true);
    sweep.unmarkReviving("s-two-copies");
    expect(manager.isReviving("s-two-copies")).toBe(false);
  });
});
