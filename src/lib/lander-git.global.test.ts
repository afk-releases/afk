import { describe, expect, it, vi } from "vitest";

/**
 * The asks kept for their confirming call are one per process (AFK-14743,
 * Verification standard 2.15): the `land` tool's route and the lander's
 * turn are separate bundles, each with its copy of `lander-git.ts`, and a
 * preview kept by one copy is read by the other. Its own file, because it
 * resets the module registry.
 */
describe("the asks kept for their confirming call, across bundles", () => {
  it("are read by a copy of the module other than the one that kept them", async () => {
    vi.resetModules();
    const route = await import("./lander-git");
    vi.resetModules();
    const turn = await import("./lander-git");
    expect(turn.keepAsk).not.toBe(route.keepAsk);
    route.keepAsk("two-copies", { kept: true }, 10);
    expect(turn.keptAsk("two-copies")).toEqual({ kept: true });
  });
});
