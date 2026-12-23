import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseAllDocuments } from "yaml";
import type { CheckArgs, SessionArgs, ToolchainBuildArgs } from "../src/lib/cells/types.ts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

/**
 * A cell whose sessions and checks share one pool (AFK-5532): sessions pack,
 * a check waits for a node in a class that evicts nobody and is then made
 * again in the landing class, a journey's replay runs on the environments'
 * pool, every pod tolerates only the pools its kind is placed on, and the
 * cell builds toolchains for the pool its sessions move to before they do.
 * Where the pools differ, everything is as before. The wait for a node here is a second and a half, so a pod
 * made again within a second was made again on the autoscaler's word.
 */

// Read at import, so set first.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
vi.stubEnv("CELL_CHECKS_POOL_WAIT_MS", "1500");
vi.stubEnv("CELL_CHECK_ROOM_GRACE_MS", "0");
const { Agent, BUILD_RESULT_MARK, buildPod, checkPod, fixedCheckRoom, fixedRoom, poolArchitectures, readConfig, recordPool, sessionSandbox, sharedPool, toolchainPlatforms } = await import("./agent.mts");
const { checkResultOf } = await import("../src/lib/cells/checks.ts");
type Kube = import("./agent.mts").Kube;

const CHECKS = { key: "afk.dev-squad.com/checks", value: "ws", arch: "amd64" };
const ENVS = { key: "afk.dev-squad.com/environments", value: "ws", spot: true };
const base = {
  CELL_NAME: "ws",
  CELL_NAMESPACE: "afk-cell-ws",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.ws.example.test",
  CELL_CLIENT_ROLE: "afk-cell-ws-client",
  CELL_CHECKS_POOL: JSON.stringify(CHECKS),
  CELL_ENV_POOL: JSON.stringify(ENVS),
};
const sessions = { memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" };
const onShared = { CELL_NODE_SELECTOR: JSON.stringify({ [CHECKS.key]: CHECKS.value }), CELL_TOLERATION: JSON.stringify({ key: CHECKS.key, value: CHECKS.value }) };
const onOwn = { CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "ws" }), CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "ws" }) };
const shared = readConfig({ ...base, ...onShared, CELL_SESSIONS: JSON.stringify(sessions) });
const sharedNext = readConfig({ ...base, ...onShared, CELL_SESSIONS: JSON.stringify(sessions), CELL_POOL_NEXT: JSON.stringify({ arch: "amd64" }) });
// A pool sized by node (AFK-1292), which can add one: a cell whose sessions' room isn't fixed (AFK-14623).
const growing = { CELL_POOL_NODE: JSON.stringify({ memory: "57Gi", most: 4 }) };
const apart = readConfig({ ...base, ...onOwn, ...growing, CELL_SESSIONS: JSON.stringify(sessions) });
// One node, sized by `sessions.memory` with a reserve and no pool, as the local sample: its sessions' room is fixed (AFK-14623).
const { CELL_CHECKS_POOL: _checksPool, ...noChecksPool } = base;
const oneNode = readConfig({ ...noChecksPool, ...onOwn, CELL_SESSIONS: JSON.stringify(sessions) });
const oneNodeWithChecksPool = readConfig({ ...base, ...onOwn, CELL_SESSIONS: JSON.stringify(sessions) });
const sessionless = readConfig({ ...base, ...onShared });
const client = { id: "c1", slug: "acme", name: "A client" };

const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
const sessionArgs: SessionArgs = {
  clientId: "c1",
  session,
  name: `s-${session}`.slice(0, 42),
  job: "do",
  product: "afk",
  runnerImage: "afk/runner:689cdc740d75",
  toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
  resources: { requests: { cpu: "250m", memory: "2048Mi" }, limits: { cpu: "2000m", memory: "2048Mi" } },
  memoryBytes: 2048 * 1024 ** 2,
  ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
} as SessionArgs;
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: 2000,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
};
const PLACED_ON_SHARED = { [CHECKS.key]: CHECKS.value, "kubernetes.io/arch": "amd64" };

describe("which cells share one pool", () => {
  it("is one that runs sessions whose checks pool names its pool's taint, and no other", () => {
    expect(sharedPool(shared)).toBe(true);
    expect(sharedPool(apart)).toBe(false);
    expect(sharedPool(sessionless)).toBe(false);
    expect(sharedPool(readConfig({ ...base, ...onShared, CELL_CHECKS_POOL: JSON.stringify({ ...CHECKS, value: "other" }), CELL_SESSIONS: JSON.stringify(sessions) }))).toBe(false);
  });
});

describe("a session's pod on a shared pool", () => {
  const spec = (cfg: typeof shared) => sessionSandbox(cfg, client, sessionArgs).spec.podTemplate.spec;

  it("prefers a node already running the cell's sessions, whichever client's", () => {
    expect(spec(shared).affinity).toEqual({
      podAffinity: {
        preferredDuringSchedulingIgnoredDuringExecution: [
          {
            weight: 100,
            podAffinityTerm: {
              labelSelector: { matchLabels: { app: "afk-session", "afk.dev-squad.com/cell": "ws" } },
              namespaceSelector: { matchLabels: { "afk.dev-squad.com/cell": "ws", "afk.dev-squad.com/purpose": "sessions" } },
              topologyKey: "kubernetes.io/hostname",
            },
          },
        ],
      },
    });
    expect(spec(shared).nodeSelector).toEqual({ [CHECKS.key]: CHECKS.value });
  });

  it("carries no affinity where the pools differ, as before", () => {
    expect(spec(apart).affinity).toBeUndefined();
  });
});

describe("a check's pod on a shared pool", () => {
  it("names the check class where asked, the landing class otherwise, and only a class at all where the cell runs sessions", () => {
    expect(checkPod(shared, client, args, { net: null, gatewayCa: null, handBack: null, keep: null, outputs: null, onPool: shared.checksPool, cls: "check" }).spec.priorityClassName).toBe("afk-cell-ws-check");
    expect(checkPod(shared, client, args, { net: null, gatewayCa: null, handBack: null, keep: null, outputs: null, onPool: shared.checksPool }).spec.priorityClassName).toBe("afk-cell-ws-landing");
    expect("priorityClassName" in checkPod(sessionless, client, args, { net: null, gatewayCa: null, handBack: null, keep: null, outputs: null, onPool: sessionless.checksPool }).spec).toBe(false);
  });

  it("runs a journey's replay on the environments' pool, and on the cell's pool where the pools differ, as before", () => {
    const replay = { ...args, record: "r".repeat(32), compose: { image: "afk/runner:689cdc740d75" } } as CheckArgs;
    expect(recordPool(shared, replay)).toEqual(shared.environmentsPool);
    expect(recordPool(shared, args).nodeSelector).toEqual({ [CHECKS.key]: CHECKS.value });
    expect(recordPool(apart, replay).nodeSelector).toEqual({ "afk.dev-squad.com/cell": "ws" });
    expect(recordPool(sessionless, replay).nodeSelector).toEqual({ [CHECKS.key]: CHECKS.value });
    const tolerations = checkPod(shared, client, replay, { net: null, gatewayCa: null, handBack: null }).spec.tolerations.map((t: any) => t.key);
    expect(tolerations).toEqual([ENVS.key, "kubernetes.azure.com/scalesetpriority"]);
  });
});

const MADE = "2026-11-08T14:00:00Z";
const PENDING = {
  metadata: { creationTimestamp: MADE },
  status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/4 nodes are available" }] },
};
const ENDED = {
  metadata: { creationTimestamp: MADE },
  spec: { nodeName: "node-1" },
  status: {
    phase: "Succeeded",
    containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed", startedAt: "2026-11-08T14:01:00Z", finishedAt: "2026-11-08T14:02:00Z" } } }],
  },
};
const REFUSED = { reason: "FailedScaleUp", message: "Node scale up in groups [aks-wkws-vmss 0->1 (max: 2)] failed: QuotaExceeded", lastTimestamp: "2026-11-08T14:00:10Z" };
// Each node group that could take the pod is at its maximum (AFK-7974).
const FULL = { reason: "NotTriggerScaleUp", message: "pod didn't trigger scale-up: 3 node(s) had untolerated taint(s), 4 max node group size reached", lastTimestamp: "2026-11-08T14:00:10Z" };
const ADDING = { reason: "TriggeredScaleUp", message: "pod triggered scale-up: [{aks-wkws-vmss 1->2 (max: 4)}]", lastTimestamp: "2026-11-08T14:00:10Z" };

/**
 * An agent on `cfg` whose first pod no node takes until it is removed, or
 * until `place` is called; a second pod ends at once. `classes` says whether
 * the cluster has the check classes, or which of them by name.
 */
function agentWith(cfg: typeof shared, events: Record<string, any>[], classes: boolean | ((name: string) => boolean) = true) {
  const made: Record<string, any>[] = [];
  let gone = false;
  let placed = false;
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") {
        made.push(body);
        gone = false;
      }
      return body;
    },
    get: async (p: string) => {
      if (p.startsWith("/apis/scheduling.k8s.io/")) {
        const name = p.split("/").pop()!;
        return (typeof classes === "function" ? classes(name) : classes) ? { metadata: { name } } : null;
      }
      if (!p.endsWith(`/pods/${args.name}`)) return null;
      return made.length > 1 || placed ? ENDED : gone ? null : PENDING;
    },
    text: async () => "",
    remove: async () => {
      gone = true;
    },
    list: async (p: string) => (p.includes("/events?") ? events : []),
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  return { agent, made, place: () => (placed = true) };
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a check waiting for a node of a shared pool", () => {
  it("is made again in the landing class, on the same pool, once the head's wait is over, and records when and why", async () => {
    const { agent, made } = agentWith(shared, []);
    const r = await agent.check(args);
    expect(made).toHaveLength(2);
    expect(made[0].spec.priorityClassName).toBe("afk-cell-ws-check");
    expect(made[1].spec.priorityClassName).toBe("afk-cell-ws-landing");
    for (const pod of made) expect(pod.spec.nodeSelector).toEqual(PLACED_ON_SHARED);
    expect(r.error).toBeNull();
    expect(r.times).toMatchObject({ pool: "checks", fellBackOn: "wait", remadeIn: "landing" });
    // The hub keeps it, through JSON.
    const kept = checkResultOf(JSON.parse(JSON.stringify(r))).times;
    expect(kept).toMatchObject({ pool: "checks", fellBackOn: "wait", remadeIn: "landing" });
    expect(kept?.fellBackAt).toBeTruthy();
  });

  it("is made again at once where the autoscaler says the pool can't grow now", async () => {
    const { agent, made } = agentWith(shared, [REFUSED]);
    const started = Date.now();
    const r = await agent.check(args);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-check", "afk-cell-ws-landing"]);
    expect(r.times).toMatchObject({ fellBackOn: "word", remadeIn: "landing", autoscaler: { reason: "FailedScaleUp" } });
  });

  it("is made again at once where the autoscaler says the pool is at its maximum, and records that word (AFK-7974)", async () => {
    const { agent, made } = agentWith(shared, [FULL]);
    const started = Date.now();
    const r = await agent.check(args);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-check", "afk-cell-ws-landing"]);
    const kept = checkResultOf(JSON.parse(JSON.stringify(r))).times;
    expect(kept).toMatchObject({ fellBackOn: "word", remadeIn: "landing", autoscaler: { reason: "NotTriggerScaleUp", message: FULL.message } });
  });

  it("waits out the head's wait where the autoscaler says it is adding a node, as before (AFK-7974)", async () => {
    const { agent, made } = agentWith(shared, [ADDING]);
    const started = Date.now();
    const r = await agent.check(args);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-check", "afk-cell-ws-landing"]);
    expect(r.times).toMatchObject({ fellBackOn: "wait", remadeIn: "landing", autoscaler: { reason: "TriggeredScaleUp" } });
  });

  it("is never made again while a landing is ahead of its own, however full the pool (AFK-7974)", async () => {
    const { agent, made, place } = agentWith(shared, [FULL]);
    const ran = agent.check({ ...args, fallBackFrom: null });
    await settle(2_000);
    expect(made).toHaveLength(1);
    place();
    const r = await ran;
    expect(made).toHaveLength(1);
    expect(r.times?.fellBackAt).toBeUndefined();
  });

  it("falls back from a full checks pool only after the wait where the pools differ, as before (AFK-7974)", async () => {
    const { agent, made } = agentWith(apart, [FULL]);
    const started = Date.now();
    const r = await agent.check(args);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(made).toHaveLength(2);
    expect(r.times).toMatchObject({ pool: "cell", fellBackOn: "wait" });
    expect(r.times?.remadeIn).toBeUndefined();
  });

  it("is never made again while a landing is ahead of its own", async () => {
    const { agent, made, place } = agentWith(shared, [REFUSED]);
    const ran = agent.check({ ...args, fallBackFrom: null });
    await settle(2_000);
    expect(made).toHaveLength(1);
    place();
    const r = await ran;
    expect(made).toHaveLength(1);
    expect(r.times?.fellBackAt).toBeUndefined();
  });

  it("waits in the landing class from the start, and is never made again, where the cluster lacks the check class", async () => {
    const { agent, made, place } = agentWith(shared, [REFUSED], false);
    const ran = agent.check(args);
    await settle(2_000);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-landing"]);
    place();
    const r = await ran;
    expect(made).toHaveLength(1);
    expect(r.times?.fellBackAt).toBeUndefined();
  });

  it("falls back to the cell's own pool where the pools differ, as before", async () => {
    const { agent, made } = agentWith(apart, [REFUSED]);
    const r = await agent.check(args);
    expect(made).toHaveLength(2);
    expect(made[0].spec.priorityClassName).toBe("afk-cell-ws-landing");
    expect(made[1].spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "ws" });
    expect(r.times).toMatchObject({ pool: "cell", fellBackOn: "word" });
    expect(r.times?.remadeIn).toBeUndefined();
  });
});

describe("a Verify ask's own check pod, which evicts no Do (AFK-14079)", () => {
  const asked = { ...args, evictsNoDo: true };

  it("waits in the check class on a shared pool, and is never made again in the landing class, however full the pool", async () => {
    const { agent, made, place } = agentWith(shared, [FULL]);
    const ran = agent.check(asked);
    await settle(2_000);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-check"]);
    place();
    const r = await ran;
    expect(made).toHaveLength(1);
    expect(r.times?.fellBackAt).toBeUndefined();
  });

  it("waits in the Do class on a shared pool where the cluster lacks the check class, and is never made again", async () => {
    const { agent, made, place } = agentWith(shared, [REFUSED], false);
    const ran = agent.check(asked);
    await settle(2_000);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-do"]);
    place();
    await ran;
    expect(made).toHaveLength(1);
  });

  it("keeps the landing class on a checks pool of its own, and falls back to the cell's pool in the Do class", async () => {
    const { agent, made } = agentWith(apart, [REFUSED]);
    const r = await agent.check(asked);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-landing", "afk-cell-ws-do"]);
    expect(made[1].spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "ws" });
    expect(r.times).toMatchObject({ pool: "cell", fellBackOn: "word" });
  });

  it("runs in the Do class on the pool of a cell that names no checks pool, as a landing's check runs in the landing class", async () => {
    const own = readConfig({ ...noChecksPool, ...onOwn, ...growing, CELL_SESSIONS: JSON.stringify(sessions) });
    const ofAsk = agentWith(own, []);
    ofAsk.place();
    await ofAsk.agent.check(asked);
    const ofLanding = agentWith(own, []);
    ofLanding.place();
    await ofLanding.agent.check(args);
    expect([...ofAsk.made, ...ofLanding.made].map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-do", "afk-cell-ws-landing"]);
  });

  it("runs in no class where the cell's fence doesn't yet let a checks namespace name the Do class, never in the landing class", async () => {
    const own = readConfig({ ...noChecksPool, ...onOwn, ...growing, CELL_SESSIONS: JSON.stringify(sessions) });
    const { agent, made, place } = agentWith(own, []);
    const create = agent["kube"].create;
    const tried: (string | undefined)[] = [];
    agent["kube"].create = async (p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") tried.push(body.spec.priorityClassName);
      if (body.kind === "Pod" && body.spec.priorityClassName === "afk-cell-ws-do") {
        throw new Error("/api/v1/namespaces/ws-acme-checks/pods: 403 pods \"afk-check-0a1b2c3d\" is forbidden: ValidatingAdmissionPolicy 'afk-cell-ws-priority' with binding 'afk-cell-ws-priority' denied request: a pod in a checks namespace of cell ws may not name PriorityClass afk-cell-ws-do");
      }
      return await create(p, body);
    };
    place();
    const r = await agent.check(asked);
    expect(tried).toEqual(["afk-cell-ws-do", undefined]);
    expect(made).toHaveLength(1);
    expect(r.error).toBeNull();
  });
});

describe("a check beside Dos whose room is fixed (AFK-14623)", () => {
  it("is a cell running sessions with a reserve and no pool sized, never one whose pool can add a node or that keeps no reserve", () => {
    expect([fixedRoom(oneNode), fixedRoom(oneNodeWithChecksPool)]).toEqual([true, true]);
    expect([fixedRoom(apart), fixedRoom(sessionless)]).toEqual([false, false]);
    expect(fixedRoom(readConfig({ ...noChecksPool, ...onOwn, CELL_SESSIONS: JSON.stringify({ ...sessions, reserve: "0Mi" }) }))).toBe(false);
  });

  // A fence from before AFK-14862 makes the check class there but not the fixed-room one.
  const checkOnly = (name: string) => !name.endsWith("-fixed-check");

  it("waits in the fixed-room check class, which no conversation preempts, and is never made again, however full the node (AFK-14862)", async () => {
    const { agent, made, place } = agentWith(oneNode, [FULL]);
    const ran = agent.check(args);
    await settle(2_000);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-fixed-check"]);
    place();
    const r = await ran;
    expect({ made: made.length, error: r.error }).toEqual({ made: 1, error: null });
  });

  it("waits in the check class, and is never made again in the landing class, however full the node, where the fence doesn't make the fixed-room check class yet", async () => {
    const { agent, made, place } = agentWith(oneNode, [FULL], checkOnly);
    const ran = agent.check(args);
    await settle(2_000);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-check"]);
    expect(made[0].spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "ws" });
    place();
    const r = await ran;
    expect({ made: made.length, error: r.error, fellBackAt: r.times?.fellBackAt }).toEqual({ made: 1, error: null, fellBackAt: undefined });
  });

  it("reads the fixed-room check class only where the room is fixed and shared with no checks pool (AFK-14862)", async () => {
    const asked = async (cfg: typeof shared) => {
      const reads: string[] = [];
      const kube = { get: async (p: string) => (reads.push(p), { metadata: { name: p.split("/").pop() } }) } as unknown as Kube;
      return { there: await new Agent(cfg, kube).fixedCheckClass(), reads };
    };
    expect(await asked(oneNode)).toEqual({ there: true, reads: ["/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-ws-fixed-check"] });
    for (const cfg of [apart, shared, sessionless]) expect(await asked(cfg)).toEqual({ there: false, reads: [] });
  });

  it("puts a Verify ask's own pod in the same class", async () => {
    for (const [classes, cls] of [[true, "afk-cell-ws-fixed-check"], [checkOnly, "afk-cell-ws-check"]] as const) {
      const { agent, made, place } = agentWith(oneNode, [], classes);
      place();
      await agent.check({ ...args, evictsNoDo: true });
      expect(made.map((p) => p.spec.priorityClassName)).toEqual([cls]);
    }
  });

  it("runs in the landing class, as before, where the cluster lacks the check class, as before the fence delivery that makes it", async () => {
    const { agent, made, place } = agentWith(oneNode, [], false);
    place();
    await agent.check(args);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-landing"]);
  });

  it("keeps the landing class on a checks pool of its own, and falls back to the cell's pool in the fixed-room check class", async () => {
    const { agent, made } = agentWith(oneNodeWithChecksPool, [REFUSED]);
    const r = await agent.check(args);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-landing", "afk-cell-ws-fixed-check"]);
    expect(made[1].spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "ws" });
    expect(r.times).toMatchObject({ pool: "cell", fellBackOn: "word" });
  });

  it("falls back to the cell's pool in the landing class where that pool can add a node, as before", async () => {
    const { agent, made } = agentWith(apart, [REFUSED]);
    await agent.check(args);
    expect(made.map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-ws-landing", "afk-cell-ws-landing"]);
  });
});

describe("toolchains for the pool a cell's sessions move to", () => {
  const node = (arch: string, labels: Record<string, string>) => ({ metadata: { labels }, status: { nodeInfo: { architecture: arch } } });
  const system = node("arm64", { "kubernetes.azure.com/mode": "system" });

  it("reads a shared pool scaled to zero as its checks pool's architecture, never the system nodes'", () => {
    expect(poolArchitectures([system], shared)).toEqual(["amd64"]);
    expect(poolArchitectures([system, node("amd64", { [CHECKS.key]: CHECKS.value })], shared)).toEqual(["amd64"]);
    expect(poolArchitectures([system], apart)).toEqual(["arm64"]);
  });

  it("builds for its own pool's platform first, then the next pool's, and for its own alone where it names none", () => {
    expect(toolchainPlatforms(["arm64"], { arch: "amd64" })).toBe("linux/arm64,linux/amd64");
    expect(toolchainPlatforms(["amd64"], { arch: "amd64" })).toBe("linux/amd64");
    expect(toolchainPlatforms(["arm64"], null)).toBe("linux/arm64");
    const build: ToolchainBuildArgs = { clientId: "c1", product: "fixture", sha: "0123456789abcdef0123456789abcdef01234567", tree: "abcdefghijklmnop1234", config: ".devcontainer/devcontainer.json", builderImage: "afk/builder:62c0eabcb005" };
    const env = (p: string) => Object.fromEntries(buildPod(shared, client, build, { name: "afk-build-abc123", secret: "afk-build-abc123", platform: p }).spec.containers[0].env.map((e: any) => [e.name, e.value]));
    expect(env("linux/arm64,linux/amd64").AFK_PLATFORM).toBe("linux/arm64,linux/amd64");
    expect(() => env("linux/arm64,linux/s390x")).toThrow(/not a platform/);
  });

  it("reports the next pool's architecture beside its own, and builds every toolchain for both, saying which", async () => {
    const pods = new Map<string, Record<string, any>>();
    const kube = {
      list: async (p: string) => (p === "/api/v1/nodes" ? [system, node("arm64", { [CHECKS.key]: CHECKS.value })] : []),
      get: async (p: string) => pods.get(p.split("/").pop()!) ?? null,
      create: async (_p: string, body: Record<string, any>) => {
        if (body.kind === "Pod") pods.set(body.metadata.name, { ...body, status: { phase: "Succeeded" } });
        return body;
      },
      remove: async () => {},
      text: async () => `${BUILD_RESULT_MARK}${Buffer.from(JSON.stringify({ digest: `sha256:${"a".repeat(64)}` })).toString("base64")}\n`,
    } as unknown as Kube;
    const agent = new Agent(sharedNext, kube);
    agent.served.set(client.id, client);
    expect(await agent.nodeArchitectures(true)).toEqual(["amd64", "arm64"]);
    expect(await agent.nodeArchitectures()).toEqual(["arm64"]);
    (agent as any).withBuildKit = async (_w: unknown, f: () => Promise<unknown>) => f();
    (agent as any).pinAfk = async (i: string) => i;
    const build: ToolchainBuildArgs = { clientId: "c1", product: "fixture", sha: "0123456789abcdef0123456789abcdef01234567", tree: "abcdefghijklmnop1234", config: ".devcontainer/devcontainer.json", builderImage: "afk/builder:62c0eabcb005" };
    const r = await agent.buildToolchain(build);
    const made = [...pods.values()][0];
    expect(made.spec.containers[0].env.find((e: any) => e.name === "AFK_PLATFORM").value).toBe("linux/arm64,linux/amd64");
    expect(r.platforms).toEqual(["arm64", "amd64"]);
  });
});

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart on a shared pool", () => {
  const render = (values: string, part: "fence" | "cell") => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-ws", "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`]);
      return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const common = `name: ws
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.ws.example.test }
environments: { pool: { key: afk.dev-squad.com/environments, value: ws, spot: true } }
evals: { runtimeClassName: kata-vm-isolation, nodeSelector: { afk.dev-squad.com/evals: ws }, toleration: { key: afk.dev-squad.com/evals, value: ws } }
checks: { pool: { key: afk.dev-squad.com/checks, value: ws, arch: amd64 } }
`;
  const sharedValues = `${common}sessions: { memory: 9Gi }
pool: { nodeSelector: { afk.dev-squad.com/checks: ws }, toleration: { key: afk.dev-squad.com/checks, value: ws }, next: { arch: amd64 } }
`;
  const apartValues = `${common}sessions: { memory: "" }
pool: { nodeSelector: { afk.dev-squad.com/cell: ws }, toleration: { key: afk.dev-squad.com/cell, value: ws }, node: { memory: 57Gi, most: 4 } }
`;
  const named = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);

  it("makes the check class, ranked as a landing and preempting nothing, and lets the agent read it by name", () => {
    const fence = render(sharedValues, "fence");
    const check = named(fence, "PriorityClass", "afk-cell-ws-check");
    expect([check.value, check.preemptionPolicy]).toEqual([named(fence, "PriorityClass", "afk-cell-ws-landing").value, "Never"]);
    expect(check.value).toBeLessThan(named(fence, "PriorityClass", "afk-cell-ws-person").value);
    const rule = fence.flatMap((d) => (d.kind === "ClusterRole" ? d.rules : [])).find((r: any) => r.resources.includes("priorityclasses"));
    expect(rule).toEqual({ apiGroups: ["scheduling.k8s.io"], resources: ["priorityclasses"], resourceNames: ["afk-cell-ws-person", "afk-cell-ws-verdict", "afk-cell-ws-incident", "afk-cell-ws-standing", "afk-cell-ws-check", "afk-cell-ws-do-back-1", "afk-cell-ws-do-back-2", "afk-cell-ws-do-back-3"], verbs: ["get"] });
  });

  it("lets a checks namespace alone name the check class", () => {
    const policy = named(render(sharedValues, "fence"), "ValidatingAdmissionPolicy", "afk-cell-ws-priority");
    const rule = policy.spec.validations[0].expression as string;
    expect(rule).toContain('(variables.purpose == "checks" && variables.class == "afk-cell-ws-check")');
    expect(rule.match(/afk-cell-ws-check/g)).toHaveLength(1);
  });

  it("holds each kind's tolerations to the pools it is placed on, failing closed", () => {
    const fence = render(sharedValues, "fence");
    const policy = named(fence, "ValidatingAdmissionPolicy", "afk-cell-ws-tolerations");
    expect(policy.spec.failurePolicy).toBe("Fail");
    // An update is judged only where it changes the tolerations: a pod placed before the pool moved keeps its other updates.
    expect(policy.spec.matchConditions).toEqual([
      {
        name: "made-or-tolerations-changed",
        expression:
          'request.operation == "CREATE" || (has(object.spec.tolerations) ? object.spec.tolerations : []) != (has(oldObject.spec.tolerations) ? oldObject.spec.tolerations : [])',
      },
    ]);
    expect(policy.spec.matchConstraints.namespaceSelector.matchExpressions[1]).toEqual({ key: "afk.dev-squad.com/purpose", operator: "In", values: ["sessions", "checks", "builds"] });
    const allowed = policy.spec.variables.find((v: any) => v.name === "allowed").expression as string;
    expect(allowed).toContain('variables.evalPod ? ["afk.dev-squad.com/checks=ws","afk.dev-squad.com/evals=ws"] : ["afk.dev-squad.com/checks=ws"]');
    expect(allowed).toContain('variables.purpose == "checks" ? ["afk.dev-squad.com/checks=ws","afk.dev-squad.com/environments=ws","kubernetes.azure.com/scalesetpriority=spot"]');
    expect(allowed.trim().endsWith(': ["afk.dev-squad.com/checks=ws"]')).toBe(true);
    const rule = policy.spec.validations[0].expression as string;
    // A toleration with no key tolerates every taint, so it is refused; Exists is refused on any pool's key.
    expect(rule).toContain("object.spec.tolerations.all(t, has(t.key) &&");
    expect(rule).toContain('t.key.startsWith("node.kubernetes.io/")');
    expect(rule).toContain('(!has(t.operator) || t.operator == "Equal")');
    expect(named(fence, "ValidatingAdmissionPolicyBinding", "afk-cell-ws-tolerations").spec.validationActions).toEqual(["Deny"]);
  });

  it("gives the agent the next pool's architecture", () => {
    const agent = render(sharedValues, "cell").find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent");
    expect(agent.spec.template.spec.containers[0].env.find((e: any) => e.name === "CELL_POOL_NEXT")).toEqual({ name: "CELL_POOL_NEXT", value: '{"arch":"amd64"}' });
  });

  it("renders none of it where the pools differ", () => {
    const fence = render(apartValues, "fence");
    expect(named(fence, "PriorityClass", "afk-cell-ws-check")).toBeUndefined();
    expect(named(fence, "ValidatingAdmissionPolicy", "afk-cell-ws-tolerations")).toBeUndefined();
    expect(JSON.stringify(fence)).not.toContain("afk-cell-ws-check");
  });

  // The chart and the agent each decide where the check class is (AFK-14623): both read the same values.
  it("makes the check class, lets the agent read it and a checks namespace name it, exactly where the agent reads its sessions' room as fixed or its pool as shared, and the fixed-room check class where it reads the room as fixed beside no shared pool", () => {
    const oneNode = `name: ws
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.ws.example.test }
pool: { nodeSelector: { afk.dev-squad.com/cell: ws } }
`;
    const cases: [string, string, boolean][] = [
      ["one node with a reserve", `${oneNode}sessions: { memory: 6144Mi, reserve: 1536Mi }\n`, true],
      ["one node with the chart's own reserve", `${oneNode}sessions: { memory: 6144Mi }\n`, true],
      ["one node with no reserve", `${oneNode}sessions: { memory: 6144Mi, reserve: "0" }\n`, false],
      ["a pool that can add a node", apartValues, false],
      ["a pool that can add a node, beside a `sessions.memory` it gives way to", `${oneNode.replace("pool: { nodeSelector: { afk.dev-squad.com/cell: ws } }", "pool: { nodeSelector: { afk.dev-squad.com/cell: ws }, node: { memory: 57Gi, most: 4 } }")}sessions: { memory: 6144Mi, reserve: 1536Mi }\n`, false],
      // The chart's own reserve gives the shared pool's values a fixed room as well, but its checks keep their own wait there.
      ["a pool shared with checks", sharedValues, true],
    ];
    for (const [what, values, made] of cases) {
      const fence = render(values, "fence");
      const env = render(values, "cell").find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent").spec.template.spec.containers[0].env as { name: string; value?: string }[];
      const cfg = readConfig({ ...Object.fromEntries(env.filter((e) => typeof e.value === "string").map((e) => [e.name, e.value!])), CELL_NAMESPACE: "afk-cell-ws" });
      const rbac = fence.flatMap((d) => (d.kind === "ClusterRole" ? d.rules : [])).find((r: any) => r.resources.includes("priorityclasses"));
      const rule = named(fence, "ValidatingAdmissionPolicy", "afk-cell-ws-priority").spec.validations[0].expression as string;
      const check = named(fence, "PriorityClass", "afk-cell-ws-check");
      const fixed = named(fence, "PriorityClass", "afk-cell-ws-fixed-check");
      const fixedMade = made && !what.startsWith("a pool shared");
      expect({
        what,
        agent: fixedRoom(cfg) || sharedPool(cfg),
        cls: check ? [check.value, check.preemptionPolicy] : null,
        read: rbac.resourceNames.includes("afk-cell-ws-check"),
        named: rule.includes('(variables.purpose == "checks" && variables.class == "afk-cell-ws-check")'),
      }).toEqual({ what, agent: made, cls: made ? [5000, "Never"] : null, read: made, named: made });
      // The fixed-room check class (AFK-14862) exactly where the agent reads the room as fixed and shared with no checks pool.
      expect({
        what,
        agent: fixedCheckRoom(cfg),
        cls: fixed ? [fixed.value, fixed.preemptionPolicy] : null,
        read: rbac.resourceNames.includes("afk-cell-ws-fixed-check"),
        named: rule.includes('(variables.purpose == "checks" && variables.class == "afk-cell-ws-fixed-check")'),
      }).toEqual({ what, agent: fixedMade, cls: fixedMade ? [15000, "Never"] : null, read: fixedMade, named: fixedMade });
    }
  });
});
