import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";
import { HELLO } from "../src/lib/cells/hello-fields.ts";
import { readFields } from "../src/lib/wire-read.ts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

/**
 * A cell's check pods' own pool (AFK-4739): the chart's `checks.pool` read,
 * a check's pod pinned to it, what setup keeps keyed by its architecture,
 * the fence leaving such a pod placed in a checks namespace alone, and a
 * pod no node of the pool takes running on the cell's pool instead.
 */

// Read at import, so set first: quick polls, and a short wait for the pool.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
vi.stubEnv("CELL_CHECKS_POOL_WAIT_MS", "60");
vi.stubEnv("CELL_CHECK_ROOM_GRACE_MS", "0");
const { Agent, checkPod, checkPodWaitOf, checksPoolFor, keepKey, placementPatch, readConfig, scaleWordOf, unscheduledOf } = await import("./agent.mts");
const { checkResultOf } = await import("../src/lib/cells/checks.ts");
const { unplacedOf } = await import("../src/lib/cells/check-unplaced.ts");
type Kube = import("./agent.mts").Kube;

const POOL = { key: "afk.dev-squad.com/checks", value: "sp", arch: "amd64" };
const env = {
  CELL_NAME: "sp",
  CELL_NAMESPACE: "afk-cell-sp",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.sp.example.test",
  CELL_CLIENT_ROLE: "afk-cell-sp-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "sp" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "sp" }),
};
const plain = readConfig(env);
const pooled = readConfig({ ...env, CELL_CHECKS_POOL: JSON.stringify(POOL) });
const client = { id: "c1", slug: "acme", name: "A client" };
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
const ns = (purpose: string) => ({ "afk.dev-squad.com/cell": "sp", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": purpose });
const TOLERATION = { key: "afk.dev-squad.com/checks", operator: "Equal", value: "sp", effect: "NoSchedule" };
const CELL = { "afk.dev-squad.com/cell": "sp" };
const CELL_TOLERATION = { key: "afk.dev-squad.com/cell", operator: "Equal", value: "sp", effect: "NoSchedule" };

describe("a cell's check pods' own pool (AFK-4739)", () => {
  it("reads the chart's checks.pool, and none where it names none or no architecture", () => {
    expect(plain.checksPool).toBeNull();
    expect(pooled.checksPool).toEqual({ nodeSelector: {}, toleration: { key: "afk.dev-squad.com/checks", value: "sp" }, arch: "amd64" });
    expect(readConfig({ ...env, CELL_CHECKS_POOL: JSON.stringify({ key: "afk.dev-squad.com/checks", value: "sp" }) }).checksPool).toBeNull();
    expect(readConfig({ ...env, CELL_CHECKS_POOL: "null" }).checksPool).toBeNull();
  });

  it("pins a check's pod to the pool's taint, label and architecture, and to the cell's pool without one", () => {
    const on = checkPod(pooled, client, args, { net: null, gatewayCa: null, handBack: null, keep: null, outputs: null, onPool: pooled.checksPool });
    expect(on.spec.nodeSelector).toEqual({ "afk.dev-squad.com/checks": "sp", "kubernetes.io/arch": "amd64" });
    expect(on.spec.tolerations).toEqual([TOLERATION]);
    const off = checkPod(pooled, client, args);
    expect(off.spec.nodeSelector).toEqual(CELL);
    expect(off.spec.tolerations).toEqual([CELL_TOLERATION]);
  });

  it("keys what setup keeps by the pool's architecture, and a key on the cell's pool as before", () => {
    const keep = { product: "shop", repo: "app", paths: ["node_modules"], inputs: "i".repeat(64) };
    const digest = `sha256:${"d".repeat(64)}`;
    expect(keepKey("c1", keep, digest, "amd64")).not.toBe(keepKey("c1", keep, digest));
    expect(keepKey("c1", keep, digest, "amd64")).not.toBe(keepKey("c1", keep, digest, "arm64"));
    expect(keepKey("c1", keep, digest, null)).toBe(keepKey("c1", keep, digest));
  });

  it("leaves a pod tolerating the pool placed in a checks namespace alone, and places it anywhere else", () => {
    const pod = { spec: { tolerations: [TOLERATION], nodeSelector: { "afk.dev-squad.com/checks": "sp" } } };
    expect(placementPatch(pooled, pod, ns("checks"))).toEqual([]);
    expect(placementPatch(pooled, pod, ns("workloads")).length).toBeGreaterThan(0);
    expect(placementPatch(plain, pod, ns("checks")).length).toBeGreaterThan(0);
  });

  it("reads why no node took a pod, and nothing once one has", () => {
    expect(unscheduledOf({ status: { conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/9 nodes are available" }] } })).toBe("0/9 nodes are available");
    expect(unscheduledOf({ spec: { nodeName: "n1" }, status: { conditions: [{ type: "PodScheduled", status: "True" }] } })).toBeNull();
    expect(unscheduledOf({ status: {} })).toBeNull();
  });
});

const PENDING = {
  metadata: { creationTimestamp: "2026-11-04T23:00:00Z" },
  status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/9 nodes are available: pod didn't trigger scale-up" }] },
};
const ENDED = {
  metadata: { creationTimestamp: "2026-11-04T23:05:00Z" },
  spec: { nodeName: "cell-1" },
  status: {
    phase: "Succeeded",
    containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed", startedAt: "2026-11-04T23:05:10Z", finishedAt: "2026-11-04T23:06:00Z" } } }],
  },
};

function agentWith(cfg: ReturnType<typeof readConfig>, read: (made: Record<string, any>[]) => Record<string, any> | null) {
  const made: Record<string, any>[] = [];
  const removed: string[] = [];
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") made.push(body);
      return body;
    },
    get: async (p: string) => (p.endsWith(`/pods/${args.name}`) ? read(made) : null),
    text: async () => "",
    remove: async (p: string) => {
      removed.push(p);
    },
    list: async () => [],
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  return { agent, made, removed };
}

describe("a cell's hello says whether it has a checks pool (AFK-5387)", () => {
  it("says checksPool at every hello, true with the chart's checks.pool and false without, and the hub reads it so through JSON", async () => {
    const said = async (cfg: ReturnType<typeof readConfig>) => {
      const { agent } = agentWith(cfg, () => null);
      let sent: unknown = null;
      agent["call"] = (async (_to: unknown, route: string, body: unknown) => ((sent = route === "/api/cells/agent/hello" ? body : sent), {})) as never;
      agent.nodeArchitectures = async () => ["arm64"];
      agent.readCluster = async () => null as never;
      agent.registryDisk = async () => null as never;
      await agent.hello();
      return readFields(HELLO, JSON.parse(JSON.stringify(sent))).checksPool;
    };
    expect(await said(pooled)).toBe(true);
    expect(await said(plain)).toBe(false);
    // An agent from before says nothing of it, which the hub reads as no pool.
    expect(readFields(HELLO, { name: "Old cell" }).checksPool).toBe(false);
  });
});

describe("the agent's check task on a cell with a checks pool (AFK-4739)", () => {
  it("runs a check on the pool and says so", async () => {
    const { agent, made } = agentWith(pooled, () => ({ ...ENDED, metadata: { creationTimestamp: "2026-11-04T23:00:00Z" } }));
    const r = await agent.check(args);
    expect(made).toHaveLength(1);
    expect(made[0].spec.nodeSelector).toEqual({ "afk.dev-squad.com/checks": "sp", "kubernetes.io/arch": "amd64" });
    expect(r.check).toMatchObject({ code: 0 });
    expect(r.times).toMatchObject({ podAt: "2026-11-04T23:00:00Z", pool: "checks" });
    expect(r.times?.fellBackAt).toBeUndefined();
  });

  it("says when it took the ask, before it made the pod, on a cell with a pool and one without (AFK-5295)", async () => {
    for (const cfg of [pooled, plain]) {
      const { agent } = agentWith(cfg, () => ({ ...ENDED, metadata: { creationTimestamp: "2026-11-04T23:00:00Z" } }));
      const before = Date.now();
      const r = await agent.check(args);
      const taken = Date.parse(r.times!.takenAt!);
      expect(taken).toBeGreaterThanOrEqual(before);
      expect(taken).toBeLessThanOrEqual(Date.now());
      // It reaches the hub as sent.
      expect(checkResultOf(JSON.parse(JSON.stringify(r))).times?.takenAt).toBe(r.times!.takenAt);
    }
  });

  it("runs a pod no node of the pool takes in time on the cell's pool, as a new pod of the same name, counted from the first", async () => {
    let gone = false;
    const { agent, made, removed } = agentWith(pooled, (m) => {
      if (m.length === 1) return gone ? null : PENDING;
      return ENDED;
    });
    const remove = agent["kube"].remove;
    agent["kube"].remove = async (p: string) => {
      gone = true;
      await remove(p);
    };
    const r = await agent.check(args);
    expect(made).toHaveLength(2);
    expect(made[1].metadata.name).toBe(args.name);
    expect(made[1].spec.nodeSelector).toEqual(CELL);
    expect(made[1].spec.tolerations).toEqual([CELL_TOLERATION]);
    expect(removed[0]).toBe(`/api/v1/namespaces/sp-acme-checks/pods/${args.name}`);
    expect(r.check).toMatchObject({ code: 0 });
    expect(r.error).toBeNull();
    expect(r.times).toMatchObject({ podAt: "2026-11-04T23:00:00Z", pool: "cell" });
    expect(typeof r.times?.fellBackAt).toBe("string");
  });

  it("records why it fell back: the autoscaler's newest word on its pod, as its hub was told, and the scheduler's message, which the hub keeps through JSON (AFK-5383)", async () => {
    let gone = false;
    const { agent } = agentWith(pooled, (m) => (m.length === 1 ? (gone ? null : PENDING) : ENDED));
    const remove = agent["kube"].remove;
    agent["kube"].remove = async (p: string) => {
      gone = true;
      await remove(p);
    };
    const refused = "Node scale up in groups [aks-chkacme-vmss 0->1 (max: 2)] failed: NetworkingInternalOperationError";
    const events = [
      { reason: "TriggeredScaleUp", message: "pod triggered scale-up: [{aks-chkacme-vmss 0->1 (max: 2)}]", lastTimestamp: "2026-11-04T23:00:05Z" },
      { reason: "FailedScaleUp", message: refused + " " + "x".repeat(600), lastTimestamp: "2026-11-04T23:01:00Z" },
    ];
    agent["kube"].list = (async (p: string) => (p.includes("/events?") ? events : [])) as never;
    const said: unknown[] = [];
    agent["call"] = (async (_to: unknown, route: string, body: Record<string, unknown>) => {
      if (route === "/api/cells/agent/progress" && "pod" in body) said.push(body.pod);
      return {};
    }) as never;
    const r = await agent.check(args, "task-1");
    // A refused scale-up is no node coming: room, not node.
    expect(said).toEqual(["room", "cell", "placed"]);
    expect(r.times).toMatchObject({ pool: "cell", unschedulable: PENDING.status.conditions[0].message });
    expect(r.times?.autoscaler).toEqual({ reason: "FailedScaleUp", message: (refused + " " + "x".repeat(600)).slice(0, 500), at: "2026-11-04T23:01:00.000Z" });
    // The hub's reader keeps both, from the agent's own answer through JSON.
    const kept = checkResultOf(JSON.parse(JSON.stringify(r))).times;
    expect(kept?.autoscaler).toEqual(r.times?.autoscaler);
    expect(kept?.unschedulable).toBe(r.times?.unschedulable);
    expect(kept?.fellBackAt).toBe(r.times?.fellBackAt);
  });

  it("records a NotTriggerScaleUp's message where the autoscaler added none, and no word where it said nothing (AFK-5383)", async () => {
    const run = async (events: Record<string, any>[]) => {
      let gone = false;
      const { agent } = agentWith(pooled, (m) => (m.length === 1 ? (gone ? null : PENDING) : ENDED));
      const remove = agent["kube"].remove;
      agent["kube"].remove = async (p: string) => {
        gone = true;
        await remove(p);
      };
      agent["kube"].list = (async (p: string) => (p.includes("/events?") ? events : [])) as never;
      return (await agent.check(args)).times;
    };
    const backOff = "pod didn't trigger scale-up: 1 in backoff after failed scale-up";
    expect((await run([{ reason: "NotTriggerScaleUp", message: backOff, lastTimestamp: "2026-11-04T23:00:30Z" }]))?.autoscaler).toMatchObject({ reason: "NotTriggerScaleUp", message: backOff });
    const quiet = await run([]);
    expect(quiet && "autoscaler" in quiet).toBe(false);
    expect(quiet?.unschedulable).toBe(PENDING.status.conditions[0].message);
  });

  it("gives a container naming no cpu one CPU on the pool, and the small request with no limit once its head falls back to the cell's pool (AFK-5387)", async () => {
    let gone = false;
    const { agent, made } = agentWith(pooled, (m) => (m.length === 1 ? (gone ? null : PENDING) : ENDED));
    const remove = agent["kube"].remove;
    agent["kube"].remove = async (p: string) => {
      gone = true;
      await remove(p);
    };
    await agent.check({ ...args, setup: "pnpm install", cpuMillis: null });
    expect(made).toHaveLength(2);
    const setup = (pod: Record<string, any>) => pod.spec.initContainers.find((c: any) => c.name === "setup").resources;
    const check = (pod: Record<string, any>) => pod.spec.containers.find((c: any) => c.name === "check").resources;
    const mem = String(512 * 1024 ** 2);
    expect([setup(made[0]), check(made[0])]).toEqual([0, 1].map(() => ({ requests: { cpu: "1000m", memory: mem }, limits: { cpu: "1000m", memory: mem } })));
    expect([setup(made[1]), check(made[1])]).toEqual([0, 1].map(() => ({ requests: { cpu: "250m", memory: mem }, limits: { memory: mem } })));
  });

  it("gives a check in a cell with no checks pool the small request with no limit, where a container names no cpu (AFK-5387)", async () => {
    const { agent, made } = agentWith(plain, () => ENDED);
    await agent.check({ ...args, setup: "pnpm install", cpuMillis: null });
    const mem = String(512 * 1024 ** 2);
    for (const c of [...made[0].spec.initContainers.filter((c: any) => c.name === "setup"), ...made[0].spec.containers.filter((c: any) => c.name === "check")]) {
      expect(c.resources).toEqual({ requests: { cpu: "250m", memory: mem }, limits: { memory: mem } });
    }
  });

  it("never falls back while a landing is ahead of its own, and falls back once told its landing is the head (AFK-4435)", async () => {
    let gone = false;
    const { agent, made } = agentWith(pooled, (m) => {
      if (m.length === 1) return gone ? null : PENDING;
      return ENDED;
    });
    const remove = agent["kube"].remove;
    agent["kube"].remove = async (p: string) => {
      gone = true;
      await remove(p);
    };
    const ran = agent.check({ ...args, fallBackFrom: null });
    // Well past the pool's wait (60 ms here), and past where its own deadline would end a pod no node took, it waits.
    await new Promise((r) => setTimeout(r, 400));
    expect(made).toHaveLength(1);
    expect(await agent.checkHead({ clientId: "c1", name: "afk-check-elsewhere", at: Date.now() })).toEqual({ told: false });
    const at = Date.now();
    expect(await agent.checkHead({ clientId: "c1", name: args.name, at })).toEqual({ told: true });
    const r = await ran;
    expect(made).toHaveLength(2);
    expect(made[1].spec.nodeSelector).toEqual(CELL);
    expect(Date.parse(r.times!.fellBackAt!)).toBeGreaterThanOrEqual(at + 60);
    expect(r.error).toBeNull();
  });

  it("counts a head's pod's wait for the pool from when its landing became the head, where that is after the pod was made (AFK-4435)", async () => {
    let gone = false;
    const { agent, made } = agentWith(pooled, (m) => (m.length === 1 ? (gone ? null : PENDING) : ENDED));
    const remove = agent["kube"].remove;
    agent["kube"].remove = async (p: string) => {
      gone = true;
      await remove(p);
    };
    // Its landing becomes the head a while after its pod is made: the pool's wait (60 ms here) starts then.
    const head = Date.now() + 300;
    const r = await agent.check({ ...args, fallBackFrom: head });
    expect(made).toHaveLength(2);
    expect(Date.parse(r.times!.fellBackAt!)).toBeGreaterThanOrEqual(head + 60);
  });

  it("tells its task where its pod stands as that changes: for room, then on a node (AFK-4435)", async () => {
    let polls = 0;
    const PLACED = { metadata: PENDING.metadata, spec: { nodeName: "chk-1" }, status: { phase: "Running" } };
    const { agent } = agentWith(pooled, () => (++polls < 3 ? PENDING : polls < 5 ? PLACED : ENDED));
    const said: unknown[] = [];
    agent["call"] = (async (_to: unknown, route: string, body: Record<string, unknown>) => {
      if (route === "/api/cells/agent/progress" && "pod" in body) said.push(body.pod);
      return {};
    }) as never;
    await agent.check(args, "task-1");
    // Pending with no word from the autoscaler past its grace (none here), it waits for room; then placed, said once each.
    expect(said).toEqual(["room", "placed"]);
  });

  it("answers a pod no node took by its deadline in the words the hub reads as unplaced, and one placed that never finished in others (AFK-12806)", async () => {
    const RUNNING = { metadata: PENDING.metadata, spec: { nodeName: "cell-1" }, status: { phase: "Running", conditions: [{ type: "PodScheduled", status: "True" }] } };
    const real = Date.now.bind(Date);
    for (const [pod, unplaced] of [[PENDING, true], [RUNNING, false]] as const) {
      // Past its deadline (its own plus 20 min) once its pod is made: the clock moves on three hours.
      let skew = 0;
      const now = vi.spyOn(Date, "now").mockImplementation(() => real() + skew);
      const { agent } = agentWith(plain, (made) => {
        if (made.length > 0) skew = 3 * 3600_000;
        return pod;
      });
      try {
        const r = await agent.check(args);
        expect(unplacedOf(r)).toBe(unplaced);
        if (!unplaced) expect(r.error).toBe("the check's pod never finished");
      } finally {
        now.mockRestore();
      }
    }
  });

  it("reads a pod no node took as waiting for a node or for room, by the autoscaler's newest word on it since it was made (AFK-4435)", () => {
    const made = "2026-11-05T10:00:00Z";
    const ev = (reason: string, at: string) => ({ reason, involvedObject: { kind: "Pod", name: "p" }, lastTimestamp: at });
    expect(checkPodWaitOf([], made)).toBeNull();
    expect(checkPodWaitOf([ev("TriggeredScaleUp", "2026-11-05T10:00:05Z")], made)).toBe("node");
    expect(checkPodWaitOf([ev("NotTriggerScaleUp", "2026-11-05T10:00:05Z")], made)).toBe("room");
    // A node was added for it, then the pool reached its maximum: it waits for room now.
    expect(checkPodWaitOf([ev("TriggeredScaleUp", "2026-11-05T10:00:05Z"), ev("NotTriggerScaleUp", "2026-11-05T10:01:00Z")], made)).toBe("room");
    // A word from before it was made is an earlier pod's of the same name.
    expect(checkPodWaitOf([ev("TriggeredScaleUp", "2026-11-05T09:50:00Z")], made)).toBeNull();
    expect(checkPodWaitOf([ev("FailedScheduling", "2026-11-05T10:00:05Z")], made)).toBeNull();
    // The cloud refused the node it asked for (AFK-5383): none is coming, so it waits for room.
    expect(checkPodWaitOf([ev("FailedScaleUp", "2026-11-05T10:00:05Z")], made)).toBe("room");
    expect(checkPodWaitOf([ev("TriggeredScaleUp", "2026-11-05T10:00:05Z"), ev("FailedScaleUp", "2026-11-05T10:00:40Z")], made)).toBe("room");
    // A scale-up asked again after a refusal is a node coming again.
    expect(checkPodWaitOf([ev("FailedScaleUp", "2026-11-05T10:00:40Z"), ev("TriggeredScaleUp", "2026-11-05T10:02:00Z")], made)).toBe("node");
  });

  it("reads the autoscaler's newest word on a pod whole: reason, message cut short, and when (AFK-5383)", () => {
    const made = "2026-11-05T10:00:00Z";
    expect(scaleWordOf([], made)).toBeNull();
    const word = scaleWordOf(
      [
        { reason: "TriggeredScaleUp", message: "pod triggered scale-up", lastTimestamp: "2026-11-05T10:00:05Z" },
        { reason: "FailedScheduling", message: "0/3 nodes are available", lastTimestamp: "2026-11-05T10:03:00Z" },
        { reason: "NotTriggerScaleUp", message: "y".repeat(900), eventTime: "2026-11-05T10:02:00.123456Z" },
      ],
      made,
    );
    expect(word).toEqual({ reason: "NotTriggerScaleUp", message: "y".repeat(500), at: "2026-11-05T10:02:00.123Z" });
  });

  it("keeps a journey's record run and every check of a cell with no pool on the cell's pool, saying nothing of pools", async () => {
    const { agent, made } = agentWith(plain, () => ENDED);
    const r = await agent.check(args);
    expect(made[0].spec.tolerations).toEqual([CELL_TOLERATION]);
    expect(r.times && "pool" in r.times).toBe(false);
    const held = agentWith(pooled, () => ENDED);
    await held.agent.check({ ...args, hold: true }).catch(() => null);
    for (const pod of held.made) expect(pod.spec.tolerations ?? []).not.toContainEqual(TOLERATION);
  });
});

describe("a check pod on the checks pool spreads from its client's others (AFK-13505)", () => {
  const SPREAD = {
    maxSkew: 1,
    topologyKey: "kubernetes.io/hostname",
    whenUnsatisfiable: "ScheduleAnyway",
    labelSelector: { matchLabels: { "afk.dev-squad.com/cell": "sp", "afk.dev-squad.com/task": "check" } },
  };

  it("leans away from nodes running the client's check pods, by labels the pod itself carries, and only scores", () => {
    const on = checkPod(pooled, client, args, { net: null, gatewayCa: null, handBack: null, keep: null, outputs: null, onPool: pooled.checksPool });
    expect(on.spec.topologySpreadConstraints).toEqual([SPREAD]);
    // A selector its own pod didn't match would count nothing, and spread nothing.
    expect(on.metadata.labels).toMatchObject(SPREAD.labelSelector.matchLabels);
  });

  it("leaves a pod off the checks pool unspread: a cell with none, one fallen back to the cell's pool, a held pod and a record run", async () => {
    expect(checkPod(plain, client, args).spec.topologySpreadConstraints).toBeUndefined();
    expect(checkPod(pooled, client, args).spec.topologySpreadConstraints).toBeUndefined();
    let gone = false;
    const fell = agentWith(pooled, (m) => (m.length === 1 ? (gone ? null : PENDING) : ENDED));
    const remove = fell.agent["kube"].remove;
    fell.agent["kube"].remove = async (p: string) => {
      gone = true;
      await remove(p);
    };
    await fell.agent.check(args);
    expect(fell.made.map((p) => p.spec.topologySpreadConstraints)).toEqual([[SPREAD], undefined]);
    const held = agentWith(pooled, () => ENDED);
    await held.agent.check({ ...args, hold: true }).catch(() => null);
    for (const pod of held.made) expect(pod.spec.topologySpreadConstraints).toBeUndefined();
    expect(checksPoolFor(pooled.checksPool, { record: "r".repeat(32) })).toBeNull();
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

describe.skipIf(!helm)("the cell chart's checks pool (AFK-4739)", () => {
  const render = (values: string, part: "fence" | "cell") => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      return helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-sp", "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: sp
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.sp.example.test }
sessions: { memory: 12Gi }
pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp } }
`;
  const checks = "checks: { pool: { key: afk.dev-squad.com/checks, value: sp, arch: amd64 } }\n";

  it("gives the agent the pool, and leaves its pods placed in a checks namespace alone", () => {
    expect(render(`${base}${checks}`, "cell")).toContain(
      '- { name: CELL_CHECKS_POOL, value: "{\\"arch\\":\\"amd64\\",\\"key\\":\\"afk.dev-squad.com/checks\\",\\"value\\":\\"sp\\"}" }',
    );
    const fence = render(`${base}${checks}`, "fence");
    // Decided in a variable, where the API binds namespaceObject (never in a matchCondition), and the whole patch skipped on it.
    const policy = fence.split("\n---\n").find((d) => d.includes("name: afk-cell-sp-pool\n") && d.includes("kind: MutatingAdmissionPolicy\n"))!;
    expect(policy).toMatch(/variables:\n {4}- name: onChecksPool[\s\S]*namespaceObject[\s\S]*== "checks"[\s\S]*t\.key == "afk\.dev-squad\.com\/checks"[\s\S]*mutations:/);
    expect(policy).toContain("expression: >-\n          variables.onChecksPool ? [] : ([");
    expect(policy.slice(policy.indexOf("matchConditions:"), policy.indexOf("  # A check's pod on"))).not.toContain("namespaceObject");
    // The pool isn't one of the cell's pools for any other namespace.
    expect(fence).toContain('t.key in ["afk.dev-squad.com/cell"]');
  });

  it("renders as before where no checks pool is named", () => {
    expect(render(base, "cell")).not.toContain("{ name: CELL_CHECKS_POOL");
    expect(render(base, "fence")).not.toContain("onChecksPool");
  });
});

describe("a check that names its architecture (AFK-6471)", () => {
  const node = (arch: string, labels: Record<string, string> = CELL) => ({ metadata: { labels }, status: { nodeInfo: { architecture: arch } } });
  const withNodes = (agent: InstanceType<typeof Agent>, nodes: Record<string, any>[]) => {
    agent["kube"].list = (async (p: string) => (p === "/api/v1/nodes" ? nodes : [])) as never;
  };
  const ARM = { ...CELL, "kubernetes.io/arch": "arm64" };

  it("pins its pod on the cell's pool to its architecture, and leaves a check naming none as it was", () => {
    expect(checkPod(pooled, client, { ...args, arch: "arm64" }).spec.nodeSelector).toEqual(ARM);
    expect(checkPod(pooled, client, args).spec.nodeSelector).toEqual(CELL);
    expect(() => checkPod(pooled, client, { ...args, arch: "s390x" as never })).toThrow(/no architecture/);
  });

  it("runs one naming another architecture than the checks pool's on the cell's pool from the start, pinned, its room the cell's", async () => {
    const { agent, made } = agentWith(pooled, () => ENDED);
    withNodes(agent, [node("arm64"), node("amd64", { "afk.dev-squad.com/checks": "sp" })]);
    const said: unknown[] = [];
    agent["call"] = (async (_to: unknown, route: string, body: Record<string, unknown>) => {
      if (route === "/api/cells/agent/progress" && "pod" in body) said.push(body.pod);
      return {};
    }) as never;
    const r = await agent.check({ ...args, arch: "arm64" }, "task-1");
    expect(made).toHaveLength(1);
    expect(made[0].spec.nodeSelector).toEqual(ARM);
    expect(made[0].spec.tolerations).toEqual([CELL_TOLERATION]);
    expect(said[0]).toBe("cell");
    expect(r.check).toMatchObject({ code: 0 });
    expect(r.times).toMatchObject({ pool: "cell" });
    expect(r.times?.fellBackAt).toBeUndefined();
  });

  it("runs one naming the checks pool's architecture there, and falls back to the cell's pool pinned to it", async () => {
    let gone = false;
    const { agent, made } = agentWith(pooled, (m) => (m.length === 1 ? (gone ? null : PENDING) : ENDED));
    withNodes(agent, [node("amd64")]);
    const remove = agent["kube"].remove;
    agent["kube"].remove = async (p: string) => {
      gone = true;
      await remove(p);
    };
    const r = await agent.check({ ...args, arch: "amd64" });
    expect(made).toHaveLength(2);
    expect(made[0].spec.nodeSelector).toEqual({ "afk.dev-squad.com/checks": "sp", "kubernetes.io/arch": "amd64" });
    expect(made[1].spec.nodeSelector).toEqual({ ...CELL, "kubernetes.io/arch": "amd64" });
    expect(r.times).toMatchObject({ pool: "cell" });
  });

  it("never falls back to a cell's pool with no node of its architecture: it waits for the checks pool", async () => {
    let polls = 0;
    // Pending for some 30 polls of 10 ms, past the 60 ms wait for the pool, then placed and ended.
    const { agent, made } = agentWith(pooled, () => (++polls < 30 ? PENDING : ENDED));
    withNodes(agent, [node("arm64")]);
    const r = await agent.check({ ...args, arch: "amd64" });
    expect(made).toHaveLength(1);
    expect(made[0].spec.nodeSelector).toEqual({ "afk.dev-squad.com/checks": "sp", "kubernetes.io/arch": "amd64" });
    expect(r.times).toMatchObject({ pool: "checks" });
    expect(r.times?.fellBackAt).toBeUndefined();
  });

  it("fails one whose architecture neither pool has, saying so, and makes no pod", async () => {
    const { agent, made } = agentWith(pooled, () => ENDED);
    withNodes(agent, [node("amd64")]);
    const r = await agent.check({ ...args, arch: "arm64" });
    expect(made).toHaveLength(0);
    expect(r.check).toBeNull();
    expect(r.error).toBe("the check names arch: arm64, and this cell has no arm64 node (its pools are amd64), so it wasn't run elsewhere");
  });

  it("runs one only the environments' pool has nodes of there, taking none of the cell's room, its times saying so (AFK-12688)", async () => {
    const ENV = { key: "afk.dev-squad.com/environments", value: "sp", spot: true, arch: "arm64" };
    const withEnv = readConfig({ ...env, CELL_CHECKS_POOL: JSON.stringify(POOL), CELL_ENV_POOL: JSON.stringify(ENV) });
    const { agent, made } = agentWith(withEnv, () => ENDED);
    withNodes(agent, [node("amd64"), node("amd64", { "afk.dev-squad.com/checks": "sp" })]);
    const said: unknown[] = [];
    agent["call"] = (async (_to: unknown, route: string, body: Record<string, unknown>) => {
      if (route === "/api/cells/agent/progress" && "pod" in body) said.push(body.pod);
      return {};
    }) as never;
    const r = await agent.check({ ...args, arch: "arm64" }, "task-1");
    expect(made).toHaveLength(1);
    expect(made[0].spec.nodeSelector).toEqual({ "afk.dev-squad.com/environments": "sp", "kubernetes.io/arch": "arm64" });
    expect(said).not.toContain("cell");
    expect(r.check).toMatchObject({ code: 0 });
    expect(r.times).toMatchObject({ pool: "environments" });
    // The hub keeps the pool as said; one from before reads only checks or cell, so this as unknown.
    expect(checkResultOf(JSON.parse(JSON.stringify(r))).times?.pool).toBe("environments");
  });

  it("fails one on a cell with no checks pool whose pool lacks its architecture, and runs one whose pool has it, pinned", async () => {
    const lacks = agentWith(plain, () => ENDED);
    withNodes(lacks.agent, [node("amd64")]);
    expect((await lacks.agent.check({ ...args, arch: "arm64" })).error).toMatch(/has no arm64 node/);
    const has = agentWith(plain, () => ENDED);
    withNodes(has.agent, [node("arm64")]);
    expect((await has.agent.check({ ...args, arch: "arm64" })).check).toMatchObject({ code: 0 });
    expect(has.made[0].spec.nodeSelector).toEqual(ARM);
  });
});
