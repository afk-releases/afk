import { describe, expect, it } from "vitest";
import { checkPod, readConfig } from "./agent.mts";
import { podDeadlineS } from "../src/lib/cells/checks.ts";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check pod's deadline (AFK-12211): the cell's agent sets it, and the hub
 * names it in the line of a run it ended, so the two are one figure.
 */

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: null,
  setupImage: "node:24",
  env: {},
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 1_800_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
};

describe("a check pod's deadline", () => {
  it("is the figure the hub names, with setup and without", () => {
    for (const a of [args, { ...args, setup: "set -e\npnpm install" }, { ...args, timeoutMs: 90_500 }]) {
      expect(checkPod(cfg, client, a).spec.activeDeadlineSeconds).toBe(podDeadlineS(a));
    }
    expect(podDeadlineS(args)).toBe(2400);
  });
});
