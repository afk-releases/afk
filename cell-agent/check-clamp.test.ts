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
const { Agent, CHECK_ROOM_READ_MS, checkPod, clampPodMemory, podRoomBytes, readConfig, templateRequestBytes, bytesOf } = await import("./agent.mts");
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
