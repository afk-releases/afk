import { afterEach, describe, expect, it, vi } from "vitest";
import type { SoakSetupWorld } from "./soak-setup";

/**
 * The board's run of afk's setup is one per process (AFK-14021,
 * Verification standard 2.15): Next loads `soak-setup.ts` once per bundle,
 * so a try one copy runs keeps every other copy's step waiting. Its own
 * file, because it resets the module registry.
 */

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const clock = await import("./soak-setup");
  vi.resetModules();
  const route = await import("./soak-setup");
  expect(route.step).not.toBe(clock.step);
  return { clock, route };
}

describe("the board's run of afk's setup, across bundles", () => {
  it("runs one try at a time, whichever copy started it", async () => {
    const { clock, route } = await twoCopies();
    let end: () => void = () => {};
    let pods = 0;
    const ended = new Promise<void>((resolve) => (end = resolve));
    const world: SoakSetupWorld = {
      cellOf: async () => ({ cellId: "cell-stg", clientId: "c-fixture" }),
      podOf: () => ({ record: { pod: "afk-cell-agent-1", restarts: 0, startedAt: "2026-12-13T03:05:00.000Z", lastEnd: null, limitBytes: 2 ** 30 }, at: Date.now() + 1 }),
      chartOf: async () => ({ running: "0.3.470", named: "0.3.470" }),
      build: async () => null,
      source: async () => ({ gitDir: "/nowhere", tree: "b".repeat(40) }),
      runPod: async () => {
        pods++;
        await ended;
        return { state: "passed", output: "[afk] linked the kept copy from its image on this node, pulled from the cell's Zot" };
      },
      publish: async () => {},
      sleep: async () => {},
    };
    const sha = `${Math.random().toString(16).slice(2, 10)}`.padEnd(40, "c");
    const first = await clock.step("release-proof", sha, world);
    await vi.waitFor(() => expect(pods).toBe(1));
    const second = await route.step("release-proof", sha, world);
    // The second copy starts no try of its own, so nothing of its is left to settle.
    expect([first.state, second.state, second.settled, pods]).toEqual(["waiting", "waiting", undefined, 1]);
    // Nor does it read the try under way as one a previous lifetime left running.
    const { getSetting } = await import("./store/bound/settings");
    expect(JSON.parse((await getSetting("soak_setup")) ?? "null")).toMatchObject({ state: "running", tries: 1 });
    end();
    await first.settled;
  });
});
