import { describe, expect, it } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A landing's changed paths in its check's pod (AFK-3257): fetched by the
 * `tree` container on the hub's token, read-only at /afk-changed, and named
 * by `AFK_CHANGED_PATHS` on the check's container alone. Args without the
 * token, as a hub from before or a keyed check sends, make the pod they
 * always made.
 */

const { checkPod, readConfig } = await import("./agent.mts");

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "npx vitest run",
  setup: "set -e\nnpm ci",
  setupImage: "node:24",
  env: { CI: "1", AFK_CHECK: "suite" },
  memoryBytes: 2 * 1024 ** 3,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
};
const containers = (pod: any) => Object.fromEntries([...pod.spec.initContainers, ...pod.spec.containers].map((c: any) => [c.name, c]));

describe("a landing's changed paths in its check's pod (AFK-3257)", () => {
  it("unpacks them read-only at /afk-changed and names the file to the check's container alone", () => {
    const pod = checkPod(cfg, client, { ...args, changed: "c".repeat(32) });
    const { tree, setup, check } = containers(pod);
    expect(tree.command[2]).toContain(`\nf "http://afk-cell-agent.afk-cell-fixture.svc:8082/trees/${"c".repeat(32)}?packed=gzip" /afk-changed changed\n`);
    expect(tree.volumeMounts).toContainEqual({ name: "changed", mountPath: "/afk-changed" });
    expect(pod.spec.volumes).toContainEqual({ name: "changed", emptyDir: {} });
    expect(check.volumeMounts).toContainEqual({ name: "changed", mountPath: "/afk-changed", readOnly: true });
    expect(check.env).toContainEqual({ name: "AFK_CHANGED_PATHS", value: "/afk-changed/paths" });
    // Setup, which the cell keeps by its lockfiles, is never told (AFK-4099).
    expect(setup.env.some((e: any) => e.name === "AFK_CHANGED_PATHS")).toBe(false);
    expect(setup.volumeMounts.some((m: any) => m.name === "changed")).toBe(false);
  });

  it("puts its own variable in place of one the check's env names", () => {
    const pod = checkPod(cfg, client, { ...args, env: { ...args.env, AFK_CHANGED_PATHS: "/elsewhere" }, changed: "c".repeat(32) });
    expect(containers(pod).check.env.filter((e: any) => e.name === "AFK_CHANGED_PATHS")).toEqual([{ name: "AFK_CHANGED_PATHS", value: "/afk-changed/paths" }]);
  });

  it("makes the pod it made before from args without the token", () => {
    const pod = checkPod(cfg, client, args);
    const { tree, check } = containers(pod);
    expect(tree.command[2].split("\n").filter((l: string) => !/^[ft]\(\) /.test(l))).toEqual([
      "set -e",
      `f "http://afk-cell-agent.afk-cell-fixture.svc:8082/trees/${"t".repeat(32)}?packed=gzip" /work tree`,
      "rm -f /scratch/t.tar",
      "cat /scratch/fetches >/dev/termination-log 2>/dev/null || true",
      "rm -f /scratch/fetches",
    ]);
    expect(pod.spec.volumes.map((v: any) => v.name)).toEqual(["work", "cache", "scratch"]);
    expect(check.volumeMounts.map((m: any) => m.name)).toEqual(["work", "cache"]);
    expect(check.env.map((e: any) => e.name)).toEqual(["CI", "AFK_CHECK", "AFK_CELL_ZOT"]);
  });

  it("refuses a token that isn't one", () => {
    expect(() => checkPod(cfg, client, { ...args, changed: "../x" })).toThrow("a landing's changed paths are not a token");
    expect(() => checkPod(cfg, client, { ...args, changed: null as unknown as string })).toThrow("a landing's changed paths are not a token");
  });
});
