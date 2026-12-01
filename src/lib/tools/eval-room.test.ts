import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bytesOf, cpuMillisOf, readConfig } from "../../../cell-agent/agent.mts";
import { checkPod, RUN_FORWARDER } from "../../../cell-agent/templates.mts";
import { parseChecks } from "../checks";
import type { CheckArgs } from "../cells/types";
import { evalSize, EVAL_NODE_ROOM, EVAL_TOP_CONCURRENCY } from "./evals";

/*
 * AFK-10847: an eval's pod at `run_eval`'s top concurrency fits the room an
 * empty eval node leaves it, every container the cell agent's own template
 * puts in it counted as the scheduler counts them, and one more child doesn't,
 * so the top is the largest the pool holds. A container added to the eval pod
 * that takes the top past the room fails here.
 */

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
  CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  CELL_GATEWAY: "1",
  CELL_EVALS_RUNTIME_CLASS: "kata-vm-isolation",
  CELL_EVALS_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/evals": "fixture" }),
  CELL_EVALS_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/evals", value: "fixture" }),
});
const client = { id: "c1", slug: "personal", name: "Personal" };
const net = { resolver: "10.0.0.53", zot: "10.0.0.5" };
// Setup at afk's own size, as run_eval reads it from the commit's .afk/checks.yaml.
const own = parseChecks(readFileSync(path.join(__dirname, "../../../.afk/checks.yaml"), "utf8"));

/** The pod `run_eval` asks the cell for at `concurrency`, as the agent makes it. */
function evalPod(concurrency: number): Record<string, any> {
  const args: CheckArgs = {
    clientId: "c1",
    name: "afk-eval-0a1b2c3d",
    image: own.image!,
    run: "corepack pnpm exec tsx scripts/eval.ts",
    setup: "corepack pnpm install --frozen-lockfile",
    setupImage: own.image!,
    env: { NO_COLOR: "1" },
    ...evalSize(concurrency),
    setupMemoryBytes: own.memoryBytes,
    setupCpuMillis: own.cpuMillis,
    timeoutMs: 90 * 60_000,
    services: [],
    tree: "t".repeat(32),
    repos: [],
    gateway: { id: "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99", token: ["afkgw2", "s1", "c1", "p1", "eval", "acct", "1", "2", "ab"].join(".") },
    report: ".afk-eval/results/aggregate-result.json",
    eval: true,
  };
  return checkPod(cfg, client, args, { net, gatewayCa: null, handBack: "h".repeat(32) });
}

type Asks = { cpuMillis: number; memoryBytes: number };
const NONE: Asks = { cpuMillis: 0, memoryBytes: 0 };
const add = (a: Asks, b: Asks): Asks => ({ cpuMillis: a.cpuMillis + b.cpuMillis, memoryBytes: a.memoryBytes + b.memoryBytes });
const most = (a: Asks, b: Asks): Asks => ({ cpuMillis: Math.max(a.cpuMillis, b.cpuMillis), memoryBytes: Math.max(a.memoryBytes, b.memoryBytes) });
const asks = (c: Record<string, any>): Asks => ({ cpuMillis: cpuMillisOf(c.resources?.requests?.cpu), memoryBytes: c.resources?.requests?.memory ? bytesOf(String(c.resources.requests.memory)) : 0 });

/**
 * What a pod asks of its node by the scheduler's whole rule: its app
 * containers with every native sidecar, against the init phase's peak, where
 * each init container runs beside the sidecars started before it. The
 * RuntimeClass's overhead is left out, as `EVAL_NODE_ROOM` already is.
 */
function scheduled(pod: Record<string, any>): Asks {
  let sidecars = NONE;
  let init = NONE;
  for (const c of pod.spec.initContainers ?? []) {
    if (c.restartPolicy === "Always") {
      sidecars = add(sidecars, asks(c));
      init = most(init, sidecars);
    } else init = most(init, add(sidecars, asks(c)));
  }
  return most(init, add((pod.spec.containers as Record<string, any>[]).map(asks).reduce(add, NONE), sidecars));
}

const fits = (a: Asks) => a.cpuMillis <= EVAL_NODE_ROOM.cpuMillis && a.memoryBytes <= EVAL_NODE_ROOM.memoryBytes;

describe("an eval's pod on an empty eval node (AFK-10847)", () => {
  it("carries the forwarder as a native sidecar, which the count adds to the app containers", () => {
    const pod = evalPod(EVAL_TOP_CONCURRENCY);
    expect(pod.spec.initContainers.find((c: Record<string, any>) => c.name === RUN_FORWARDER.name)).toMatchObject({ restartPolicy: "Always" });
    const app = (pod.spec.containers as Record<string, any>[]).map(asks).reduce(add, NONE);
    expect(scheduled(pod).cpuMillis).toBeGreaterThan(app.cpuMillis);
  });

  it("fits the room at the top concurrency, and one more child doesn't, so the top is the largest the pool holds", () => {
    const top = scheduled(evalPod(EVAL_TOP_CONCURRENCY));
    expect(top).toEqual({ cpuMillis: 3060, memoryBytes: 7 * 1024 ** 3 + 2 * 64 * 1024 ** 2 });
    expect(fits(top)).toBe(true);
    expect(fits(scheduled(evalPod(EVAL_TOP_CONCURRENCY + 1)))).toBe(false);
    for (let j = 1; j <= EVAL_TOP_CONCURRENCY; j++) expect(fits(scheduled(evalPod(j)))).toBe(true);
  });
});
