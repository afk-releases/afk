import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * Where a check ran and what pressed on it (AFK-4595): the node and runtime
 * its pod ran under, the pressure its container read before and after the
 * product's command, run for real under `sh`, and what else of its client's
 * the node held, through JSON to the hub's reader.
 */

// Read at import, so set first: quick polls.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
const { Agent, checkPod, pressureOf, readConfig, timesOf, withPressure, PRESSURE_MARK } = await import("./agent.mts");
const { checkResultOf } = await import("../src/lib/cells/checks.ts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
};

/** The check container's command run for real under this machine's `sh`, the product's command in its place. */
function run(command: string[], product: string): { code: number | null; out: string } {
  const argv = [...command.slice(1)];
  argv[argv.indexOf("check") + 1] = product;
  const r = spawnSync(command[0], argv, { cwd: tmpdir(), encoding: "utf8" });
  return { code: r.status, out: r.stdout };
}

const LINE = (k: number, c: number, t: number, avg = "1.50") =>
  `k.cpu=some avg10=${avg} avg60=0.00 avg300=0.00 total=${k};k.memory=some avg10=0.00 avg60=0.00 avg300=0.00 total=10;c.cpu=some avg10=${avg} avg60=0.00 avg300=0.00 total=${c};t=throttled_usec ${t};`;

describe("a check's command between two reads of the pressure (AFK-4595)", () => {
  const plain = checkPod(cfg, client, args).spec.containers[0].command as string[];
  const coded = checkPod(cfg, client, { ...args, handsBack: true }, { net: null, gatewayCa: null, handBack: "h".repeat(32) }).spec.containers[0].command as string[];

  it("passes the product's command as an argument in both shapes, never in the wrapper's line", () => {
    for (const c of [plain, coded]) {
      expect(c.slice(0, 2)).toEqual(["sh", "-c"]);
      expect(c.slice(3)).toEqual(["check", "pnpm test"]);
      expect(c[2]).toContain('sh -c "$1"; code=$?;');
      expect(c[2]).not.toContain("pnpm test");
    }
    expect(coded[2]).toContain("/afk-hand-back/code.tmp");
  });

  it("exits with the command's own code, leaves its exit, set -e and traps acting as ever, and ends its output with one line the agent strips", () => {
    const failed = run(plain, "echo one; exit 3");
    expect(failed.code).toBe(3);
    expect(pressureOf(failed.out, null).output).toBe("one\n");
    const trapped = run(plain, "set -e; trap 'echo trapped' EXIT; false; echo never");
    expect(trapped.code).toBe(1);
    expect(pressureOf(trapped.out, null).output).toBe("trapped\n");
    // Output with no newline of its own keeps exactly what it said.
    expect(pressureOf(run(plain, "printf partial").out, null).output).toBe("partial");
    const passed = run(plain, "echo ok");
    expect(passed.code).toBe(0);
    expect(passed.out.trimEnd().split("\n").at(-1)).toMatch(/^\[afk\] check-pressure /);
  });

  it.runIf(existsSync("/proc/pressure/cpu"))("reads this kernel's pressure and its cgroup's for real", () => {
    const { pressure } = pressureOf(run(plain, "echo ok").out, null);
    expect(pressure?.kernelOf).toBe("node");
    expect(pressure?.kernel?.cpu?.someUsec).toBeGreaterThanOrEqual(0);
    expect(pressure?.kernel?.io).toBeDefined();
  });

  it("reads each some line's delta and its end's avg10, the throttling, and the kernel a sandbox gives it", () => {
    const out = `tests passed\n\n${PRESSURE_MARK}${LINE(1_000, 50, 7)}|${LINE(4_500, 80, 1_007, "12.25")}\n`;
    const { output, pressure } = pressureOf(out, null);
    expect(output).toBe("tests passed\n");
    expect(pressure).toEqual({
      kernelOf: "node",
      kernel: { cpu: { someUsec: 3_500, avg10: 12.25 }, memory: { someUsec: 0, avg10: 0 } },
      cgroup: { cpu: { someUsec: 30, avg10: 12.25 } },
      throttledUsec: 1_000,
    });
    expect(pressureOf(out, "kata-vm-isolation").pressure?.kernelOf).toBe("sandbox");
  });

  it("reads what isn't there as unknown, never zero, and only the output's own last line as the wrapper's", () => {
    // No marker: a run killed before its end, or a check from an agent before.
    expect(pressureOf("tests passed\n", null)).toEqual({ output: "tests passed\n", pressure: null });
    // A product printing the mark mid-output is the product's words.
    const mid = `${PRESSURE_MARK}${LINE(1, 1, 1)}|${LINE(2, 2, 2)}\nmore\n`;
    expect(pressureOf(mid, null)).toEqual({ output: mid, pressure: null });
    // A kernel with no pressure files reads none, and a counter that went back drops.
    expect(pressureOf(`x\n${PRESSURE_MARK}|\n`, null)).toEqual({ output: "x", pressure: null });
    expect(pressureOf(`${PRESSURE_MARK}${LINE(9, 9, 9)}|${LINE(5, 10, 9)}\n`, null).pressure).toEqual({ kernelOf: "node", kernel: { memory: { someUsec: 0, avg10: 0 } }, cgroup: { cpu: { someUsec: 1, avg10: 1.5 } }, throttledUsec: 0 });
  });
});

/** An ended check pod on node `n1`, under the default runtime. */
const ENDED = {
  metadata: { name: args.name, creationTimestamp: "2026-11-22T10:00:00Z" },
  spec: { nodeName: "aks-workshop-12345678-vmss000003" },
  status: {
    phase: "Succeeded",
    containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed", startedAt: "2026-11-22T10:00:10Z", finishedAt: "2026-11-22T10:05:00Z" } } }],
  },
};
const SAID = `ok\n\n${PRESSURE_MARK}${LINE(1_000, 50, 7)}|${LINE(4_500, 80, 1_007)}\n`;

describe("a check run's node, runtime and pressure, from the agent to the hub (AFK-4595)", () => {
  /** The result as it crosses from the agent to the hub: JSON, read by the hub's table. */
  const acrossTheWire = (times: unknown) => checkResultOf(JSON.parse(JSON.stringify({ setup: null, check: { code: 0, reason: "Completed", output: "ok" }, error: null, times }))).times;

  it("keeps every new field through JSON and the hub's reader", () => {
    const { times } = withPressure(timesOf(ENDED), SAID);
    const sent = { ...times, beside: { start: { checks: 2, sessions: 1 }, end: { checks: 0, sessions: 1 } } };
    const kept = acrossTheWire(sent);
    expect(kept).toEqual(sent);
    expect(kept).toMatchObject({ node: "aks-workshop-12345678-vmss000003", runtime: null, pressure: { kernelOf: "node", throttledUsec: 1_000 } });
    const sandboxed = withPressure(timesOf({ ...ENDED, spec: { ...ENDED.spec, runtimeClassName: "kata-vm-isolation" } }), SAID).times;
    expect(acrossTheWire(sandboxed)).toMatchObject({ runtime: "kata-vm-isolation", pressure: { kernelOf: "sandbox" } });
  });

  it("reads an older agent's silence, and what doesn't read, as unknown", () => {
    const older = acrossTheWire({ podAt: "2026-11-22T10:00:00Z", steps: [] });
    expect(older).toEqual({ podAt: "2026-11-22T10:00:00Z", steps: [] });
    const bad = acrossTheWire({
      podAt: "2026-11-22T10:00:00Z",
      steps: [],
      node: "Not A Node!",
      runtime: 7,
      pressure: { kernelOf: "vm", kernel: { cpu: { someUsec: 1, avg10: 1 } } },
      beside: { start: { checks: -1, sessions: 0 }, end: { checks: 1.5, sessions: 0 } },
    });
    expect(bad).toEqual({ podAt: "2026-11-22T10:00:00Z", steps: [] });
    const part = acrossTheWire({ podAt: "2026-11-22T10:00:00Z", steps: [], pressure: { kernelOf: "node", kernel: { cpu: { someUsec: 1, avg10: 101 }, io: { someUsec: 3, avg10: 0.5 } }, throttledUsec: "9" } });
    expect(part?.pressure).toEqual({ kernelOf: "node", kernel: { io: { someUsec: 3, avg10: 0.5 } } });
  });
});

describe("the agent's check task records its node, its pressure and its client's pods beside it (AFK-4595)", () => {
  function agentWith(list: (path: string) => Promise<Record<string, any>[]>) {
    const listed: string[] = [];
    const kube = {
      create: async (_p: string, body: Record<string, any>) => body,
      get: async (p: string) => (p.endsWith(`/pods/${args.name}`) ? ENDED : null),
      text: async (p: string) => (p.includes("container=check") ? SAID : ""),
      remove: async () => {},
      list: async (p: string) => (listed.push(p), list(p)),
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    return { agent, listed };
  }

  it("says the check's output without the wrapper's line, and the node, pressure and neighbours in its times", async () => {
    const pod = (name: string, phase = "Running") => ({ metadata: { name }, status: { phase } });
    const { agent, listed } = agentWith(async (p) =>
      p.includes("-checks/") ? [pod(args.name), pod("afk-check-other"), pod("afk-check-done", "Succeeded")] : [pod("s-1"), pod("s-2"), pod("s-3", "Failed")],
    );
    const r = await agent.check(args);
    expect(r.check).toMatchObject({ code: 0, output: "ok\n" });
    expect(r.times).toMatchObject({ node: "aks-workshop-12345678-vmss000003", runtime: null, pressure: { kernelOf: "node", kernel: { cpu: { someUsec: 3_500 } } }, beside: { end: { checks: 1, sessions: 2 } } });
    // Only its own client's namespaces, by the node's name.
    expect(listed.filter((p) => p.includes("fieldSelector=spec.nodeName"))).toEqual([
      "/api/v1/namespaces/fixture-personal-checks/pods?fieldSelector=spec.nodeName%3Daks-workshop-12345678-vmss000003",
      "/api/v1/namespaces/fixture-personal-sessions/pods?fieldSelector=spec.nodeName%3Daks-workshop-12345678-vmss000003",
    ]);
  });

  it("leaves the neighbours out where a list fails, and the check runs as ever", async () => {
    const { agent } = agentWith(async (p) => {
      if (p.includes("fieldSelector")) throw new Error("forbidden");
      return [];
    });
    const r = await agent.check(args);
    expect(r.check).toMatchObject({ code: 0 });
    expect(r.times?.beside).toBeUndefined();
    expect(r.times?.node).toBe("aks-workshop-12345678-vmss000003");
  });
});
