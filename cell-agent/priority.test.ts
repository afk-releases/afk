import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { Agent, checkPod, clientManifests, deliveryBuildPod, placementReview, priorityClass, readConfig, sessionClass, sessionSandbox, standingPatch, warmPool, STANDING_PRIORITY, type CheckArgs, type ClientClass, type DeliveryBuildArgs, type Kube, type SandboxArgs } from "./agent.mts";
import { sandboxStore } from "./sandbox-kube.fixture.ts";
import { checkPodClass, CLIENT_LIMITS, fixedRoom, NODE_PODS, quotaOf, sharedPool } from "./templates.mts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// Who goes first when a node runs short (AFK-2626): the cell's own parts,
// then the sessions a person waits on (AFK-4497), then other conversations,
// then landings, then Dos.

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_BUILDCTL_IMAGE: "docker.io/moby/buildkit:v0.35.2-rootless@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
};
const sessions = { memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" };
const sessionless = readConfig(env);
const kubernetes = readConfig({ ...env, CELL_SESSIONS: JSON.stringify(sessions) });
const client = { id: "c1", slug: "personal", name: "Personal" };
const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
const args: SandboxArgs = {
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
};
const order = { clientId: "c1", pool: "warm-conversation", replicas: 1, runnerImage: args.runnerImage, toolchain: args.toolchain, resources: args.resources, memoryBytes: args.memoryBytes };
const check: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "npm test",
  setup: null,
  setupImage: null,
  env: {},
  memoryBytes: 1 << 30,
  cpuMillis: null,
  setupMemoryBytes: 1 << 30,
  setupCpuMillis: null,
  timeoutMs: 600_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
} as unknown as CheckArgs;
const delivery: DeliveryBuildArgs = {
  clientId: "c1",
  product: "fixture",
  target: "stg",
  sha: "0123456789abcdef0123456789abcdef01234567",
  tree: "abcdefghijklmnop1234",
  platform: "linux/amd64",
  images: [{ name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} }],
};

describe("a pod's PriorityClass in the cell", () => {
  it("is a Do's, a Verify's as a landing, a person's where its hub says one waits, and every other job's a conversation's", () => {
    expect(sessionClass("do")).toBe("do");
    expect(sessionClass("verify")).toBe("landing");
    for (const job of ["explore", "ux", "product_manager", "research", "conversation", undefined]) expect(sessionClass(job)).toBe("conversation");
    for (const job of ["explore", "chat", "ux", "product_manager", "conversation"]) expect(sessionClass(job, { person: true })).toBe("person");
    // A Do and a Verify a person's message wakes stay a Do and a landing.
    expect(sessionClass("do", { person: true })).toBe("do");
    expect(sessionClass("verify", { person: true })).toBe("landing");
    // A Do its hub says its verdict woke takes the verdict class, and only a Do (AFK-6072).
    expect(sessionClass("do", { person: false, verdict: true })).toBe("verdict");
    expect(sessionClass("do", { person: true, verdict: true })).toBe("verdict");
    expect(sessionClass("verify", { person: false, verdict: true })).toBe("landing");
    expect(sessionClass("explore", { person: false, verdict: true })).toBe("conversation");
    expect(priorityClass(kubernetes, "verdict")).toEqual({ priorityClassName: "afk-cell-fixture-verdict" });
    expect(priorityClass(sessionless, "verdict")).toEqual({});
    // A Do on an open incident takes the incident class, above a verdict's, and only a Do (AFK-3999).
    expect(sessionClass("do", { person: false, verdict: false, preempted: 0, incident: true })).toBe("incident");
    expect(sessionClass("do", { person: true, verdict: true, preempted: 3, incident: true })).toBe("incident");
    expect(sessionClass("verify", { person: false, verdict: true, preempted: 0, incident: true })).toBe("landing");
    expect(sessionClass("explore", { person: true, verdict: false, preempted: 0, incident: true })).toBe("person");
    expect(priorityClass(kubernetes, "incident")).toEqual({ priorityClassName: "afk-cell-fixture-incident" });
    expect(priorityClass(sessionless, "incident")).toEqual({});
    expect(priorityClass(kubernetes, "do")).toEqual({ priorityClassName: "afk-cell-fixture-do" });
    expect(priorityClass(kubernetes, "person")).toEqual({ priorityClassName: "afk-cell-fixture-person" });
    expect(priorityClass(sessionless, "do")).toEqual({});
    expect(priorityClass(sessionless, "person")).toEqual({});
  });

  it("is a Do's do-back tier by how often its session was preempted, up to the third, and only a Do's (AFK-7449)", () => {
    expect(sessionClass("do", { person: false, verdict: false, preempted: 0 })).toBe("do");
    expect(sessionClass("do", { person: false, verdict: false, preempted: 1 })).toBe("do-back-1");
    expect(sessionClass("do", { person: true, verdict: false, preempted: 2 })).toBe("do-back-2");
    for (const n of [3, 4, 14]) expect(sessionClass("do", { person: false, verdict: false, preempted: n })).toBe("do-back-3");
    // A verdict's class ranks above every tier, and no other job climbs.
    expect(sessionClass("do", { person: false, verdict: true, preempted: 3 })).toBe("verdict");
    expect(sessionClass("verify", { person: false, verdict: false, preempted: 2 })).toBe("landing");
    expect(sessionClass("explore", { person: true, verdict: false, preempted: 2 })).toBe("person");
    expect(priorityClass(kubernetes, "do-back-2")).toEqual({ priorityClassName: "afk-cell-fixture-do-back-2" });
    expect(priorityClass(sessionless, "do-back-2")).toEqual({});
  });

  it("is named on each session's pod, its warm pods' and its landings'", () => {
    const pod = (cfg: typeof kubernetes, job: string, person?: boolean) => sessionSandbox(cfg, client, { ...args, job, ...(person === undefined ? {} : { person }) }).spec.podTemplate.spec;
    expect(pod(kubernetes, "do").priorityClassName).toBe("afk-cell-fixture-do");
    expect(pod(kubernetes, "verify").priorityClassName).toBe("afk-cell-fixture-landing");
    expect(pod(kubernetes, "explore").priorityClassName).toBe("afk-cell-fixture-conversation");
    // A person's exploration or chat, or a role a person's message wakes: by the hub's word alone.
    expect(pod(kubernetes, "explore", true).priorityClassName).toBe("afk-cell-fixture-person");
    expect(pod(kubernetes, "ops_manager", true).priorityClassName).toBe("afk-cell-fixture-person");
    // A role woken by its clock, a tell or a route, a pass, and a platform wake.
    for (const job of ["ops_manager", "ux", "explore", "security"]) expect(pod(kubernetes, job, false).priorityClassName).toBe("afk-cell-fixture-conversation");
    expect(pod(kubernetes, "do", true).priorityClassName).toBe("afk-cell-fixture-do");
    expect(pod(kubernetes, "verify", true).priorityClassName).toBe("afk-cell-fixture-landing");
    // A warm pod becomes a person's conversation, and a pod's class never changes.
    expect(warmPool(kubernetes, client, order).template.spec.podTemplate.spec.priorityClassName).toBe("afk-cell-fixture-person");
    // Where its cell lacks the class yet, a conversation's.
    expect(warmPool(kubernetes, client, order, null, null, false).template.spec.podTemplate.spec.priorityClassName).toBe("afk-cell-fixture-conversation");
    expect(checkPod(kubernetes, client, check).spec.priorityClassName).toBe("afk-cell-fixture-landing");
    expect(deliveryBuildPod(kubernetes, client, delivery, "afk-delivery-abc123", "afk-delivery-abc123", kubernetes.buildctlImage!).spec.priorityClassName).toBe("afk-cell-fixture-landing");
  });

  it("is named on no check or build in a cell that runs no sessions", () => {
    expect("priorityClassName" in checkPod(sessionless, client, check).spec).toBe(false);
    expect("priorityClassName" in deliveryBuildPod(sessionless, client, delivery, "afk-delivery-abc123", "afk-delivery-abc123", sessionless.buildctlImage!).spec).toBe(false);
  });
});

describe("a person's session in a cell whose fence may not have the person class yet (AFK-4497)", () => {
  const CLASS = "/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-fixture-person";
  // The cluster as the agent reads it: the class there, missing, or not readable to an agent whose fence predates its grant.
  // `absent` names classes missing even where the rest are there, as a fence from before one of them.
  const cluster = (state: { class: "there" | "missing" | "forbidden"; absent?: string[] }) => {
    // Its Sandboxes in the suite's store (AFK-7448), which patches them as the API server does.
    const store = sandboxStore();
    const sandboxes = store.sandboxes;
    const reads: string[] = [];
    const applied = new Map<string, Record<string, any>>();
    const kube: Kube = {
      ...store.kube,
      async get(p) {
        if (p.startsWith("/apis/scheduling.k8s.io/")) {
          reads.push(p);
          if (state.class === "forbidden") throw new Error(`GET ${p}: 403 Forbidden`);
          return state.class === "there" && !state.absent?.some((name) => p.endsWith(`/${name}`)) ? { metadata: { name: p.split("/").pop() }, value: 20000 } : null;
        }
        return store.kube.get(p);
      },
      async apply(p, body) {
        applied.set(p, body);
        return body;
      },
    };
    return { kube, reads, sandboxes, applied };
  };
  const agentOn = (cfg: typeof kubernetes, kube: Kube) => {
    const agent = new Agent(cfg, kube);
    agent.served.set("c1", client);
    return agent;
  };
  const talk = { ...args, job: "explore", person: true };
  const started = async (agent: Agent, sandboxes: Map<string, Record<string, any>>, a: SandboxArgs = talk) => {
    sandboxes.clear();
    await agent.startSession(a);
    return sandboxes.get(a.name)!.spec.podTemplate.spec.priorityClassName;
  };

  it("names the person class where the cluster has it", async () => {
    const { kube, sandboxes } = cluster({ class: "there" });
    expect(await started(agentOn(kubernetes, kube), sandboxes)).toBe("afk-cell-fixture-person");
  });

  it("starts it as a conversation where the class is missing, or the agent may not read it, rather than have its pod refused", async () => {
    for (const state of ["missing", "forbidden"] as const) {
      const { kube, sandboxes } = cluster({ class: state });
      expect(await started(agentOn(kubernetes, kube), sandboxes)).toBe("afk-cell-fixture-conversation");
    }
  });

  it("makes warm pods conversations until the class is there, and people's once it is", async () => {
    const state = { class: "missing" as "there" | "missing" };
    const { kube, applied } = cluster(state);
    const agent = agentOn(kubernetes, kube);
    const warmClass = () => [...applied.entries()].find(([p]) => p.includes("/sandboxtemplates/"))![1].spec.podTemplate.spec.priorityClassName;
    await agent.reconcileWarm([order]);
    expect(warmClass()).toBe("afk-cell-fixture-conversation");
    state.class = "there";
    agent.personClassAt.missed -= 60_000;
    await agent.reconcileWarm([order]);
    expect(warmClass()).toBe("afk-cell-fixture-person");
  });

  it("looks again within a minute of a miss, so a fence delivered is taken up, and keeps a found class ten minutes", async () => {
    const state = { class: "missing" as "there" | "missing" };
    const { kube, reads } = cluster(state);
    const agent = agentOn(kubernetes, kube);
    const t = 1_000_000_000;
    expect(await agent.personClass(t)).toBe(false);
    state.class = "there";
    // Not read again inside the minute.
    expect(await agent.personClass(t + 59_000)).toBe(false);
    expect(reads).toHaveLength(1);
    expect(await agent.personClass(t + 60_000)).toBe(true);
    expect(reads).toHaveLength(2);
    expect(await agent.personClass(t + 60_000 + 9 * 60_000)).toBe(true);
    expect(reads).toHaveLength(2);
    // Read again after ten minutes, and a class taken away is let go.
    state.class = "missing";
    expect(await agent.personClass(t + 60_000 + 10 * 60_000)).toBe(false);
    expect(reads).toHaveLength(3);
  });

  it("keeps a Do and a Verify in their own classes, a person's or not", async () => {
    const { kube, sandboxes } = cluster({ class: "there" });
    const agent = agentOn(kubernetes, kube);
    expect(await started(agent, sandboxes, { ...args, job: "do", person: true })).toBe("afk-cell-fixture-do");
    expect(await started(agent, sandboxes, { ...args, job: "verify", person: true })).toBe("afk-cell-fixture-landing");
    expect(await started(agent, sandboxes, { ...args, job: "explore" })).toBe("afk-cell-fixture-conversation");
  });

  // A Do back for its change Verify's verdict (AFK-6072), read as the person class is.
  it("names the verdict class on a Do its hub says its verdict woke, where the cluster has it, and on nothing else", async () => {
    const { kube, sandboxes } = cluster({ class: "there" });
    const agent = agentOn(kubernetes, kube);
    expect(await started(agent, sandboxes, { ...args, job: "do", verdict: true })).toBe("afk-cell-fixture-verdict");
    expect(await started(agent, sandboxes, { ...args, job: "do" })).toBe("afk-cell-fixture-do");
    expect(await started(agent, sandboxes, { ...args, job: "verify", verdict: true })).toBe("afk-cell-fixture-landing");
    expect(await started(agent, sandboxes, { ...args, job: "explore", verdict: true })).toBe("afk-cell-fixture-conversation");
  });

  // A Do on an open incident (AFK-3999), read as the person class is.
  it("names the incident class on an incident's Do, new, back for its verdict or preempted before, where the cluster has it, and on nothing else", async () => {
    const { kube, sandboxes } = cluster({ class: "there" });
    const agent = agentOn(kubernetes, kube);
    expect(await started(agent, sandboxes, { ...args, job: "do", incident: true, verdict: true })).toBe("afk-cell-fixture-incident");
    expect(await started(agent, sandboxes, { ...args, job: "do", incident: true, verdict: true, preempted: 2 })).toBe("afk-cell-fixture-incident");
    expect(await started(agent, sandboxes, { ...args, job: "do", incident: true })).toBe("afk-cell-fixture-incident");
    // A Do on no incident keeps the class it had.
    expect(await started(agent, sandboxes, { ...args, job: "do", verdict: true })).toBe("afk-cell-fixture-verdict");
    expect(await started(agent, sandboxes, { ...args, job: "do", preempted: 1 })).toBe("afk-cell-fixture-do-back-1");
    expect(await started(agent, sandboxes, { ...args, job: "do" })).toBe("afk-cell-fixture-do");
    // An incident's Verify stays a landing, and a conversation a conversation.
    expect(await started(agent, sandboxes, { ...args, job: "verify", incident: true, verdict: true })).toBe("afk-cell-fixture-landing");
    expect(await started(agent, sandboxes, { ...args, job: "explore", incident: true })).toBe("afk-cell-fixture-conversation");
  });

  it("starts an incident's Do in the verdict class where the incident class is missing or unreadable, so a fence not yet delivered refuses no pod", async () => {
    const { kube, sandboxes, reads } = cluster({ class: "there", absent: ["afk-cell-fixture-incident"] });
    expect(await started(agentOn(kubernetes, kube), sandboxes, { ...args, job: "do", incident: true, verdict: true })).toBe("afk-cell-fixture-verdict");
    expect(reads).toEqual(["/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-fixture-verdict", "/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-fixture-incident"]);
    for (const state of ["missing", "forbidden"] as const) {
      const { kube, sandboxes } = cluster({ class: state });
      expect(await started(agentOn(kubernetes, kube), sandboxes, { ...args, job: "do", incident: true, verdict: true })).toBe("afk-cell-fixture-do");
    }
  });

  // A Do preempted before (AFK-7449), each tier read as the person class is.
  it("names a Do's do-back tier where the cluster has it, reading that tier's class alone", async () => {
    const { kube, sandboxes, reads } = cluster({ class: "there" });
    const agent = agentOn(kubernetes, kube);
    expect(await started(agent, sandboxes, { ...args, job: "do", preempted: 1 })).toBe("afk-cell-fixture-do-back-1");
    expect(await started(agent, sandboxes, { ...args, job: "do", preempted: 7 })).toBe("afk-cell-fixture-do-back-3");
    expect(await started(agent, sandboxes, { ...args, job: "do", preempted: 0 })).toBe("afk-cell-fixture-do");
    expect(await started(agent, sandboxes, { ...args, job: "verify", preempted: 2 })).toBe("afk-cell-fixture-landing");
    expect(reads).toEqual(["/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-fixture-do-back-1", "/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-fixture-do-back-3"]);
  });

  it("starts a Do preempted before in the Do class where its tier's class is missing or unreadable, so a fence not yet delivered refuses no pod", async () => {
    for (const state of ["missing", "forbidden"] as const) {
      const { kube, sandboxes, reads } = cluster({ class: state });
      expect(await started(agentOn(kubernetes, kube), sandboxes, { ...args, job: "do", preempted: 2 })).toBe("afk-cell-fixture-do");
      expect(reads).toEqual(["/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-fixture-do-back-2"]);
    }
  });

  it("starts a Do back for its verdict in the Do class where the verdict class is missing or unreadable", async () => {
    for (const state of ["missing", "forbidden"] as const) {
      const { kube, sandboxes, reads } = cluster({ class: state });
      expect(await started(agentOn(kubernetes, kube), sandboxes, { ...args, job: "do", verdict: true })).toBe("afk-cell-fixture-do");
      expect(reads).toEqual(["/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-fixture-verdict"]);
    }
  });
});

// Each session class's value, as the fence makes them; the chart's test below holds the two the same.
const CLASS_VALUE: Record<"conversation" | "do" | "do-back-1" | "do-back-2" | "do-back-3", number> = { conversation: 10000, do: 1000, "do-back-1": 1100, "do-back-2": 1200, "do-back-3": 1300 };

/**
 * Kubernetes' choice of a preemption's victims, as kube-scheduler's default
 * preemption makes it: on each node, the fewest of its lowest pods that free
 * the room, then the node whose highest victim is lowest, then the lowest
 * sum, then the fewest victims, then the latest start among its highest
 * victims. Pods here are all one size, so one victim frees a place.
 */
function victimOf(nodes: { id: string; cls: ClientClass; started: number }[][], preemptor: number): { node: number; pod: number } | null {
  const value = (c: ClientClass) => CLASS_VALUE[c as keyof typeof CLASS_VALUE];
  let best: { node: number; pod: number; v: number; started: number } | null = null;
  nodes.forEach((pods, node) => {
    const lower = pods.map((p, i) => ({ ...p, i, v: value(p.cls) })).filter((p) => p.v < preemptor);
    if (lower.length === 0) return;
    // The pod given up on this node is its lowest, and among equals the one the reprieve leaves last: the newest.
    const v = Math.min(...lower.map((p) => p.v));
    const pick = lower.filter((p) => p.v === v).sort((a, b) => b.started - a.started)[0];
    if (!best || v < best.v || (v === best.v && pick.started > best.started)) best = { node, pod: pick.i, v, started: pick.started };
  });
  return best;
}

describe("which Do a conversation preempts in a pool full of Dos (AFK-7449)", () => {
  // Three nodes of four Dos each, all started at once but in order; then
  // conversations, one after another, each needing a place: it preempts a
  // Do, runs, and ends, and the Do comes back in a new pod in that place.
  const run = (classOf: (preempted: number) => ClientClass, conversations: number) => {
    let clock = 0;
    const counts = new Map<string, number>();
    const nodes = [0, 1, 2].map((n) => [0, 1, 2, 3].map((d) => ({ id: `do-${n}-${d}`, cls: classOf(0), started: clock++ })));
    for (const pods of nodes) for (const p of pods) counts.set(p.id, 0);
    const victims: { id: string; before: number; leastElsewhere: number }[] = [];
    for (let c = 0; c < conversations; c++) {
      const hit = victimOf(nodes, CLASS_VALUE.conversation);
      expect(hit).not.toBeNull();
      const pod = nodes[hit!.node][hit!.pod];
      const before = counts.get(pod.id)!;
      const leastElsewhere = Math.min(...[...counts].filter(([id]) => id !== pod.id).map(([, n]) => n));
      victims.push({ id: pod.id, before, leastElsewhere });
      counts.set(pod.id, before + 1);
      // Back in a new pod, the newest, in the class its count now gives.
      nodes[hit!.node][hit!.pod] = { id: pod.id, cls: classOf(before + 1), started: clock++ };
    }
    return { victims, counts };
  };

  it("never preempts a Do a second time while another Do in the pool has not been preempted at all", () => {
    const { victims } = run((n) => sessionClass("do", { person: false, verdict: false, preempted: n }), 12);
    // Twelve conversations over twelve Dos: each Do once.
    expect(new Set(victims.map((v) => v.id)).size).toBe(12);
    for (const v of victims) expect(v.before).toBeLessThanOrEqual(v.leastElsewhere);
  });

  it("spreads them so no Do is preempted more than once ahead of another until every Do has climbed the ladder", () => {
    const { victims, counts } = run((n) => sessionClass("do", { person: false, verdict: false, preempted: n }), 36);
    for (const v of victims) expect(v.before).toBeLessThanOrEqual(v.leastElsewhere);
    expect([...counts.values()].every((n) => n === 3)).toBe(true);
  });

  it("takes the same Do again and again in the one class every Do had before", () => {
    const { counts } = run(() => "do", 12);
    // Today's single class: the Do just back is the newest, so it is taken every time.
    expect(Math.max(...counts.values())).toBe(12);
  });
});

describe("a client's sessions quota", () => {
  const quotas = (cfg: typeof kubernetes) => clientManifests(cfg, client, "sessions").filter((m) => m.body.kind === "ResourceQuota").map((m) => m.body);

  it("holds only a count of pods, since a memory quota refuses a pod rather than letting it wait (AFK-2627)", () => {
    const [all, ...rest] = quotas(kubernetes);
    expect(rest).toEqual([]);
    expect(all.spec.hard).toEqual({ pods: String(NODE_PODS) });
  });

  it("holds the count of pods the cell's values name (AFK-7831)", () => {
    expect(quotas({ ...kubernetes, sessions: { ...kubernetes.sessions!, pods: 64 } })[0].spec.hard).toEqual({ pods: "64" });
  });

  it("holds the pods its pools' nodes run, as the agent read them, where the values name none and size no pool (AFK-8992)", () => {
    const hard = (nodePods: number) => clientManifests(kubernetes, client, "sessions", { nodePods }).find((m) => m.body.kind === "ResourceQuota")!.body.spec.hard;
    expect(hard(250)).toEqual({ pods: "250" });
    expect(clientManifests({ ...kubernetes, sessions: { ...kubernetes.sessions!, pods: 64 } }, client, "sessions", { nodePods: 250 }).find((m) => m.body.kind === "ResourceQuota")!.body.spec.hard).toEqual({ pods: "64" });
  });
});

describe("a client's other namespaces' quota and container defaults (AFK-8992)", () => {
  const quotaIn = (cfg: typeof kubernetes, purpose: "workloads" | "delivery" | "checks" | "builds") => clientManifests(cfg, client, purpose).find((m) => m.body.kind === "ResourceQuota")?.body.spec.hard;
  const limitsIn = (cfg: typeof kubernetes, purpose: "checks") => clientManifests(cfg, client, purpose).find((m) => m.body.kind === "LimitRange")?.body.spec.limits;
  const cell = readConfig({ ...env, CELL_CLIENT_QUOTA: JSON.stringify({ pods: "60", "requests.memory": "100Gi" }) });

  it("holds each purpose to the cell's clientQuota where its own is empty, as the chart ships them", () => {
    const shipped = readConfig({ ...env, CELL_CLIENT_QUOTA: JSON.stringify({ pods: "60", "requests.memory": "100Gi" }), CELL_CLIENT_QUOTAS: JSON.stringify({ workloads: {}, delivery: {}, checks: {}, builds: {}, environments: {} }) });
    for (const purpose of ["workloads", "delivery", "checks", "builds"] as const) expect(quotaIn(shipped, purpose)).toEqual({ pods: "60", "requests.memory": "100Gi" });
    expect(quotaOf(shipped, "environments")).toEqual({ pods: "60", "requests.memory": "100Gi" });
  });

  it("lays a purpose's own keys over the cell's clientQuota, so a key it leaves out keeps the cell's figure, pods among them", () => {
    const quota = { pods: "30", "requests.cpu": "2", "requests.memory": "10Gi" };
    const own = readConfig({ ...env, CELL_CLIENT_QUOTA: JSON.stringify(quota), CELL_CLIENT_QUOTAS: JSON.stringify({ checks: { "requests.cpu": "40" }, environments: { pods: "12" } }) });
    expect(quotaIn(own, "checks")).toEqual({ pods: "30", "requests.cpu": "40", "requests.memory": "10Gi" });
    expect(quotaIn(own, "workloads")).toEqual(quota);
    expect(quotaOf(own, "environments")).toEqual({ pods: "12", "requests.cpu": "2", "requests.memory": "10Gi" });
  });

  it("gives a container naming no resources the chart's clientLimits, or afk's where a self-upgrade's values name none", () => {
    expect(limitsIn(cell, "checks")).toEqual([{ type: "Container", ...CLIENT_LIMITS }]);
    const named = readConfig({ ...env, CELL_CLIENT_QUOTA: JSON.stringify({ pods: "30" }), CELL_CLIENT_LIMITS: JSON.stringify({ defaultRequest: { cpu: "50m", memory: "64Mi" }, default: { memory: "1Gi" } }) });
    expect(limitsIn(named, "checks")).toEqual([{ type: "Container", defaultRequest: { cpu: "50m", memory: "64Mi" }, default: { memory: "1Gi" } }]);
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

describe.skipIf(!helm)("the cell chart's priority (AFK-2626)", () => {
  const ROOT = path.join(__dirname, "..");
  const render = (values: string, part: "fence" | "cell", ...set: string[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(ROOT, "deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-local", "-f", path.join(ROOT, values), "--set", `part=${part}`, ...set.flatMap((s) => ["--set", s])]);
      return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const local = "deploy/local/cells/local/values.yaml";
  const example = "examples/azure/cells/example/values.yaml";
  const platformParts = (docs: any[]) =>
    docs.filter((d) => ["Deployment", "StatefulSet"].includes(d.kind) && ["afk-cell-agent", "zot", "afk-gateway", "afk-dns"].includes(d.metadata.name));

  it("names each purpose's quota and the containers' defaults to the agent, each purpose's empty so the cell's own clientQuota holds (AFK-8992)", () => {
    const agent = render(example, "cell").find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent");
    const envOf = (name: string) => JSON.parse(agent.spec.template.spec.containers[0].env.find((e: { name: string }) => e.name === name).value);
    expect(envOf("CELL_CLIENT_QUOTAS")).toEqual({ workloads: {}, delivery: {}, checks: {}, builds: {}, environments: {} });
    expect(envOf("CELL_CLIENT_LIMITS")).toEqual(CLIENT_LIMITS);
    const cfg = readConfig({ ...env, CELL_CLIENT_QUOTA: JSON.stringify(envOf("CELL_CLIENT_QUOTA")), CELL_CLIENT_QUOTAS: JSON.stringify(envOf("CELL_CLIENT_QUOTAS")) });
    expect(quotaOf(cfg, "checks")).toEqual(envOf("CELL_CLIENT_QUOTA"));
  });

  it("makes thirteen classes in the fence of a cell with both on, environments' and BuildKit's above every session's and preempting nothing, a person's above every other session's, a fixed room's check above a conversation's and preempting nothing, an incident's above a verdict's, a verdict's above a landing's, a check's ranked as a landing's and a Do's preempting nothing", () => {
    const classes = render(local, "fence").filter((d) => d.kind === "PriorityClass");
    expect(classes.map((c) => [c.metadata.name, c.value, c.preemptionPolicy ?? "PreemptLowerPriority"])).toEqual([
      ["afk-cell-local-platform", 1000000, "PreemptLowerPriority"],
      // A client's environments and the cell's BuildKit (AFK-6952): no session evicts them, and they evict none.
      ["afk-cell-local-standing", STANDING_PRIORITY, "Never"],
      ["afk-cell-local-person", 20000, "PreemptLowerPriority"],
      ["afk-cell-local-conversation", 10000, "PreemptLowerPriority"],
      // An incident's Do (AFK-3999): above a Do back for its verdict, under a conversation, evicting nobody.
      ["afk-cell-local-incident", 7000, "Never"],
      // A Do back for its verdict (AFK-6072): ahead of every landing for the room that frees, evicting nobody.
      ["afk-cell-local-verdict", 6000, "Never"],
      ["afk-cell-local-landing", 5000, "PreemptLowerPriority"],
      // A check beside Dos whose room is fixed, as the sample's one node (AFK-14623): ranked as a landing, evicting nobody.
      ["afk-cell-local-check", 5000, "Never"],
      // And the class such a check takes once the fence makes it (AFK-14862): above a conversation, under a person's session, evicting nobody.
      ["afk-cell-local-fixed-check", 15000, "Never"],
      // A Do back after its preemptions (AFK-7449): above a fresh Do, under a landing, evicting nobody.
      ["afk-cell-local-do-back-1", CLASS_VALUE["do-back-1"], "Never"],
      ["afk-cell-local-do-back-2", CLASS_VALUE["do-back-2"], "Never"],
      ["afk-cell-local-do-back-3", CLASS_VALUE["do-back-3"], "Never"],
      ["afk-cell-local-do", CLASS_VALUE.do, "Never"],
    ]);
  });

  it("puts the cell's own parts in its platform class, memory requested at its limit, CPU as it was", () => {
    const parts = platformParts(render(local, "cell"));
    expect(parts.map((p) => p.metadata.name).sort()).toEqual(["afk-cell-agent", "afk-dns", "afk-gateway", "zot"]);
    for (const p of parts) {
      expect(p.spec.template.spec.priorityClassName).toBe("afk-cell-local-platform");
      for (const c of p.spec.template.spec.containers) {
        expect(c.resources.requests.memory).toBe(c.resources.limits.memory);
        expect(c.resources.limits.cpu).toBeUndefined();
      }
    }
  });

  it("lets the agent read events in a client's namespaces, for a pod's wait for a node (AFK-2627) and a refused pod (AFK-4374)", () => {
    const clientRole = (values: string) => render(values, "fence").find((d) => d.kind === "ClusterRole" && /client/.test(d.metadata.name) && d.rules.some((r: any) => r.resources.includes("sandboxes")));
    const readsEvents = (role: any) => role.rules.some((r: any) => r.resources.includes("events"));
    expect(readsEvents(clientRole(local))).toBe(true);
    expect(clientRole(local).rules.find((r: any) => r.resources.includes("events")).verbs).toEqual(["get", "list"]);
    expect(readsEvents(clientRole(example))).toBe(true);
    expect(clientRole(example).rules.find((r: any) => r.resources.includes("events")).verbs).toEqual(["get", "list"]);
    expect(clientRole(example).rules.filter((r: any) => r.resources.includes("pods/resize"))).toEqual([{ apiGroups: [""], resources: ["pods/resize"], verbs: ["patch"] }]);
  });

  it("lets the agent read its person, verdict, incident, standing and do-back classes by name, and its check and fixed-room check classes where its sessions' room is fixed, and no other (AFK-4497, AFK-6072, AFK-3999, AFK-6952, AFK-7449, AFK-14623, AFK-14862)", () => {
    const agentRole = (values: string) => render(values, "fence").find((d) => d.kind === "ClusterRole" && d.rules.some((r: any) => r.resources.includes("csinodes")));
    const classRules = (role: any) => role.rules.filter((r: any) => r.resources.includes("priorityclasses"));
    // Each sizes its sessions by `sessions.memory`, with the chart's reserve and no pool: a fixed room.
    for (const [values, cell] of [[local, "local"], [example, "example"]]) {
      const names = ["person", "verdict", "incident", "standing", "check", "fixed-check", "do-back-1", "do-back-2", "do-back-3"].map((c) => `afk-cell-${cell}-${c}`);
      expect(classRules(agentRole(values))).toEqual([{ apiGroups: ["scheduling.k8s.io"], resources: ["priorityclasses"], resourceNames: names, verbs: ["get"] }]);
    }
  });

  it("lets the agent get and list VolumeAttachments, and do nothing else with them (AFK-10765)", () => {
    const agentRole = (values: string) => render(values, "fence").find((d) => d.kind === "ClusterRole" && d.rules.some((r: any) => r.resources.includes("csinodes")));
    for (const values of [local, example]) {
      expect(agentRole(values).rules.filter((r: any) => r.resources.includes("volumeattachments"))).toEqual([{ apiGroups: ["storage.k8s.io"], resources: ["volumeattachments"], verbs: ["get", "list"] }]);
    }
  });

  it("lets the agent read DaemonSets cluster-wide, and nothing more of them (AFK-6479)", () => {
    const agentRole = (values: string) => render(values, "fence").find((d) => d.kind === "ClusterRole" && d.rules.some((r: any) => r.resources.includes("csinodes")));
    const daemonRules = (role: any) => role.rules.filter((r: any) => r.resources.includes("daemonsets") || r.resources.includes("*"));
    for (const values of [local, example]) expect(daemonRules(agentRole(values))).toEqual([{ apiGroups: ["apps"], resources: ["daemonsets"], verbs: ["get", "list"] }]);
    expect(agentRole(local).rules.some((r: any) => r.resources.includes("pods"))).toBe(false);
  });

  it("lets the agent list Deployments, StatefulSets and CloudNativePG clusters cluster-wide, and nothing more of them (AFK-10742)", () => {
    const agentRole = (values: string) => render(values, "fence").find((d) => d.kind === "ClusterRole" && d.rules.some((r: any) => r.resources.includes("csinodes")));
    const workloadRules = (role: any) => role.rules.filter((r: any) => ["deployments", "statefulsets", "clusters"].some((k) => r.resources.includes(k)));
    for (const values of [local, example])
      expect(workloadRules(agentRole(values))).toEqual([
        { apiGroups: ["apps"], resources: ["deployments", "statefulsets"], verbs: ["list"] },
        { apiGroups: ["postgresql.cnpg.io"], resources: ["clusters"], verbs: ["list"] },
      ]);
  });

  // Always so since AFK-10893: no value takes a cell's own parts out of their class.
  it("puts every cell's own parts in its platform class, whatever its values say", () => {
    const fence = render(example, "fence", "platformPriority=false");
    const classes = render(local, "fence").filter((d) => d.kind === "PriorityClass").map((d) => d.metadata.name.replace("-local-", "-example-"));
    expect(fence.filter((d) => d.kind === "PriorityClass").map((d) => d.metadata.name)).toEqual(classes);
    expect(fence.find((d) => d.kind === "PriorityClass" && d.metadata.name === "afk-cell-example-platform").value).toBe(1000000);
    const parts = platformParts(render(example, "cell", "platformPriority=false"));
    expect(parts).toHaveLength(4);
    for (const p of parts) {
      expect(p.spec.template.spec.priorityClassName).toBe("afk-cell-example-platform");
      for (const c of p.spec.template.spec.containers) expect(c.resources.requests.memory).toBe(c.resources.limits.memory);
    }
  });

  it("guards which class a client namespace's pod names, by its purpose", () => {
    const policy = render(example, "fence").find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === "afk-cell-example-priority");
    expect(policy.spec.matchConstraints.namespaceSelector.matchExpressions).toEqual([
      { key: "afk.dev-squad.com/cell", operator: "In", values: ["example"] },
      { key: "kubernetes.io/metadata.name", operator: "NotIn", values: ["afk-cell-local"] },
    ]);
    const rule = policy.spec.validations[0].expression;
    expect(rule).toContain('variables.class == "afk-platform" || variables.class.startsWith("afk-cell-")');
    expect(rule).toContain('variables.purpose == "sessions" && variables.class in ["afk-cell-example-person", "afk-cell-example-conversation", "afk-cell-example-incident", "afk-cell-example-verdict", "afk-cell-example-landing", "afk-cell-example-do", "afk-cell-example-do-back-1", "afk-cell-example-do-back-2", "afk-cell-example-do-back-3"]');
    expect(rule).toContain('variables.purpose in ["checks", "builds", "delivery"] && variables.class == "afk-cell-example-landing"');
    // A do-back class only in a sessions namespace (AFK-7449): a check's, a build's or an environment's pod naming one is refused.
    for (const tier of [1, 2, 3]) expect(rule.match(new RegExp(`afk-cell-example-do-back-${tier}"`, "g"))).toHaveLength(1);
  });

  // A Verify ask's own pod waits beside the Do that asked (AFK-14079), so a checks namespace may name the Do class;
  // and the sample's sessions have a fixed room (AFK-14623), so it may name the check class too.
  it("lets a checks namespace name the landing, check, fixed-room check and Do classes, and no class above a landing but the fixed-room check class, on the sample's one node", () => {
    const fence = render(local, "fence");
    const rule = fence.find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === "afk-cell-local-priority").spec.validations[0].expression as string;
    const named = (list: string) => list.split(",").map((c) => c.trim().replace(/^\[|\]$/g, "").trim().replace(/^"|"$/g, ""));
    const checks = [...rule.matchAll(/variables\.purpose (?:==|in) ("[^"]+"|\[[^\]]+\]) && variables\.class (?:==|in) ("[^"]+"|\[[^\]]+\])/g)]
      .filter((m) => named(m[1]).includes("checks"))
      .flatMap((m) => named(m[2]));
    expect(checks.sort()).toEqual(["afk-cell-local-check", "afk-cell-local-do", "afk-cell-local-fixed-check", "afk-cell-local-landing"]);
    const classOf = (name: string) => fence.find((d) => d.kind === "PriorityClass" && d.metadata.name === name);
    const valueOf = (name: string) => classOf(name).value as number;
    // Each above a landing preempts nobody: the fixed-room check class alone ranks higher (AFK-14862), between a conversation and a person's session.
    for (const c of checks) if (valueOf(c) > valueOf("afk-cell-local-landing")) expect([c, classOf(c).preemptionPolicy]).toEqual(["afk-cell-local-fixed-check", "Never"]);
    expect(valueOf("afk-cell-local-fixed-check")).toBeGreaterThan(valueOf("afk-cell-local-conversation"));
    expect(valueOf("afk-cell-local-fixed-check")).toBeLessThan(valueOf("afk-cell-local-person"));
    // The Do class a Verify ask's pod waits in preempts nobody, under a landing; the check class ranks as one and preempts nobody either.
    expect(fence.find((d) => d.kind === "PriorityClass" && d.metadata.name === "afk-cell-local-do")).toMatchObject({ value: 1000, preemptionPolicy: "Never" });
    expect(fence.find((d) => d.kind === "PriorityClass" && d.metadata.name === "afk-cell-local-check")).toMatchObject({ value: valueOf("afk-cell-local-landing"), preemptionPolicy: "Never" });
  });

  it("renders every check pod in the fixed-room check class for the local sample's values once its fence makes it, in the check class before that, and before either a Verify ask's in the Do class and a landing's in the landing class (AFK-14079, AFK-14623, AFK-14862)", () => {
    const agentEnv = render(local, "cell").find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent").spec.template.spec.containers[0].env as { name: string; value?: string }[];
    const cfg = readConfig({ ...Object.fromEntries(agentEnv.filter((e) => typeof e.value === "string").map((e) => [e.name, e.value!])), CELL_NAMESPACE: "afk-cell-local" });
    // No checks pool, and no pool shared with one: every check pod runs on the cell's pool beside its Dos, whose room is fixed.
    expect([cfg.checksPool, sharedPool(cfg), fixedRoom(cfg)]).toEqual([null, false, true]);
    const gateway = { id: "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99", token: ["afkgw2", "r1", "c1", "p1", "check", "acct", "1", "2", "ab"].join(".") };
    const podOf = (a: CheckArgs, checkClass: boolean, fixedCheckClass = false) =>
      checkPod(cfg, client, a, { net: { resolver: "10.96.250.53", zot: "10.96.250.12" }, gatewayCa: null, handBack: null, keep: null, outputs: null, onPool: null, cls: checkPodClass(a, { onPool: false, shared: false, fixed: fixedRoom(cfg), checkClass, fixedCheckClass }) });
    const asked = podOf({ ...check, gateway, evictsNoDo: true }, false);
    expect([asked.metadata.namespace, asked.spec.priorityClassName]).toEqual(["local-personal-checks", "afk-cell-local-do"]);
    expect(podOf({ ...check, gateway }, false).spec.priorityClassName).toBe("afk-cell-local-landing");
    expect([podOf({ ...check, gateway, evictsNoDo: true }, true), podOf({ ...check, gateway }, true)].map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-local-check", "afk-cell-local-check"]);
    // Once its fence makes the fixed-room check class, every check pod there takes it (AFK-14862).
    expect([podOf({ ...check, gateway, evictsNoDo: true }, true, true), podOf({ ...check, gateway }, true, true)].map((p) => p.spec.priorityClassName)).toEqual(["afk-cell-local-fixed-check", "afk-cell-local-fixed-check"]);
  });

  // A client's environments and the cell's BuildKit above every session (AFK-6952).
  it("lets an environment's pod name the standing class, and no other namespace", () => {
    const rule = render(local, "fence").find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === "afk-cell-local-priority").spec.validations[0].expression;
    expect(rule).toContain('variables.purpose == "environment" && variables.class == "afk-cell-local-standing"');
    expect(rule.match(/afk-cell-local-standing/g)).toHaveLength(1);
  });

  it("puts each pod made in an environment's namespace in the standing class by policy, value and preemption policy beside the name, unless it names a class of its own", () => {
    const fence = render(local, "fence");
    const map = fence.find((d) => d.kind === "MutatingAdmissionPolicy" && d.metadata.name === "afk-cell-local-standing");
    expect(map.spec.matchConstraints.namespaceSelector.matchExpressions).toEqual([
      { key: "afk.dev-squad.com/cell", operator: "In", values: ["local"] },
      { key: "afk.dev-squad.com/client", operator: "Exists" },
      { key: "afk.dev-squad.com/purpose", operator: "In", values: ["environment"] },
    ]);
    expect(map.spec.matchConditions).toEqual([{ name: "no-class-of-its-own", expression: '!has(object.spec.priorityClassName) || object.spec.priorityClassName == ""' }]);
    const ops = map.spec.mutations[0].jsonPatch.expression;
    expect(ops).toContain('path: "/spec/priorityClassName", value: "afk-cell-local-standing"');
    expect(ops).toContain(`path: "/spec/priority", value: ${STANDING_PRIORITY}`);
    expect(ops).toContain('path: "/spec/preemptionPolicy", value: "Never"');
    expect(fence.find((d) => d.kind === "MutatingAdmissionPolicyBinding" && d.metadata.name === "afk-cell-local-standing").spec.policyName).toBe("afk-cell-local-standing");
    // Where the cluster serves no MutatingAdmissionPolicy, the agent's webhook does it instead.
    expect(render(local, "fence", "pool.placeByPolicy=false").some((d) => d.metadata?.name === "afk-cell-local-standing" && d.kind !== "PriorityClass")).toBe(false);
  });
});

describe("a client's environments and the cell's BuildKit above every session (AFK-6952)", () => {
  const environment = { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": "environment" };
  const STANDING = "afk-cell-fixture-standing";
  const ops = [
    { op: "add", path: "/spec/priorityClassName", value: STANDING },
    { op: "add", path: "/spec/priority", value: STANDING_PRIORITY },
    { op: "add", path: "/spec/preemptionPolicy", value: "Never" },
  ];

  it("patches an environment's pod into the standing class, value and preemption policy beside its name, once the agent reads it", () => {
    expect(standingPatch(kubernetes, { spec: { containers: [] } }, environment, STANDING)).toEqual(ops);
    expect(standingPatch(kubernetes, { spec: { containers: [] } }, environment, null)).toEqual([]);
  });

  it("leaves a pod naming a class of its own, and every pod outside the cell's environments", () => {
    expect(standingPatch(kubernetes, { spec: { priorityClassName: "theirs" } }, environment, STANDING)).toEqual([]);
    for (const purpose of ["sessions", "checks", "builds", "delivery", "workloads"]) expect(standingPatch(kubernetes, { spec: {} }, { ...environment, "afk.dev-squad.com/purpose": purpose }, STANDING)).toEqual([]);
    expect(standingPatch(kubernetes, { spec: {} }, { ...environment, "afk.dev-squad.com/cell": "other" }, STANDING)).toEqual([]);
  });

  it("is in the placing webhook's answer, after the placement", () => {
    const review = { request: { uid: "u-1", kind: { group: "", version: "v1", kind: "Pod" }, operation: "CREATE", namespace: "acme-shop-integration", object: { spec: { containers: [] } } } };
    const patch = (standing: string | null) => {
      const r = placementReview(kubernetes, review, environment, { envResolver: null, standing }) as any;
      return r.response.patch ? JSON.parse(Buffer.from(r.response.patch, "base64").toString()) : [];
    };
    expect(patch(STANDING).slice(-3)).toEqual(ops);
    expect(patch(null).some((o: { path: string }) => o.path.startsWith("/spec/priority"))).toBe(false);
  });

  const cluster = (state: { class: "there" | "missing" | "forbidden" }, template: Record<string, any> = {}) => {
    const reads: string[] = [];
    const patches: { p: string; body: any }[] = [];
    const deployment = { spec: { template: { spec: template } } };
    const kube = {
      async get(p: string) {
        if (p.startsWith("/apis/scheduling.k8s.io/")) {
          reads.push(p);
          if (state.class === "forbidden") throw new Error(`GET ${p}: 403 Forbidden`);
          return state.class === "there" ? { metadata: { name: p.split("/").pop() }, value: STANDING_PRIORITY } : null;
        }
        return deployment;
      },
      async patch(p: string, body: any) {
        patches.push({ p, body });
        deployment.spec.template.spec = { ...deployment.spec.template.spec, ...body.spec.template.spec };
        return deployment;
      },
    } as unknown as Kube;
    return { kube, reads, patches };
  };
  const BUILDKIT = "/apis/apps/v1/namespaces/afk-cell-fixture/deployments/buildkit";

  it("sets the class on BuildKit's Deployment as a build brings it up, once, where the cluster has it", async () => {
    const { kube, patches } = cluster({ class: "there" });
    const agent = new Agent(kubernetes, kube);
    await agent.standBuildkit(BUILDKIT);
    await agent.standBuildkit(BUILDKIT);
    expect(patches).toEqual([{ p: BUILDKIT, body: { spec: { template: { spec: { priorityClassName: STANDING } } } } }]);
  });

  it("leaves BuildKit with no class where the class is missing or unreadable, and never reads it where the cell runs no sessions", async () => {
    for (const state of ["missing", "forbidden"] as const) {
      const { kube, patches, reads } = cluster({ class: state });
      await new Agent(kubernetes, kube).standBuildkit(BUILDKIT);
      expect(patches).toEqual([]);
      expect(reads).toEqual([`/apis/scheduling.k8s.io/v1/priorityclasses/${STANDING}`]);
    }
    const { kube, patches, reads } = cluster({ class: "there" });
    await new Agent(sessionless, kube).standBuildkit(BUILDKIT);
    expect(patches).toEqual([]);
    expect(reads).toEqual([]);
  });
});

describe("the class a check's pod is made in (AFK-14623)", () => {
  const landing = {};
  const asked = { evictsNoDo: true };
  const cell = { onPool: false, shared: false };
  const ownPool = { onPool: true, shared: false };

  it("is the check class for a lander's check among Dos on a cell whose sessions have a fixed room, once the fence makes it", () => {
    expect(checkPodClass(landing, { ...cell, fixed: true, checkClass: true, fixedCheckClass: false })).toBe("check");
    expect(checkPodClass(asked, { ...cell, fixed: true, checkClass: true, fixedCheckClass: false })).toBe("check");
  });

  it("is the landing class on a cell that can grow, on a checks pool of its own, and on a fixed room whose fence doesn't make the check class yet", () => {
    expect({
      growing: checkPodClass(landing, { ...cell, fixed: false, checkClass: false, fixedCheckClass: false }),
      ownPool: checkPodClass(landing, { ...ownPool, fixed: true, checkClass: true, fixedCheckClass: false }),
      ownPoolGrowing: checkPodClass(landing, { ...ownPool, fixed: false, checkClass: false, fixedCheckClass: false }),
      noClassYet: checkPodClass(landing, { ...cell, fixed: true, checkClass: false, fixedCheckClass: false }),
      // A Verify ask's own pod keeps the Do class among Dos, and the landing class on a checks pool of its own (AFK-14079).
      askedGrowing: checkPodClass(asked, { ...cell, fixed: false, checkClass: false, fixedCheckClass: false }),
      askedOwnPool: checkPodClass(asked, { ...ownPool, fixed: true, checkClass: true, fixedCheckClass: false }),
    }).toEqual({ growing: "landing", ownPool: "landing", ownPoolGrowing: "landing", noClassYet: "landing", askedGrowing: "do", askedOwnPool: "landing" });
  });

  it("is the fixed-room check class for every check on the cell's own pool among Dos whose room is fixed, once the fence makes it, and nowhere else, a pool shared with them included (AFK-14862)", () => {
    expect({
      landing: checkPodClass(landing, { ...cell, fixed: true, checkClass: true, fixedCheckClass: true }),
      asked: checkPodClass(asked, { ...cell, fixed: true, checkClass: true, fixedCheckClass: true }),
      sharedToo: checkPodClass(landing, { onPool: true, shared: true, fixed: true, checkClass: true, fixedCheckClass: true }),
      ownPool: checkPodClass(landing, { ...ownPool, fixed: true, checkClass: true, fixedCheckClass: true }),
      growing: checkPodClass(landing, { ...cell, fixed: false, checkClass: false, fixedCheckClass: true }),
      shared: checkPodClass(landing, { onPool: true, shared: true, fixed: false, checkClass: true, fixedCheckClass: true }),
    }).toEqual({ landing: "fixed-check", asked: "fixed-check", sharedToo: "check", ownPool: "landing", growing: "landing", shared: "check" });
  });

  it("is the check class on a pool shared with sessions, as before (AFK-5532)", () => {
    expect(checkPodClass(landing, { onPool: true, shared: true, fixed: false, checkClass: true, fixedCheckClass: false })).toBe("check");
  });

  it("reads a fixed room as the chart does: sessions with a reserve, and no pool sized", () => {
    const one = readConfig({ ...env, CELL_SESSIONS: JSON.stringify(sessions) });
    expect({
      one: fixedRoom(one),
      noReserve: fixedRoom(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ ...sessions, reserve: "0" }) })),
      pooled: fixedRoom(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ ...sessions, memory: "" }), CELL_POOL_NODE: JSON.stringify({ memory: "57Gi", most: 4 }) })),
      sessionless: fixedRoom(sessionless),
    }).toEqual({ one: true, noReserve: false, pooled: false, sessionless: false });
  });
});
