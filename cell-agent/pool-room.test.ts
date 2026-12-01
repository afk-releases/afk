import { describe, expect, it } from "vitest";
import { readEnvRoom } from "../src/lib/environments/pool-room.ts";
import { Agent, envRequestsOf, envRoomOf, podRequests, readConfig, type Kube } from "./agent.mts";

// The environments pool's room (AFK-4379): each node's attach limit as its
// CSINode says, the pool's most nodes as the chart says, every claim in the
// cell's environment namespaces whatever its phase, and the disks no claim
// names, which are another cell's.

const env = {
  CELL_NAME: "devsquad",
  CELL_NAMESPACE: "afk-cell-devsquad",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.devsquad.example.test",
  CELL_CLIENT_ROLE: "afk-cell-devsquad-client",
};

const disk = (pv: string) => ({ name: `kubernetes.io/csi/disk.csi.azure.com^/subscriptions/s/resourceGroups/g/providers/Microsoft.Compute/disks/${pv}`, devicePath: "" });
const node = {
  metadata: { name: "aks-envdevsquad-24717023-vmss00000g" },
  status: { volumesAttached: [disk("pvc-home"), disk("pvc-pg"), disk("pvc-vc"), disk("pvc-other")], allocatable: { cpu: "3860m", memory: "27516272Ki", "ephemeral-storage": "58901232748" } },
};
const pod = (requests: Record<string, string>[], opts: { init?: Record<string, string>[]; node?: string; phase?: string; selector?: Record<string, string> } = {}) => ({
  spec: {
    ...(opts.node ? { nodeName: opts.node } : {}),
    ...(opts.selector ? { nodeSelector: opts.selector } : {}),
    containers: requests.map((r) => ({ resources: { requests: r } })),
    initContainers: (opts.init ?? []).map((r) => ({ resources: { requests: r } })),
  },
  status: { phase: opts.phase ?? "Running" },
});
const csinode = { spec: { drivers: [{ name: "file.csi.azure.com" }, { name: "disk.csi.azure.com", allocatable: { count: 12 } }] } };
const ns = (product: string, environment: string) => ({ metadata: { name: `devsquad-${product}-${environment}`, labels: { "afk.dev-squad.com/product": product, "afk.dev-squad.com/environment": environment } } });
const claim = (volumeName?: string) => ({ spec: volumeName ? { volumeName } : {}, status: { phase: volumeName ? "Bound" : "Pending" } });

describe("the environments pool's room, as the agent reads it (AFK-4379)", () => {
  it("counts every claim, takes the disk driver's limit, and counts another cell's disks", () => {
    const room = envRoomOf(
      [node],
      [csinode],
      [
        { namespace: ns("afk", "integration"), claims: [claim("pvc-home"), claim("pvc-pg"), claim("pvc-vc"), claim(), claim("pvc-old-1"), claim("pvc-old-2")] },
        { namespace: ns("afk", "do-copy-0be3eff-1a09"), claims: [] },
      ],
      2,
    );
    expect(room).toEqual({
      perNode: 12,
      most: 2,
      nodes: 1,
      foreign: 1,
      namespaces: [
        { product: "afk", env: "integration", claims: 6 },
        { product: "afk", env: "do-copy-0be3eff-1a09", claims: 0 },
      ],
    });
  });

  it("says when each namespace was made, where Kubernetes says (AFK-10922)", () => {
    const made = { metadata: { ...ns("afk", "do-copy-0ada684-6b47").metadata, creationTimestamp: "2026-11-24T05:20:11Z" } };
    expect(envRoomOf([node], [csinode], [{ namespace: made, claims: [] }], 2).namespaces).toEqual([{ product: "afk", env: "do-copy-0ada684-6b47", claims: 0, createdAt: "2026-11-24T05:20:11Z" }]);
  });

  it("says no limit where no node is up", () => {
    expect(envRoomOf([], [], [], 2)).toMatchObject({ perNode: null, nodes: 0, foreign: 0 });
  });

  it("reads the pool's most from the chart, and none where it names none", () => {
    expect(readConfig({ ...env, CELL_ENV_MOST: "2" }).environmentsMost).toBe(2);
    expect(readConfig(env).environmentsMost).toBeNull();
    expect(readConfig({ ...env, CELL_ENV_MOST: "0" }).environmentsMost).toBeNull();
  });

  it("keeps every key through JSON and the hub's reader", () => {
    const room = envRoomOf([node], [csinode], [{ namespace: ns("afk", "integration"), claims: [claim("pvc-home")] }], 2);
    expect(readEnvRoom(JSON.parse(JSON.stringify(room)))).toEqual(room);
  });
});

describe("the agent's read of the pool's room (AFK-7685)", () => {
  const cfg = readConfig({ ...env, CELL_ENV_DOMAIN: "env.example.test", CELL_ENV_POOL: JSON.stringify({ key: "afk.dev-squad.com/pool", value: "environments" }), CELL_ENV_MOST: "2" });
  const live = ns("afk", "integration");
  const gone = { ...ns("afk", "do-copy-0be3eff-1a09"), status: { phase: "Terminating" } };
  const unbound = ns("afk", "do-copy-5d2c4e1-77b0");
  const agentOn = (refuse: Record<string, string>) => {
    const kube: Kube = {
      get: async (p) => (p.includes("/csinodes/") ? csinode : null),
      async list(p) {
        if (p.startsWith("/api/v1/nodes?")) return [node];
        if (p.startsWith("/api/v1/namespaces?")) return p.includes("checks") ? [] : [live, gone, unbound];
        if (p === "/api/v1/namespaces/kube-system/pods") return [pod([{ cpu: "40m", memory: "250Mi" }], { node: node.metadata.name })];
        if (p.endsWith("/pods")) return p.includes(live.metadata.name) ? [pod([{ cpu: "250m", memory: "1Gi", "ephemeral-storage": "1Gi" }])] : [];
        const name = /namespaces\/([^/]+)\/persistentvolumeclaims$/.exec(p)?.[1] ?? "";
        if (refuse[name]) throw new Error(`GET ${p}: ${refuse[name]}`);
        return name === live.metadata.name ? [claim("pvc-home"), claim("pvc-pg"), claim("pvc-vc")] : [];
      },
      text: async () => "",
      apply: async (_p, b) => b,
      create: async (_p, b) => b,
      patch: async (_p, b) => b,
      remove: async () => {},
    };
    return new Agent(cfg, kube);
  };

  it("leaves out a namespace that refuses its claims or is being torn down, rather than failing the read", async () => {
    const room = await agentOn({ [gone.metadata.name]: "500 the server is shutting down", [unbound.metadata.name]: "403 forbidden" }).poolRoom();
    expect(room).toEqual({
      perNode: 12,
      most: 2,
      nodes: 1,
      foreign: 1,
      namespaces: [{ product: "afk", env: "integration", claims: 3, requests: { cpuMillis: 250, memoryBytes: 1024 ** 3, diskBytes: 1024 ** 3 } }],
      requests: { node: { cpuMillis: 3860, memoryBytes: 27516272 * 1024, diskBytes: 58901232748 }, others: { cpuMillis: 40, memoryBytes: 250 * 1024 ** 2, diskBytes: 0 }, replays: false, replaying: { cpuMillis: 0, memoryBytes: 0, diskBytes: 0 } },
    });
  });

  it("leaves out a namespace whose claims are gone", async () => {
    const room = await agentOn({ [unbound.metadata.name]: "404 not found" }).poolRoom();
    expect(room.namespaces.map((n) => n.env)).toEqual(["integration", "do-copy-0be3eff-1a09"]);
  });

  it("still fails the read where a live namespace refuses for any other reason", async () => {
    await expect(agentOn({ [unbound.metadata.name]: "500 etcd timed out" }).poolRoom()).rejects.toThrow(/500 etcd/);
  });
});

describe("the environments pool's room by request, as the agent reads it (AFK-8179)", () => {
  const pool = { nodeSelector: {}, toleration: { key: "afk.dev-squad.com/environments", value: "devsquad" } };

  it("counts a pod as the scheduler does: its containers together, or its largest init container, and nothing once it has finished", () => {
    expect(podRequests(pod([{ cpu: "250m", memory: "1Gi", "ephemeral-storage": "1Gi" }], { init: [{ cpu: "100m", memory: "128Mi" }, { cpu: "250m", memory: "512Mi" }] }))).toEqual({
      cpuMillis: 250,
      memoryBytes: 1024 ** 3,
      diskBytes: 1024 ** 3,
    });
    expect(podRequests(pod([{ cpu: "25m", memory: "96Mi" }], { init: [{ cpu: "100m", memory: "128Mi" }] }))).toEqual({ cpuMillis: 100, memoryBytes: 128 * 1024 ** 2, diskBytes: 0 });
    expect(podRequests(pod([{ cpu: "1.5", memory: "1G" }, { cpu: "500m" }]))).toEqual({ cpuMillis: 2000, memoryBytes: 1e9, diskBytes: 0 });
    expect(podRequests(pod([{ cpu: "2" }], { phase: "Succeeded" }))).toEqual({ cpuMillis: 0, memoryBytes: 0, diskBytes: 0 });
  });

  it("takes the least node, and counts the others on its nodes or waiting for one, never those elsewhere", () => {
    const small = { metadata: { name: "n2" }, status: { allocatable: { cpu: "3", memory: "20Gi", "ephemeral-storage": "50G" } } };
    const r = envRequestsOf(
      [node, small],
      [
        pod([{ cpu: "40m", memory: "250Mi" }], { node: "n2" }),
        pod([{ cpu: "2500m", memory: "8Gi" }, { cpu: "500m", memory: "1Gi" }], { selector: { "afk.dev-squad.com/environments": "devsquad" } }),
        pod([{ cpu: "1" }], { node: "aks-celldevsquad-0" }),
        pod([{ cpu: "1" }], { selector: { "afk.dev-squad.com/checks": "devsquad" } }),
      ],
      pool,
      true,
    );
    expect(r).toEqual({ node: { cpuMillis: 3000, memoryBytes: 20 * 1024 ** 3, diskBytes: 50e9 }, others: { cpuMillis: 3040, memoryBytes: 9 * 1024 ** 3 + 250 * 1024 ** 2, diskBytes: 0 }, replays: true, replaying: { cpuMillis: 0, memoryBytes: 0, diskBytes: 0 } });
    expect(envRequestsOf([], [], pool, false).node).toBeNull();
  });

  it("keeps the requests through JSON and the hub's reader", () => {
    const room = { ...envRoomOf([node], [csinode], [{ namespace: ns("afk", "integration"), claims: [claim("pvc-home")], pods: [pod([{ cpu: "250m" }])] }], 2), requests: envRequestsOf([node], [], pool, true) };
    expect(readEnvRoom(JSON.parse(JSON.stringify(room)))).toEqual(room);
  });
});

describe("what replays running hold on the pool, as the agent reads it (AFK-9160)", () => {
  const pool = { key: "afk.dev-squad.com/environments", value: "devsquad" };
  const cfg = readConfig({
    ...env,
    CELL_ENV_DOMAIN: "env.example.test",
    CELL_ENV_POOL: JSON.stringify(pool),
    CELL_ENV_MOST: "2",
  });
  const live = ns("afk", "integration");
  const checksOf = (client: string) => ({ metadata: { name: `devsquad-${client}-checks`, labels: { "afk.dev-squad.com/purpose": "checks" } } });
  const replayPod = pod([{ cpu: "2500m", memory: "8Gi" }, { cpu: "50m", memory: "64Mi" }], { node: node.metadata.name });
  const elsewhere = pod([{ cpu: "1" }], { node: "aks-celldevsquad-0" });
  const done = pod([{ cpu: "2" }], { node: node.metadata.name, phase: "Succeeded" });
  const reads: string[] = [];
  /** Answers only the reads the pool's room made before this change, and refuses (403) every other, as the cell's roles would (AFK-8268). */
  const kube: Kube = {
    async get(p) {
      reads.push(`get ${p}`);
      if (p === `/apis/storage.k8s.io/v1/csinodes/${node.metadata.name}`) return csinode;
      throw new Error(`GET ${p}: 403 forbidden`);
    },
    async list(p) {
      reads.push(`list ${p}`);
      if (p.startsWith("/api/v1/nodes?labelSelector=")) return [node];
      if (p.startsWith("/api/v1/namespaces?labelSelector=")) return decodeURIComponent(p).includes("=checks") ? [checksOf("one"), checksOf("two")] : [live];
      if (p === "/api/v1/namespaces/kube-system/pods") return [pod([{ cpu: "40m", memory: "250Mi" }], { node: node.metadata.name })];
      if (p === `/api/v1/namespaces/${live.metadata.name}/persistentvolumeclaims`) return [claim("pvc-home")];
      if (p === `/api/v1/namespaces/${live.metadata.name}/pods`) return [pod([{ cpu: "250m" }])];
      if (p === "/api/v1/namespaces/devsquad-one-checks/pods") return [replayPod, done];
      if (p === "/api/v1/namespaces/devsquad-two-checks/pods") return [elsewhere];
      throw new Error(`GET ${p}: 403 forbidden`);
    },
    text: async (p) => {
      throw new Error(`GET ${p}: 403 forbidden`);
    },
    apply: async (p) => {
      throw new Error(`PATCH ${p}: 403 forbidden`);
    },
    create: async (p) => {
      throw new Error(`POST ${p}: 403 forbidden`);
    },
    patch: async (p) => {
      throw new Error(`PATCH ${p}: 403 forbidden`);
    },
    remove: async (p) => {
      throw new Error(`DELETE ${p}: 403 forbidden`);
    },
  };

  it("counts every client's checks-namespace pods on the pool as replaying, inside the others, with no read of a new kind", async () => {
    const room = await new Agent(cfg, kube).poolRoom();
    expect(room.requests).toEqual({
      node: { cpuMillis: 3860, memoryBytes: 27516272 * 1024, diskBytes: 58901232748 },
      others: { cpuMillis: 40 + 2550, memoryBytes: 250 * 1024 ** 2 + 8 * 1024 ** 3 + 64 * 1024 ** 2, diskBytes: 0 },
      replays: false,
      replaying: { cpuMillis: 2550, memoryBytes: 8 * 1024 ** 3 + 64 * 1024 ** 2, diskBytes: 0 },
    });
    // A refused read of a checks namespace's pods would count nothing, silently: the reads are exactly those the room made before.
    expect(reads.map((r) => r.replace(/\?.*/, "?"))).toEqual([
      "list /api/v1/nodes?",
      `get /apis/storage.k8s.io/v1/csinodes/${node.metadata.name}`,
      "list /api/v1/namespaces?",
      `list /api/v1/namespaces/${live.metadata.name}/persistentvolumeclaims`,
      `list /api/v1/namespaces/${live.metadata.name}/pods`,
      "list /api/v1/namespaces?",
      "list /api/v1/namespaces/kube-system/pods",
      "list /api/v1/namespaces/devsquad-one-checks/pods",
      "list /api/v1/namespaces/devsquad-two-checks/pods",
    ]);
    expect(readEnvRoom(JSON.parse(JSON.stringify(room))).requests).toEqual(room.requests);
  });
});
