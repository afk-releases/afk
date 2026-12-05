import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check pod's memory request clamped at what a node it lands on can give
 * it (AFK-10860): on a one-node cell whose node also runs the cluster's own
 * workloads, the pod asks at most what is left beside them and its
 * DaemonSets, each container's limit as declared.
 */

// Read at import, so set first: quick polls.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
const { checkResultOf } = await import("../src/lib/cells/checks.ts");
const { Agent, CHECK_ROOM_READ_MS, CONTROL_PLANE_MILLIS, CPU, checkPod, clampPodCpu, clampPodMemory, cpuMillisOf, podRoom, podRoomBytes, readConfig, templateRequest, templateRequestBytes, bytesOf } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const ENV = { CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" };
const cfg = readConfig(ENV);
const client = { id: "c1", slug: "acme", name: "Acme" };
const args = (memoryGiB: number, services: CheckArgs["services"] = []): CheckArgs => ({
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: "pnpm install --frozen-lockfile",
  setupImage: "node:24",
  env: {},
  memoryBytes: memoryGiB * GiB,
  cpuMillis: null,
  setupMemoryBytes: memoryGiB * GiB,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services,
  tree: "t".repeat(32),
  repos: [],
});
const cache: CheckArgs["services"][number] = { name: "cache", image: "redis:7", command: null, env: {}, ports: [6379], files: [], aliases: [], health: null, memoryBytes: 2 * GiB, cpuMillis: null };

// The local sample's one 16 GiB node: its DaemonSets, and the hub's and the cell's own parts beside them.
const node = { metadata: { name: "afk-local-control-plane", labels: {} }, status: { allocatable: { memory: "16Gi" } } };
const daemonSets = [{ metadata: { name: "kindnet" }, spec: { template: { spec: { tolerations: [{ operator: "Exists" }], containers: [{ resources: { requests: { memory: "256Mi" } } }] } } } }];
const hub = { metadata: { namespace: "afk", name: "afk-hub" }, spec: { replicas: 1, template: { spec: { containers: [{ resources: { requests: { memory: "9984Mi" } } }] } } } };
const room = 16 * GiB - 256 * MiB - 9984 * MiB;

const memory = (pod: Record<string, any>) => [...pod.spec.initContainers, ...pod.spec.containers].map((c: any) => [c.name, c.resources.requests.memory, c.resources.limits.memory]);

function cluster(o: { refuse?: RegExp } = {}) {
  const lists: string[] = [];
  const kube = {
    async list(p: string) {
      lists.push(p);
      if (o.refuse?.test(p)) throw new Error(`LIST ${p}: 403 forbidden`);
      if (p.startsWith("/api/v1/nodes")) return [node];
      if (p === "/apis/apps/v1/daemonsets") return daemonSets;
      if (p === "/apis/apps/v1/deployments") return [hub];
      return [];
    },
  } as unknown as Kube;
  return { kube, lists };
}

describe("a check pod's memory beside the cluster's own workloads (AFK-10860)", () => {
  it("is what the largest node it lands on gives a pod, less its DaemonSets and those workloads", () => {
    const pod = checkPod(cfg, client, args(8));
    expect(podRoomBytes(pod, { nodes: [node], daemonSets, workloads: [{ namespace: "afk", replicas: 1, template: hub.spec.template }] }, bytesOf)).toBe(room);
    // A node it can't land on gives it nothing, and none up says nothing of its room.
    const elsewhere = { ...node, spec: { taints: [{ key: "system", effect: "NoSchedule" }] } };
    expect(podRoomBytes(pod, { nodes: [elsewhere], daemonSets, workloads: [] }, bytesOf)).toBeNull();
    expect(podRoomBytes(pod, { nodes: [], daemonSets, workloads: [] }, bytesOf)).toBeNull();
    // A sandboxed pod's RuntimeClass overhead comes off it too.
    expect(podRoomBytes(pod, { nodes: [node], daemonSets, workloads: [], overhead: 600 * MiB }, bytesOf)).toBe(16 * GiB - 256 * MiB - 600 * MiB);
  });

  it("asks at most that, each container cut in proportion, every limit as declared", () => {
    const pod = checkPod(cfg, client, args(8, [cache]));
    const declared = templateRequestBytes(pod, bytesOf);
    const limits = memory(pod).map(([name, , limit]) => [name, limit]);
    const clamp = clampPodMemory(pod, room, bytesOf);
    expect(clamp).toEqual({ declaredBytes: declared, askedBytes: templateRequestBytes(pod, bytesOf) });
    expect(clamp!.askedBytes).toBeLessThanOrEqual(room);
    expect(clamp!.askedBytes).toBeGreaterThan(room - 16 * MiB);
    expect(memory(pod).map(([name, , limit]) => [name, limit])).toEqual(limits);
    const check = pod.spec.containers.find((c: any) => c.name === "check");
    expect(check.resources.limits.memory).toBe(String(8 * GiB));
    expect(bytesOf(check.resources.requests.memory)).toBe(Math.floor((8 * GiB * room) / declared / MiB) * MiB);
  });

  it("leaves a pod that fits, or a room of nothing, as declared", () => {
    const pod = checkPod(cfg, client, args(4));
    const before = memory(pod);
    expect(clampPodMemory(pod, room, bytesOf)).toBeNull();
    expect(clampPodMemory(checkPod(cfg, client, args(8)), 0, bytesOf)).toBeNull();
    expect(memory(pod)).toEqual(before);
  });

  it("is read as the agent makes the pod, once for the pods made together, and clamps nothing where the DaemonSets or workloads can't be read", async () => {
    const c = cluster();
    const agent = new Agent(cfg, c.kube);
    const pod = checkPod(cfg, client, args(8));
    const clamp = await agent.fitCheckPod(pod);
    expect(clamp?.declaredBytes).toBe(8 * GiB);
    expect(clamp!.askedBytes).toBeLessThanOrEqual(room);
    expect(await agent.fitCheckPod(checkPod(cfg, client, args(8)))).toEqual(clamp);
    expect(c.lists.filter((p) => p.startsWith("/api/v1/nodes"))).toHaveLength(1);
    expect(CHECK_ROOM_READ_MS).toBe(30_000);

    // Its DaemonSets or the cluster's own workloads unread, nothing is clamped.
    for (const refuse of [/daemonsets/, /deployments/]) {
      const refused = new Agent(cfg, cluster({ refuse }).kube);
      const kept = checkPod(cfg, client, args(8));
      const before = memory(kept);
      expect([await refused.fitCheckPod(kept), memory(kept)]).toEqual([null, before]);
    }
  });
});

describe("the agent's check task on that node (AFK-10860)", () => {
  const ended = { metadata: { name: "afk-check-0a1b2c3d" }, spec: { nodeName: node.metadata.name }, status: { phase: "Succeeded", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } }] } };
  const agentOn = () => {
    const created: Record<string, any>[] = [];
    const { kube: listing } = cluster();
    const kube = {
      list: listing.list,
      create: async (p: string, body: Record<string, any>) => (p.endsWith("/pods") && created.push(body), body),
      get: async (p: string) => (p.endsWith("/pods/afk-check-0a1b2c3d") ? ended : null),
      text: async () => "ok\n",
      remove: async () => {},
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    return { agent, created };
  };

  it("makes its pod asking what the node gives, and says what it declared and asked to the hub", async () => {
    const { agent, created } = agentOn();
    const r = await agent.check(args(8));
    expect(r.check).toMatchObject({ code: 0 });
    expect(templateRequestBytes(created[0], bytesOf)).toBeLessThanOrEqual(room);
    expect(created[0].spec.containers.find((c: any) => c.name === "check").resources.limits.memory).toBe(String(8 * GiB));
    const across = checkResultOf(JSON.parse(JSON.stringify(r)));
    expect(across.clamped).toEqual({ declaredBytes: 8 * GiB, askedBytes: templateRequestBytes(created[0], bytesOf) });
  });

  it("says nothing of a pod that fits", async () => {
    const { agent } = agentOn();
    expect((await agent.check(args(2))).clamped).toBeUndefined();
  });
});

/**
 * A check pod's CPU request clamped as its memory is (AFK-13231): a journey's
 * record run on a shared-pool cell goes to the environments' pool, whose
 * nodes give 4 CPUs, where a check declaring 4 CPUs beside compose's 500m
 * fitted no node, so it waited out its deadline and was lost.
 */
describe("a check pod's CPU beside a node's DaemonSets (AFK-13231)", () => {
  const CHECKS = { key: "afk.dev-squad.com/checks", value: "ws", arch: "amd64" };
  const ENVS = { key: "afk.dev-squad.com/environments", value: "ws", spot: true };
  const shared = readConfig({
    ...ENV,
    CELL_CHECKS_POOL: JSON.stringify(CHECKS),
    CELL_ENV_POOL: JSON.stringify(ENVS),
    CELL_NODE_SELECTOR: JSON.stringify({ [CHECKS.key]: CHECKS.value }),
    CELL_TOLERATION: JSON.stringify({ key: CHECKS.key, value: CHECKS.value }),
    CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  });
  // An E4ps_v6-sized node of the environments' pool, and a 16-CPU node of the shared pool a record run never lands on.
  const envNode = { metadata: { name: "env-0", labels: { [ENVS.key]: ENVS.value } }, spec: { taints: [{ key: ENVS.key, value: ENVS.value, effect: "NoSchedule" }] }, status: { allocatable: { cpu: "3860m", memory: "27Gi" } } };
  const workshop = { metadata: { name: "ws-0", labels: { [CHECKS.key]: CHECKS.value } }, spec: { taints: [{ key: CHECKS.key, value: CHECKS.value, effect: "NoSchedule" }] }, status: { allocatable: { cpu: "15740m", memory: "57Gi" } } };
  const daemons = [{ metadata: { name: "cni" }, spec: { template: { spec: { tolerations: [{ operator: "Exists" }], containers: [{ resources: { requests: { cpu: "250m", memory: "256Mi" } } }] } } } }];
  const cpuRoom = 3860 - 250;
  // A record run hands back on a token of its pod's own, so it has compose and hand-back beside its check, as on the cell.
  const HAND_BACK = "p".repeat(32);
  const record = (cpuMillis: number): CheckArgs => ({ ...args(4), cpuMillis, record: "r".repeat(32), compose: { image: "afk/runner:1", test: { file: "e2e/a.spec.ts", name: "a" } } });
  const cpus = (pod: Record<string, any>) => [...pod.spec.initContainers, ...pod.spec.containers].map((c: any) => [c.name, c.resources.requests?.cpu, c.resources.limits?.cpu]);
  const counted = (pod: Record<string, any>) => templateRequest(pod, { ...CPU, unnamed: 100 });
  const on = (nodes: Record<string, any>[], o: { rc?: Record<string, any> } = {}) =>
    ({
      async list(p: string) {
        if (p.startsWith("/api/v1/nodes")) return nodes;
        if (p === "/apis/apps/v1/daemonsets") return daemons;
        return [];
      },
      get: async (p: string) => (p.includes("/runtimeclasses/") ? (o.rc ?? null) : null),
    }) as unknown as Kube;

  it("is what the largest node the pod lands on gives, less its DaemonSets", () => {
    const pod = checkPod(shared, client, record(4000), { net: null, gatewayCa: null, handBack: HAND_BACK });
    expect(podRoom(pod, { nodes: [envNode, workshop], daemonSets: daemons, workloads: [] }, CPU)).toBe(cpuRoom);
    expect(podRoom(pod, { nodes: [workshop], daemonSets: daemons, workloads: [] }, CPU)).toBeNull();
    // A control-plane node holds its static pods' CPU too.
    const plane = { ...envNode, metadata: { ...envNode.metadata, labels: { ...envNode.metadata.labels, "node-role.kubernetes.io/control-plane": "" } } };
    expect(podRoom(pod, { nodes: [plane], daemonSets: daemons, workloads: [] }, CPU)).toBe(cpuRoom - CONTROL_PLANE_MILLIS);
    // The cluster's own workloads landing there hold theirs, and a RuntimeClass's overhead comes off it.
    const dns = { namespace: "kube-system", replicas: 2, template: { spec: { tolerations: [{ operator: "Exists" }], containers: [{ resources: { requests: { cpu: "100m", memory: "70Mi" } } }] } } };
    expect(podRoom(pod, { nodes: [envNode], daemonSets: daemons, workloads: [dns], overhead: 250 }, CPU)).toBe(cpuRoom - 200 - 250);
    // A pod's own overhead counts as the scheduler counts it.
    expect(templateRequest({ spec: { overhead: { cpu: "250m" }, containers: [{ resources: { requests: { cpu: "1" } } }] } }, CPU)).toBe(1250);
  });

  it("cuts a record run's requests in proportion to fit the environments' node, every limit as declared", () => {
    const pod = checkPod(shared, client, record(4000), { net: null, gatewayCa: null, handBack: HAND_BACK });
    const declared = counted(pod);
    expect(declared).toBeGreaterThan(cpuRoom);
    const limits = cpus(pod).map(([name, , limit]) => [name, limit]);
    const clamp = clampPodCpu(pod, cpuRoom, 100);
    expect(clamp).toEqual({ declaredMillis: declared, askedMillis: counted(pod) });
    expect(clamp!.askedMillis).toBeLessThanOrEqual(cpuRoom);
    expect(clamp!.askedMillis).toBeGreaterThan(cpuRoom - 10);
    expect(cpus(pod).map(([name, , limit]) => [name, limit])).toEqual(limits);
    const check = pod.spec.containers.find((c: any) => c.name === "check");
    expect(check.resources.limits.cpu).toBe("4000m");
    expect(check.resources.requests.cpu).toBe(`${Math.floor((4000 * cpuRoom) / declared)}m`);
    // No request is left above its limit.
    for (const [, req, limit] of cpus(pod)) if (limit) expect(cpuMillisOf(req)).toBeLessThanOrEqual(cpuMillisOf(limit));
  });

  it("counts a container naming no CPU at its namespace's default, and gives it its cut share", () => {
    const pod = { spec: { containers: [{ name: "a", resources: { requests: { cpu: "3" } } }, { name: "b", resources: {} }, { name: "c", resources: { requests: { cpu: "0" } } }] } };
    expect(clampPodCpu(pod, 1550, 100)).toEqual({ declaredMillis: 3100, askedMillis: 1550 });
    expect(pod.spec.containers.map((c: any) => c.resources.requests.cpu)).toEqual(["1500m", "50m", "0"]);
  });

  it("leaves a pod that fits, or a room of nothing, as declared", () => {
    const pod = checkPod(shared, client, record(2000), { net: null, gatewayCa: null, handBack: HAND_BACK });
    const before = cpus(pod);
    expect(clampPodCpu(pod, cpuRoom, 100)).toBeNull();
    expect(clampPodCpu(checkPod(shared, client, record(4000), { net: null, gatewayCa: null, handBack: HAND_BACK }), 0, 100)).toBeNull();
    expect(cpus(pod)).toEqual(before);
  });

  it("is read as the agent makes the pod, and a sandboxed pod's RuntimeClass CPU comes off its room", async () => {
    const pod = checkPod(shared, client, record(4000), { net: null, gatewayCa: null, handBack: HAND_BACK });
    const clamp = await new Agent(shared, on([envNode, workshop])).fitCheckPod(pod);
    expect(clamp).toEqual({ declaredMillis: expect.any(Number), askedMillis: counted(pod) });
    expect(clamp!.askedMillis).toBeLessThanOrEqual(cpuRoom);
    // Its memory fits, so nothing of memory is said.
    expect(clamp).not.toHaveProperty("askedBytes");

    const kata = readConfig({ ...ENV, CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation" });
    const node = { ...envNode, spec: {}, metadata: { name: "n", labels: {} } };
    const boxed = { spec: { runtimeClassName: "kata-vm-isolation", containers: [{ name: "check", resources: { requests: { cpu: "4", memory: "1Gi" }, limits: { cpu: "4" } } }] } };
    const sandboxed = await new Agent(kata, on([node], { rc: { overhead: { podFixed: { memory: "600Mi", cpu: "250m" } } } })).fitCheckPod(boxed);
    expect(sandboxed).toEqual({ declaredMillis: 4000, askedMillis: cpuRoom - 250 });
  });

  it("makes the agent's check task ask what the node gives, and says it to the hub", async () => {
    const node = { ...envNode, spec: {}, metadata: { name: "n", labels: {} } };
    const ended = { metadata: { name: "afk-check-0a1b2c3d" }, spec: { nodeName: "n" }, status: { phase: "Succeeded", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } }] } };
    const created: Record<string, any>[] = [];
    const kube = {
      list: on([node]).list,
      create: async (p: string, body: Record<string, any>) => (p.endsWith("/pods") && created.push(body), body),
      get: async (p: string) => (p.endsWith("/pods/afk-check-0a1b2c3d") ? ended : null),
      text: async () => "ok\n",
      remove: async () => {},
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    const r = await agent.check({ ...args(4), cpuMillis: 4000 });
    expect(r.check).toMatchObject({ code: 0 });
    expect(counted(created[0])).toBeLessThanOrEqual(cpuRoom);
    expect(created[0].spec.containers.find((c: any) => c.name === "check").resources.limits.cpu).toBe("4000m");
    const across = checkResultOf(JSON.parse(JSON.stringify(r)));
    expect(across.clamped).toEqual({ declaredMillis: expect.any(Number), askedMillis: counted(created[0]) });
    // A pod that fits says nothing.
    expect((await agent.check({ ...args(2), cpuMillis: 1000 })).clamped).toBeUndefined();
  });
});
