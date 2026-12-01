import { afterEach, describe, expect, it, vi } from "vitest";
import type { SoakBuildWorld } from "./soak-build";

/**
 * The board's build of its own release is one per process (AFK-12618,
 * Verification standard 2.15): Next loads `soak-build.ts` once per bundle,
 * so a try one copy runs keeps every other copy's step waiting. Its own
 * file, because it resets the module registry.
 */

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const clock = await import("./soak-build");
  vi.resetModules();
  const route = await import("./soak-build");
  expect(route.step).not.toBe(clock.step);
  return { clock, route };
}

describe("the board's build, across bundles", () => {
  it("runs one try at a time, whichever copy started it", async () => {
    const { clock, route } = await twoCopies();
    let end: () => void = () => {};
    let builds = 0;
    const ended = new Promise<void>((resolve) => (end = resolve));
    const world: SoakBuildWorld = {
      cellOf: async () => ({ cellId: "cell-stg", clientId: "c-fixture" }),
      podOf: () => ({ record: { pod: "afk-cell-agent-1", restarts: 0, startedAt: "2026-12-01T03:05:00.000Z", lastEnd: null, limitBytes: 2 ** 30 }, at: Date.now() + 1 }),
      chartOf: async () => ({ running: "0.3.431", named: "0.3.431" }),
      busy: async () => 0,
      source: async () => ({ gitDir: "/nowhere", tree: "b".repeat(40), chartYaml: "name: afk-cell\nversion: 0.3.431\n" }),
      build: async () => {
        builds++;
        await ended;
        return { images: {}, chart: null, output: "" };
      },
      sleep: async () => {},
    };
    const sha = `${Math.random().toString(16).slice(2, 10)}`.padEnd(40, "c");
    const first = await clock.step("fixture", sha, world);
    await vi.waitFor(() => expect(builds).toBe(1));
    const second = await route.step("fixture", sha, world);
    await new Promise((r) => setTimeout(r, 50));
    expect([first.state, second.state, builds]).toEqual(["waiting", "waiting", 1]);
    end();
    await first.settled;
  });
});
