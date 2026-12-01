import { afterEach, describe, expect, it, vi } from "vitest";
import type { Todo } from "./domain/todos";
import type { ClickOp, ClickOpRun } from "./domain/click-ops";
import type { RunWorld } from "./click-op-run";

/**
 * The runs afk's server watches are one per process (AFK-10223,
 * Verification standard 2.15): Approve's route starts a run and its watch in
 * one bundle, and Stop's route, in another, must reach the same watch to
 * remove its pod. Loading the module twice under `vi.resetModules` makes
 * those two copies. Its own file, because it resets the module registry.
 */
const RUN = { id: "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f", todoId: "t1", sessionId: null, state: "starting" } as unknown as ClickOpRun;

vi.mock("./store/bound/click-op-runs", () => ({
  getClickOpRun: async () => RUN,
  updateClickOpRun: async (_id: string, patch: Partial<ClickOpRun>) => ({ ...RUN, ...patch }),
}));
// Partial, since the run's wait for room (AFK-11330) loads check-place/cell.ts, which reads the rest of it.
vi.mock("./store/bound/products", async (actual) => ({ ...(await actual<typeof import("./store/bound/products")>()), getProduct: async () => ({ id: "p1", clientId: "c1", slug: "fixture", repos: [] }) }));

afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const todo = {
  id: "t1",
  ref: "AFK-1",
  productId: "p1",
  clickOp: {
    platform: "Stand-in",
    account: "fixture-admin",
    hosts: ["copy.example.test"],
    signIn: { kind: "device_code", provider: "Stand-in" },
    run: { repo: "gates", commit: "0123456789abcdef0123456789abcdef01234567", path: "x.sh" },
  },
} as unknown as Todo & { clickOp: ClickOp };

describe("the runs afk's server watches, across bundles", () => {
  it("are reached from one copy of the module as the other started them", async () => {
    vi.stubEnv("AFK_TIER", "1");
    vi.stubEnv("AFK_URL", "https://copy.example.test");
    vi.resetModules();
    const approve = await import("./click-op-run");
    vi.resetModules();
    const stop = await import("./click-op-run");
    const stopEnds = await import("./click-op-run-ends");
    expect(stop.startRun).not.toBe(approve.startRun);
    const gate = { open: () => {} };
    const held = new Promise<void>((r) => (gate.open = r));
    const stopped: string[] = [];
    const world: RunWorld = {
      cellOf: async () => ({ id: "cell-1", name: "fixture-cell" }),
      routed: async () => {},
      token: () => "afkgw1.t",
      ask: async () => (await held, { ended: "stopped", output: "" }),
      stop: async (_cell, _client, runId) => void stopped.push(runId),
      code: async () => true,
      script: async () => ({ text: "#!/bin/sh\n" }),
      terraform: async () => ({ refused: "no root" }),
      image: () => null,
      redact: async (text) => text,
      closeDone: async () => ({ closed: true }),
      now: () => new Date(),
    };
    await approve.startRun(todo, RUN, { world });
    expect(stop.watchingRun(RUN.id)).toBe(true);
    await stopEnds.stopRun(todo, RUN, { id: "p-jo", name: "Jo Park" }, world);
    // The stop goes behind the reply (AFK-12289).
    await vi.waitFor(() => expect(stopped).toEqual([RUN.id]));
    gate.open();
    await stop.runSettled(RUN.id);
    expect(approve.watchingRun(RUN.id)).toBe(false);
  });
});
