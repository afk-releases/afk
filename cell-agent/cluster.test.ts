import { describe, expect, it, vi } from "vitest";

/**
 * What a cell's cluster can do (AFK-2628), as its agent reads it: the
 * nodes and version, its probe pod run against a fake cluster, a fence that
 * doesn't grant the reads yet, and a session's resize in place.
 */

// Read at import, so set first: quick reads.
vi.stubEnv("CELL_PROBE_READ_MS", "1");
vi.stubEnv("CELL_PROBE_START_MS", "200");
vi.stubEnv("CELL_PROBE_RESIZE_MS", "200");
const { Agent, clusterWorkloads, daemonBytesByNode, daemonLands, readConfig, workloadBytesByNode, probeKey, resizePending, templateRequestBytes, withMemoryRequest } = await import("./agent.mts");
const { clusterNodes, clusterPods, NODE_PODS, carriedImageVolumes, imageVolumeFinding, imageVolumeWords, kernelKeepsPeak, keptImageVolume, nodesKeepPeaks, PROBE_IMAGE_MOUNT, PROBE_POD, probeImageVolumes, probePeaks, probePod, probeReading, probeSwap, probeThrottling, roleResizes, serverVersion } = await import("./templates.mts");
const { bytesOf } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const GiB = 1024 ** 3;
const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/pool": "cell" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
  CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi" }),
};
const cfg = readConfig(env);
const k8sNode = (name: string, labels: Record<string, string>, over: Record<string, any> = {}) => ({
  metadata: { name, labels },
  status: { capacity: { memory: "12Gi" }, allocatable: { memory: "11Gi" }, nodeInfo: { kubeletVersion: "v1.36.4", swap: { capacity: 0 } } },
  ...over,
});
const POOL = { "afk.dev-squad.com/pool": "cell" };

/**
 * A cluster that answers like one: its nodes, its version, the probe pod's
 * log, its resize, the client role, and a session's pod and Sandbox. A path
 * in `refuse` answers 403 as an old fence's RBAC would.
 */
function fakeCluster(o: { nodes?: any[]; daemonSets?: any[]; deployments?: any[]; statefulSets?: any[]; cnpg?: any[]; clientNamespaces?: string[]; log?: string; resizes?: boolean; role?: any; refuse?: RegExp; pending?: "Deferred" | "Infeasible"; dropsImages?: boolean } = {}) {
  const objects = new Map<string, any>();
  const calls: { verb: string; path: string; body?: any; type?: string }[] = [];
  const forbid = (verb: string, path: string) => {
    calls.push({ verb, path });
    if (o.refuse?.test(`${verb} ${path}`)) throw new Error(`${verb} ${path}: 403 forbidden`);
  };
  const probe = `/api/v1/namespaces/${cfg.namespace}/pods/${PROBE_POD}`;
  const kube: Kube = {
    async get(p) {
      forbid("GET", p);
      if (p === "/version") return { gitVersion: "v1.36.4" };
      if (p.startsWith("/apis/rbac.authorization.k8s.io/v1/clusterroles/")) return o.role ?? null;
      return objects.get(p) ?? null;
    },
    async list(p) {
      forbid("LIST", p);
      if (p.startsWith("/api/v1/nodes")) return o.nodes ?? [k8sNode("n1", POOL)];
      if (p === "/apis/apps/v1/daemonsets") return o.daemonSets ?? [];
      if (p === "/apis/apps/v1/deployments") return o.deployments ?? [];
      if (p === "/apis/apps/v1/statefulsets") return o.statefulSets ?? [];
      if (p === "/apis/postgresql.cnpg.io/v1/clusters") {
        if (!o.cnpg) throw new Error(`GET ${p}: 404 not found`);
        return o.cnpg;
      }
      if (p.startsWith("/api/v1/namespaces?labelSelector=")) return (o.clientNamespaces ?? []).map((name) => ({ metadata: { name } }));
      return [];
    },
    async create(p, body) {
      forbid("POST", p);
      // As an API server with the ImageVolume gate off (AFK-10743): each image volume an emptyDir.
      const made = o.dropsImages && body.spec?.volumes ? { ...body, spec: { ...body.spec, volumes: body.spec.volumes.map((v: any) => (v.image ? { name: v.name, emptyDir: {} } : v)) } } : body;
      objects.set(`${p}/${body.metadata.name}`, { ...made, status: { phase: "Running" } });
      return made;
    },
    async apply(p, body) {
      return body;
    },
    async patch(p, body, type) {
      forbid("PATCH", p);
      calls.push({ verb: "PATCH", path: p, body, type });
      if (p.endsWith("/resize")) {
        const pod = objects.get(p.slice(0, -"/resize".length));
        const res = body.spec.containers[0].resources;
        if (o.pending) pod.status = { ...pod.status, conditions: [{ type: "PodResizePending", status: "True", reason: o.pending }] };
        else if (o.resizes !== false) pod.status = { ...pod.status, containerStatuses: [{ name: body.spec.containers[0].name, resources: res }] };
      }
      return body;
    },
    async remove(p) {
      forbid("DELETE", p);
      objects.delete(p);
    },
    async text(p) {
      forbid("GET", p);
      return p.startsWith(`${probe}/log`) ? (o.log ?? "probe high=max swap=0 max=67108864\n") : "";
    },
  };
  return { kube, objects, calls, probe };
}

const settle = async (a: InstanceType<typeof Agent>) => {
  await a.readCluster();
  await a.probing;
  return a.cluster!;
};

describe("the probe pod", () => {
  it("is Burstable, on the cell's pool, reaching and mounting nothing, resizable without a restart", () => {
    const pod = probePod({ ...cfg, sandbox: { runtimeClass: "kata-vm-isolation" } as any });
    const [c] = pod.spec.containers;
    expect(pod.metadata).toMatchObject({ name: PROBE_POD, namespace: "afk-cell-fixture" });
    expect(c.resources.requests.memory).not.toBe(c.resources.limits.memory);
    expect(c.resizePolicy).toEqual([{ resourceName: "memory", restartPolicy: "NotRequired" }]);
    expect(pod.spec.nodeSelector).toEqual(POOL);
    expect(pod.spec.tolerations[0]).toMatchObject({ key: "afk.dev-squad.com/cell", value: "fixture" });
    expect(pod.spec.runtimeClassName).toBe("kata-vm-isolation");
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.volumes).toBeUndefined();
    expect(c.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true });
  });

  it("mounts its own image as an image volume, as a session's pod mounts the runner's, but not on a sandboxed cell (AFK-10743)", () => {
    const pod = probePod(cfg);
    expect(pod.spec.volumes).toEqual([{ name: "probe-image", image: { reference: cfg.nodeImage, pullPolicy: "IfNotPresent" } }]);
    expect(pod.spec.containers[0].volumeMounts).toEqual([{ name: "probe-image", mountPath: PROBE_IMAGE_MOUNT, readOnly: true }]);
    expect(probePod({ ...cfg, sandbox: { runtimeClass: "kata-vm-isolation" } as any }).spec.containers[0].volumeMounts).toBeUndefined();
  });

  it("reads whether its image volume mounted: from the pod the API server made, then from the mount (AFK-10743)", () => {
    expect(probeReading("probe high=max swap=0 max=67108864 peak=4096 image=no\n")).toEqual({ high: "max", swap: "0", max: "67108864", peak: "4096", image: "no" });
    const asked = probePod(cfg);
    const dropped = { spec: { ...asked.spec, volumes: [{ name: "probe-image", emptyDir: {} }] } };
    expect([keptImageVolume(asked, asked), keptImageVolume(asked, dropped), keptImageVolume(asked, null), keptImageVolume({ spec: {} }, asked)]).toEqual([true, false, null, null]);
    expect([probeImageVolumes("yes", true), probeImageVolumes("no", true), probeImageVolumes("?", true), probeImageVolumes(undefined, true)]).toEqual([true, false, false, null]);
    // Dropped by the API server, it is no whatever the mount says; asked none, unknown.
    expect([probeImageVolumes("yes", false), probeImageVolumes(undefined, false), probeImageVolumes("yes", null)]).toEqual([false, false, null]);
  });

  it("reports and words its image volume finding, and none on a sandboxed cell (AFK-10743)", () => {
    expect([imageVolumeFinding(null, false), imageVolumeFinding({ runtimeClass: "kata-vm-isolation" }, false)]).toEqual([{ imageVolumes: false }, {}]);
    expect([carriedImageVolumes({ imageVolumes: null }), carriedImageVolumes({}), carriedImageVolumes(null)]).toEqual([{ imageVolumes: null }, {}, {}]);
    expect([imageVolumeWords({ imageVolumes: true }), imageVolumeWords({ imageVolumes: null }), imageVolumeWords({})]).toEqual([", image volumes true", ", image volumes unknown", ""]);
  });

  it("reads whether its cgroup keeps memory.peak, and which kernels do (AFK-6628)", () => {
    expect(probeReading("probe high=max swap=0 max=67108864 peak=?\n")).toEqual({ high: "max", swap: "0", max: "67108864", peak: "?" });
    expect([probePeaks("4096", "67108864"), probePeaks("?", "67108864"), probePeaks("?", "?"), probePeaks(undefined, "67108864")]).toEqual([true, false, null, null]);
    expect([kernelKeepsPeak("5.15.0-125-generic"), kernelKeepsPeak("5.19.0"), kernelKeepsPeak("6.6.92.2-2.azl3"), kernelKeepsPeak("weird")]).toEqual([false, true, true, null]);
    expect([nodesKeepPeaks([{ kernel: "6.8.0" }, { kernel: "5.15.0" }]), nodesKeepPeaks([{ kernel: "6.8.0" }, {}]), nodesKeepPeaks([{}])]).toEqual([false, true, null]);
  });

  it("reads throttling and swap off its cgroup", () => {
    expect(probeReading("noise\nprobe high=1048576 swap=278921216 max=67108864\n")).toEqual({ high: "1048576", swap: "278921216", max: "67108864" });
    expect(probeReading("nothing yet")).toBeNull();
    expect([probeThrottling("max"), probeThrottling("993001472"), probeThrottling("?")]).toEqual([false, true, null]);
    expect(probeSwap("278921216", [8 * GiB])).toBe("limited");
    expect(probeSwap("0", [8 * GiB])).toBe("none");
    expect(probeSwap("max", [0, 0])).toBe("none");
    expect(probeSwap("max", [])).toBeNull();
  });
});

describe("its cluster's nodes and version", () => {
  it("are its pools' nodes, each with its live allocatable, its steady pool apart", () => {
    const steadyCfg = { ...cfg, steady: { nodeSelector: { "afk.dev-squad.com/pool": "steady" }, toleration: null } };
    const nodes = clusterNodes(
      [
        k8sNode("b", POOL),
        k8sNode("a", { "afk.dev-squad.com/pool": "steady" }),
        k8sNode("hub", { "afk.dev-squad.com/pool": "hub" }),
        k8sNode("going", POOL, { metadata: { name: "going", labels: POOL, deletionTimestamp: "x" } }),
      ],
      steadyCfg,
      bytesOf,
    );
    expect(nodes).toEqual([
      { name: "a", pool: "steady", kubelet: "v1.36.4", capacityBytes: 12 * GiB, allocatableBytes: 11 * GiB, swapBytes: 0 },
      { name: "b", pool: "burst", kubelet: "v1.36.4", capacityBytes: 12 * GiB, allocatableBytes: 11 * GiB, swapBytes: 0 },
    ]);
  });

  it("are every node of its pools, however many, since the hub's read of the hello bounds the list (AFK-8992)", () => {
    const many = Array.from({ length: 150 }, (_, i) => k8sNode(`n${String(i).padStart(3, "0")}`, POOL));
    expect(clusterNodes(many, cfg, bytesOf)).toHaveLength(150);
  });

  it("count the pods its pools' nodes run, each node once, as their kubelets report them (AFK-8992)", () => {
    const steadyCfg = { ...cfg, steady: { nodeSelector: { "afk.dev-squad.com/pool": "steady" }, toleration: null } };
    const pods = (name: string, labels: Record<string, string>, n: unknown, over: Record<string, any> = {}) =>
      k8sNode(name, labels, { status: { allocatable: { memory: "11Gi", pods: n } }, ...over });
    const nodes = [
      pods("b", POOL, "250"),
      pods("a", { "afk.dev-squad.com/pool": "steady" }, "110"),
      pods("hub", { "afk.dev-squad.com/pool": "hub" }, "250"),
      pods("going", POOL, "250", { metadata: { name: "going", labels: POOL, deletionTimestamp: "x" } }),
      pods("odd", POOL, "lots"),
    ];
    expect(clusterPods(nodes, steadyCfg)).toBe(360);
    // One node in both pools, as staging's system node is, counts once.
    expect(clusterPods([pods("system", POOL, "250")], { ...cfg, steady: { nodeSelector: POOL, toleration: null } })).toBe(250);
    expect(clusterPods([], cfg)).toBe(0);
  });

  it("set the sessions pod limit where no pool is sized: never below one node's, and kept through a read that finds none (AFK-8992)", async () => {
    const pods = (n: string) => k8sNode("n1", POOL, { status: { allocatable: { memory: "11Gi", pods: n } } });
    const nodes = [pods("250"), { ...pods("250"), metadata: { name: "n2", labels: POOL } }];
    const agent = new Agent(cfg, fakeCluster({ nodes }).kube);
    expect(agent.nodePods).toBe(NODE_PODS);
    await agent.readCluster();
    expect(agent.nodePods).toBe(500);
    // A read that finds no node, as a failed list gives, keeps the last figure.
    nodes.splice(0);
    await agent.readCluster();
    expect(agent.nodePods).toBe(500);
    // A pool at one small node still leaves room for one node's pods, so a pod the quota counts never stops it growing.
    nodes.push(pods("30"));
    await agent.readCluster();
    expect(agent.nodePods).toBe(NODE_PODS);
  });

  it("are every node where the cell names no selector, as the local sample's", () => {
    expect(clusterNodes([k8sNode("afk-local-control-plane", {})], { nodeSelector: {} }, bytesOf).map((n) => n.pool)).toEqual(["burst"]);
  });

  it("read the server's version as major.minor.patch", () => {
    expect(serverVersion({ gitVersion: "v1.36.4+aks.1" })).toBe("1.36.4");
    expect(serverVersion(null)).toBeNull();
  });
});

describe("what its nodes' DaemonSets take of them (AFK-6479)", () => {
  const TAINT = { key: "afk.dev-squad.com/cell", value: "fixture", effect: "NoSchedule" };
  const tainted = (name: string, over: Record<string, any> = {}) => k8sNode(name, { ...POOL, "kubernetes.io/arch": "amd64" }, { spec: { taints: [TAINT] }, ...over });
  const ds = (name: string, spec: Record<string, any>) => ({ metadata: { name }, spec: { template: { spec } } });
  const box = (memory?: string, limit?: string) => ({ name: "c", resources: { ...(memory ? { requests: { memory } } : {}), ...(limit ? { limits: { memory: limit } } : {}) } });

  it("counts a DaemonSet's containers' and native sidecars' requests, a limit standing in for none, or its largest init where that is more", () => {
    expect(templateRequestBytes({ spec: { containers: [box("100Mi"), box(undefined, "50Mi"), box()] } }, bytesOf)).toBe(150 * 1024 ** 2);
    expect(templateRequestBytes({ spec: { containers: [box("100Mi")], initContainers: [{ ...box("30Mi"), restartPolicy: "Always" }, box("20Mi")] } }, bytesOf)).toBe(130 * 1024 ** 2);
    expect(templateRequestBytes({ spec: { containers: [box("100Mi")], initContainers: [box("1Gi")], overhead: { memory: "10Mi" } } }, bytesOf)).toBe(GiB + 10 * 1024 ** 2);
  });

  it("lands one on a node by its nodeSelector, its required node affinity and its tolerations, as the scheduler does", () => {
    const n = tainted("n1");
    expect(daemonLands({ spec: { tolerations: [{ operator: "Exists" }] } }, n)).toBe(true);
    expect(daemonLands({ spec: {} }, n)).toBe(false);
    expect(daemonLands({ spec: { tolerations: [{ key: TAINT.key, operator: "Equal", value: "fixture", effect: "NoSchedule" }] } }, n)).toBe(true);
    expect(daemonLands({ spec: { tolerations: [{ key: TAINT.key, operator: "Equal", value: "other" }] } }, n)).toBe(false);
    expect(daemonLands({ spec: { tolerations: [{ key: TAINT.key, operator: "Exists" }], nodeSelector: { "kubernetes.io/arch": "arm64" } } }, n)).toBe(false);
    const affinity = (expr: Record<string, any>) => ({ nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [expr] }] } } });
    const tol = [{ operator: "Exists" }];
    expect(daemonLands({ spec: { tolerations: tol, affinity: affinity({ key: "kubernetes.io/arch", operator: "In", values: ["amd64"] }) } }, n)).toBe(true);
    expect(daemonLands({ spec: { tolerations: tol, affinity: affinity({ key: "kubernetes.io/arch", operator: "NotIn", values: ["amd64"] }) } }, n)).toBe(false);
    expect(daemonLands({ spec: { tolerations: tol, affinity: affinity({ key: "eks.amazonaws.com/compute-type", operator: "DoesNotExist" }) } }, n)).toBe(true);
    // The node's own condition taints are the DaemonSet controller's to tolerate, never a pool's.
    expect(daemonLands({ spec: {} }, k8sNode("n2", POOL, { spec: { taints: [{ key: "node.kubernetes.io/not-ready", effect: "NoExecute" }, { key: "x", effect: "PreferNoSchedule" }] } }))).toBe(true);
  });

  it("sums, per node of its pools, the DaemonSets that land there", () => {
    const sets = [
      ds("kube-proxy", { tolerations: [{ operator: "Exists" }], containers: [box("128Mi")] }),
      ds("csi", { tolerations: [{ operator: "Exists" }], containers: [box("256Mi"), box("64Mi")] }),
      ds("untolerated", { containers: [box("1Gi")] }),
      { metadata: { name: "going", deletionTimestamp: "x" }, spec: { template: { spec: { tolerations: [{ operator: "Exists" }], containers: [box("1Gi")] } } } },
    ];
    const by = daemonBytesByNode(sets, [tainted("n1"), k8sNode("n2", POOL), k8sNode("hub", {})], ["n1", "n2"], bytesOf);
    expect([...by]).toEqual([
      ["n1", 448 * 1024 ** 2],
      ["n2", GiB + 448 * 1024 ** 2],
    ]);
  });

  it("reports each node's figure on its cluster, and nothing of the DaemonSets but it", async () => {
    const c = fakeCluster({ nodes: [tainted("n1")], daemonSets: [ds("kube-proxy", { tolerations: [{ operator: "Exists" }], containers: [{ ...box("768Mi"), env: [{ name: "TOKEN", value: "s3cret" }] }] })] });
    const found = await settle(new Agent(cfg, c.kube));
    expect(found.nodes).toEqual([{ name: "n1", pool: "burst", kubelet: "v1.36.4", capacityBytes: 12 * GiB, allocatableBytes: 11 * GiB, daemonBytes: 768 * 1024 ** 2, workloadBytes: 0, swapBytes: 0, allocatableMillis: 0, daemonMillis: 0, workloadMillis: 0 }]);
    expect(JSON.stringify(found)).not.toMatch(/s3cret|kube-proxy/);
    // As the hub reads it off the wire: the figure where read, unread where refused.
    const { readCellCluster } = await import("../src/lib/cells/cluster.ts");
    expect(readCellCluster(JSON.parse(JSON.stringify(found)))!.nodes.map((n) => n.daemonBytes)).toEqual([768 * 1024 ** 2]);
    const refused = await settle(new Agent(cfg, fakeCluster({ nodes: [tainted("n1")], refuse: /^LIST \/apis\/apps\/v1\/daemonsets/ }).kube));
    expect(readCellCluster(JSON.parse(JSON.stringify(refused)))!.nodes.map((n) => n.daemonBytes)).toEqual([undefined]);
  });

  it("leaves them unread where its fence refuses the read, and never asks where it runs no sessions", async () => {
    const refused = fakeCluster({ refuse: /^LIST \/apis\/apps\/v1\/daemonsets/ });
    expect((await settle(new Agent(cfg, refused.kube))).nodes.map((n) => n.daemonBytes)).toEqual([undefined]);
    const sessionless = fakeCluster();
    const { CELL_SESSIONS: _, ...rest } = env;
    const found = await settle(new Agent(readConfig(rest), sessionless.kube));
    expect(found.nodes.map((n) => n.daemonBytes)).toEqual([undefined]);
    expect(sessionless.calls.some((x) => x.path.includes("daemonsets"))).toBe(false);
  });
});

describe("what the cluster's own workloads take of its nodes (AFK-10742)", () => {
  const box = (memory: string) => ({ name: "c", resources: { requests: { memory } } });
  const set = (namespace: string, name: string, spec: Record<string, any>, replicas?: number) => ({ metadata: { namespace, name }, spec: { ...(replicas === undefined ? {} : { replicas }), template: { spec } } });
  const pg = (namespace: string, instances: number, memory: string, affinity?: Record<string, any>) => ({ metadata: { namespace, name: "afk-pg" }, spec: { instances, resources: { requests: { memory }, limits: { memory } }, ...(affinity ? { affinity } : {}) } });

  it("reads Deployments, StatefulSets and CloudNativePG clusters as their pods, and none being deleted or at no replicas", () => {
    const ws = clusterWorkloads(
      [set("afk", "afk-hub", { containers: [box("2Gi")] }), set("afk", "zot", { containers: [box("1Gi")] }, 2), set("afk", "idle", { containers: [box("1Gi")] }, 0), { ...set("afk", "going", { containers: [box("1Gi")] }), metadata: { namespace: "afk", name: "going", deletionTimestamp: "x" } }],
      [pg("afk", 1, "3Gi", { nodeSelector: { pool: "system" } })],
    );
    expect(ws.map((w) => [w.namespace, w.replicas])).toEqual([["afk", 1], ["afk", 2], ["afk", 1]]);
    expect(ws[2].template).toEqual({ spec: { nodeSelector: { pool: "system" }, tolerations: undefined, containers: [{ resources: { requests: { memory: "3Gi" }, limits: { memory: "3Gi" } } }] } });
  });

  it("sums, per node of a one-node pool, every pod of each that could land there", () => {
    const ws = clusterWorkloads([set("afk", "afk-hub", { containers: [box("2Gi")] }), set("afk", "zot", { containers: [box("1Gi")] }, 2), set("x", "elsewhere", { nodeSelector: { pool: "system" }, containers: [box("4Gi")] })], [pg("afk", 1, "3Gi")]);
    const by = workloadBytesByNode(ws, [k8sNode("n1", POOL), k8sNode("sys", { pool: "system" }, { spec: { taints: [{ key: "system", effect: "NoSchedule" }] } })], ["n1"], bytesOf);
    expect([...by]).toEqual([["n1", 7 * GiB]]);
  });

  it("counts kubeadm's etcd on a control-plane node that runs pods, as a kind node does, which no workload says", () => {
    const kind = k8sNode("afk-local-control-plane", { ...POOL, "node-role.kubernetes.io/control-plane": "" });
    const ws = clusterWorkloads([set("afk", "afk-hub", { containers: [box("2Gi")] })], []);
    expect([...workloadBytesByNode(ws, [kind], ["afk-local-control-plane"], bytesOf)]).toEqual([["afk-local-control-plane", 2 * GiB + 100 * 1024 ** 2]]);
    expect([...workloadBytesByNode([], [k8sNode("n1", POOL)], ["n1"], bytesOf)]).toEqual([["n1", 0]]);
  });

  it("spreads them over a pool of two nodes as the scheduler does, so the largest node isn't left holding what the other could take", () => {
    // Two 26 GiB nodes shared with a hub and a cell, as a staging cell's.
    const big = (name: string) => k8sNode(name, POOL, { status: { capacity: { memory: "27Gi" }, allocatable: { memory: "26Gi" }, nodeInfo: { kubeletVersion: "v1.36.4", swap: { capacity: 0 } } } });
    const ws = clusterWorkloads([set("afk", "afk-hub", { containers: [box("6Gi")] }), set("afk", "zot", { containers: [box("2Gi")] }), set("afk-cell-stg", "agent", { containers: [box("1Gi")] }), set("afk", "openbao", { containers: [box("1Gi")] }, 3)], [pg("afk", 1, "3Gi")]);
    const by = workloadBytesByNode(ws, [big("a"), big("b")], ["a", "b"], bytesOf, new Map([["a", GiB]]));
    // 15 GiB in all: 6 to the freer b, then 3 and 2 and 1 to a, 1 to b, 1 to a, 1 to b: a holds 7 beside its 1 GiB of DaemonSets, b 8.
    expect([...by]).toEqual([["a", 7 * GiB], ["b", 8 * GiB]]);
    expect(Math.max(...[...by].map(([n, b]) => 26 * GiB - b - (n === "a" ? GiB : 0)))).toBe(18 * GiB);
  });

  it("reports each node's figure on its cluster, leaving its clients' namespaces out, and nothing of the workloads but it", async () => {
    const c = fakeCluster({
      deployments: [set("afk", "afk-hub", { containers: [{ ...box("2Gi"), env: [{ name: "TOKEN", value: "s3cret" }] }] }), set("afk-c-fixture-env", "shop", { containers: [box("8Gi")] })],
      statefulSets: [set("afk-cell-local", "zot", { containers: [box("1Gi")] })],
      cnpg: [pg("afk", 1, "3Gi")],
      clientNamespaces: ["afk-c-fixture-env"],
    });
    const found = await settle(new Agent(cfg, c.kube));
    expect(found.nodes.map((n) => n.workloadBytes)).toEqual([6 * GiB]);
    expect(JSON.stringify(found)).not.toMatch(/s3cret|afk-hub|afk-pg/);
    const { readCellCluster } = await import("../src/lib/cells/cluster.ts");
    expect(readCellCluster(JSON.parse(JSON.stringify(found)))!.nodes.map((n) => n.workloadBytes)).toEqual([6 * GiB]);
    // A cluster without CloudNativePG counts the rest.
    const plain = await settle(new Agent(cfg, fakeCluster({ deployments: [set("afk", "afk-hub", { containers: [box("2Gi")] })] }).kube));
    expect(plain.nodes.map((n) => n.workloadBytes)).toEqual([2 * GiB]);
  });

  it("leaves them unread where its fence refuses the read, and never asks where it runs no sessions", async () => {
    const refused = fakeCluster({ deployments: [set("afk", "afk-hub", { containers: [box("2Gi")] })], refuse: /^LIST \/apis\/apps\/v1\/(deployments|statefulsets)/ });
    expect((await settle(new Agent(cfg, refused.kube))).nodes.map((n) => n.workloadBytes)).toEqual([undefined]);
    const sessionless = fakeCluster();
    const { CELL_SESSIONS: _, ...rest } = env;
    await settle(new Agent(readConfig(rest), sessionless.kube));
    expect(sessionless.calls.some((x) => /deployments|statefulsets|cnpg/.test(x.path))).toBe(false);
  });
});

describe("what CPU its nodes give a session (AFK-13336)", () => {
  const cpuBox = (cpu: string) => ({ name: "c", resources: { requests: { cpu, memory: "64Mi" } } });
  const deployment = (namespace: string, name: string, cpu: string) => ({ metadata: { namespace, name }, spec: { template: { spec: { containers: [cpuBox(cpu)] } } } });
  const kind = (over: Record<string, any> = {}) =>
    k8sNode("afk-local-control-plane", { ...POOL, "node-role.kubernetes.io/control-plane": "" }, { status: { capacity: { memory: "20Gi", cpu: "6" }, allocatable: { memory: "19Gi", cpu: "6" }, nodeInfo: { kubeletVersion: "v1.36.4", swap: { capacity: 0 } } }, ...over });

  it("reports each node's allocatable CPU, its DaemonSets' requests and its share of the cluster's own workloads, a control plane's static pods among them", async () => {
    const c = fakeCluster({
      nodes: [kind()],
      daemonSets: [{ metadata: { name: "kindnet" }, spec: { template: { spec: { tolerations: [{ operator: "Exists" }], containers: [cpuBox("100m")] } } } }],
      deployments: [deployment("afk", "afk-hub", "1"), deployment("afk-c-fixture-env", "shop", "2")],
      clientNamespaces: ["afk-c-fixture-env"],
    });
    const found = await settle(new Agent(cfg, c.kube));
    expect(found.nodes.map((n) => [n.allocatableMillis, n.daemonMillis, n.workloadMillis])).toEqual([[6000, 100, 1000 + 650]]);
    const { readCellCluster, liveCpuRoom } = await import("../src/lib/cells/cluster.ts");
    const read = readCellCluster(JSON.parse(JSON.stringify(found)))!;
    expect(read.nodes.map((n) => [n.allocatableMillis, n.daemonMillis, n.workloadMillis])).toEqual([[6000, 100, 1650]]);
    expect(liveCpuRoom(read, ["burst"])).toBe(6000 - 100 - 1650);
  });

  it("leaves the DaemonSets' and workloads' CPU unread where its fence refuses the read, so the hub clamps nothing by it", async () => {
    const refused = await settle(new Agent(cfg, fakeCluster({ nodes: [kind()], refuse: /^LIST \/apis\/apps\/v1\/(daemonsets|deployments|statefulsets)/ }).kube));
    expect(refused.nodes.map((n) => [n.allocatableMillis, n.daemonMillis, n.workloadMillis])).toEqual([[6000, undefined, undefined]]);
    const { readCellCluster, liveCpuRoom } = await import("../src/lib/cells/cluster.ts");
    expect(liveCpuRoom(readCellCluster(JSON.parse(JSON.stringify(refused))), ["burst"])).toBeNull();
  });
});

describe("its probe, against a cluster", () => {
  it("finds what a 1.36 node with no swap offers, resizes in place, and removes its pod", async () => {
    const c = fakeCluster({ role: { rules: [{ apiGroups: [""], resources: ["pods/resize"], verbs: ["patch"] }] } });
    const a = new Agent(cfg, c.kube);
    const found = await settle(a);
    expect(found).toMatchObject({ version: "1.36.4", swap: "none", throttling: false, resize: true, unread: null });
    expect(found.nodes.map((n) => n.name)).toEqual(["n1"]);
    const resize = c.calls.find((x) => x.path === `${c.probe}/resize` && x.body);
    expect(resize?.type).toBe("strategic");
    expect(c.objects.has(c.probe)).toBe(false);
    // Probed once for this version and these kubelets: the next hello doesn't probe again.
    const made = c.calls.filter((x) => x.verb === "POST").length;
    await settle(a);
    expect(c.calls.filter((x) => x.verb === "POST").length).toBe(made);
  });

  it("finds whether a pod's image volume mounts, and says nothing of it on a sandboxed cell (AFK-10743)", async () => {
    const role = { rules: [{ apiGroups: [""], resources: ["pods/resize"], verbs: ["patch"] }] };
    expect(await settle(new Agent(cfg, fakeCluster({ role, log: "probe high=max swap=0 max=67108864 image=yes\n" }).kube))).toMatchObject({ imageVolumes: true, resize: true });
    // Kubernetes 1.34 with its ImageVolume gate off: the volume comes back an emptyDir, and the mount is empty.
    expect(await settle(new Agent(cfg, fakeCluster({ role, dropsImages: true, log: "probe high=max swap=0 max=67108864 image=no\n" }).kube))).toMatchObject({ imageVolumes: false, resize: true });
    const sandboxed = await settle(new Agent({ ...cfg, sandbox: { runtimeClass: "kata-vm-isolation" } as any }, fakeCluster({ role, log: "probe high=max swap=0 max=67108864 image=?\n" }).kube));
    expect(sandboxed).not.toHaveProperty("imageVolumes");
  });

  it("finds LimitedSwap and throttling where the cgroup has them", async () => {
    const c = fakeCluster({ log: "probe high=62914560 swap=278921216 max=67108864\n", nodes: [k8sNode("n1", POOL, { status: { capacity: { memory: "8Gi" }, allocatable: { memory: "7Gi" }, nodeInfo: { kubeletVersion: "v1.37.0", swap: { capacity: 8 * GiB } } } })], role: { rules: [{ apiGroups: ["*"], resources: ["*"], verbs: ["*"] }] } });
    expect(await settle(new Agent(cfg, c.kube))).toMatchObject({ swap: "limited", throttling: true, resize: true });
  });

  it("says whether a session's memory peak is kept, from the probe, else from its nodes' kernels (AFK-6628)", async () => {
    const kernel = (k: string) => k8sNode("n1", POOL, { status: { capacity: { memory: "12Gi" }, allocatable: { memory: "11Gi" }, nodeInfo: { kubeletVersion: "v1.35.2", kernelVersion: k, swap: { capacity: 0 } } } });
    // The probe read no memory.peak beside cgroup v2's memory.max: a kernel before 5.19.
    const old = await settle(new Agent(cfg, fakeCluster({ nodes: [kernel("5.15.0-125-generic")], log: "probe high=max swap=0 max=67108864 peak=?\n" }).kube));
    expect(old).toMatchObject({ peaks: false });
    expect(old.nodes[0].kernel).toBe("5.15.0-125-generic");
    expect((await settle(new Agent(cfg, fakeCluster({ log: "probe high=max swap=0 max=67108864 peak=4096\n" }).kube))).peaks).toBe(true);
    // No probe yet, as where its pool has no node: its steady nodes' kernels say it.
    const steadyEnv = { ...env, CELL_STEADY_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/pool": "steady" }) };
    const steady = k8sNode("s1", { "afk.dev-squad.com/pool": "steady" }, { status: { capacity: { memory: "12Gi" }, allocatable: { memory: "11Gi" }, nodeInfo: { kubeletVersion: "v1.35.2", kernelVersion: "5.15.0-125-generic", swap: { capacity: 0 } } } });
    const unprobed = await settle(new Agent(readConfig(steadyEnv), fakeCluster({ nodes: [steady] }).kube));
    expect(unprobed).toMatchObject({ unread: "no node in its pool yet", peaks: false });
    // Under a sandbox runtime, the guest's kernel isn't the node's: unknown until probed.
    const sandboxed = await settle(new Agent({ ...readConfig(steadyEnv), sandbox: { runtimeClass: "kata-vm-isolation" } as any }, fakeCluster({ nodes: [steady] }).kube));
    expect(sandboxed.peaks).toBeNull();
  });

  it("says no resize where the kubelet never applies it, or calls it infeasible", async () => {
    expect((await settle(new Agent(cfg, fakeCluster({ resizes: false }).kube))).resize).toBe(false);
    expect((await settle(new Agent(cfg, fakeCluster({ pending: "Infeasible" }).kube))).resize).toBe(false);
  });

  it("says a session can't be resized yet where the fence's client role doesn't grant it", async () => {
    const found = await settle(new Agent(cfg, fakeCluster({ role: { rules: [{ apiGroups: [""], resources: ["pods", "pods/log"], verbs: ["patch"] }] } }).kube));
    expect(found).toMatchObject({ swap: "none", throttling: false, resize: null, unread: "its fence doesn't yet let it resize a session's pod" });
  });

  it("makes no pod where its pool has no node yet, so a pool that scales from zero isn't woken", async () => {
    const c = fakeCluster({ nodes: [k8sNode("hub", { "afk.dev-squad.com/pool": "hub" })] });
    const found = await settle(new Agent(cfg, c.kube));
    expect(found).toMatchObject({ nodes: [], resize: null, unread: "no node in its pool yet" });
    expect(c.calls.some((x) => x.verb === "POST")).toBe(false);
  });

  it("degrades to unknown, never failing its hello, where its role refuses a read", async () => {
    const c = fakeCluster({ refuse: /^(LIST \/api\/v1\/nodes|GET \/version)/ });
    const found = await settle(new Agent(cfg, c.kube));
    expect(found).toMatchObject({ version: null, nodes: [], unread: "no node in its pool yet" });
    const p = fakeCluster({ refuse: /^POST / });
    expect(await settle(new Agent(cfg, p.kube))).toMatchObject({ swap: null, throttling: null, resize: null, unread: "its role doesn't let it make its probe pod" });
  });

  it("probes again when a node's kubelet changes", () => {
    const n = (kubelet: string) => [{ name: "n1", pool: "burst" as const, kubelet, capacityBytes: 1, allocatableBytes: 1, swapBytes: 0 }];
    expect(probeKey("1.36.4", n("v1.36.4"))).toBe(probeKey("1.36.4", n("v1.36.4")));
    expect(probeKey("1.36.4", n("v1.37.0"))).not.toBe(probeKey("1.36.4", n("v1.36.4")));
    // And when its kernel changes under the same kubelet, which can bring or take memory.peak (AFK-6628).
    expect(probeKey("1.36.4", [{ ...n("v1.36.4")[0], kernel: "6.8.0" }])).not.toBe(probeKey("1.36.4", [{ ...n("v1.36.4")[0], kernel: "5.15.0" }]));
  });

  it("reads a role's grant of pods/resize", () => {
    expect(roleResizes({ rules: [{ apiGroups: [""], resources: ["pods/resize"], verbs: ["patch"] }] })).toBe(true);
    expect(roleResizes({ rules: [{ apiGroups: [""], resources: ["pods"], verbs: ["*"] }] })).toBe(false);
    expect(roleResizes(null)).toBe(false);
  });
});

describe("a session grown where it is", () => {
  const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
  const ns = "fixture-personal-sessions";
  const name = `s-${session}`.slice(0, 42);
  const setUp = (o: Parameters<typeof fakeCluster>[0] = {}) => {
    const c = fakeCluster(o);
    const resources = { requests: { cpu: "250m", memory: "2048Mi" }, limits: { cpu: "2000m", memory: "11Gi" } };
    c.objects.set(`/api/v1/namespaces/${ns}/pods/${name}`, { metadata: { name }, spec: { containers: [{ name: "session", resources }] }, status: { phase: "Running" } });
    c.objects.set(`/apis/agents.x-k8s.io/v1beta1/namespaces/${ns}/sandboxes/${name}`, { metadata: { name }, spec: { podTemplate: { spec: { containers: [{ name: "session", image: "t", resources }, { name: "other" }] } } } });
    const a = new Agent(cfg, c.kube);
    a.sessionsByPod.set(ns, new Map([[name, session]]));
    return { a, c };
  };

  it("raises its pod's memory request in place, every other resource named, and its Sandbox's once applied", async () => {
    const { a, c } = setUp();
    await a.applyResizes([{ session, memoryBytes: 3 * GiB }]);
    const pod = c.calls.find((x) => x.verb === "PATCH" && x.path.endsWith(`${name}/resize`) && x.body);
    expect(pod?.type).toBe("strategic");
    expect(pod?.body.spec.containers).toEqual([{ name: "session", resources: { requests: { cpu: "250m", memory: "3072Mi" }, limits: { cpu: "2000m", memory: "11Gi" } } }]);
    const sandboxPatch = () => c.calls.find((x) => x.verb === "PATCH" && x.path.includes("/sandboxes/") && x.body);
    expect(sandboxPatch()).toBeUndefined();
    expect(await a.resizesReport()).toEqual({ resized: [{ key: `${session}:${3 * GiB}:applied`, session, memoryBytes: 3 * GiB, outcome: "applied" }] });
    const sb = sandboxPatch();
    expect(sb?.body.metadata.annotations["afk.dev-squad.com/memory"]).toBe(String(3 * GiB));
    expect(sb?.body.spec.podTemplate.spec.containers.map((x: any) => [x.name, x.resources?.requests?.memory])).toEqual([["session", "3072Mi"], ["other", undefined]]);
  });

  it("leaves its Sandbox as it was where the kubelet finds the resize infeasible", async () => {
    const { a, c } = setUp({ pending: "Infeasible" });
    await a.applyResizes([{ session, memoryBytes: 3 * GiB }]);
    expect((await a.resizesReport()).resized?.map((r) => r.outcome)).toEqual(["infeasible"]);
    expect(c.calls.some((x) => x.verb === "PATCH" && x.path.includes("/sandboxes/"))).toBe(false);
  });

  it("says once that the kubelet deferred it, and keeps watching", async () => {
    const { a } = setUp({ pending: "Deferred" });
    await a.applyResizes([{ session, memoryBytes: 3 * GiB }]);
    expect((await a.resizesReport()).resized?.map((r) => r.outcome)).toEqual(["deferred"]);
    a.resizedPending.clear();
    expect(await a.resizesReport()).toEqual({});
    expect(a.resizing.has(session)).toBe(true);
  });

  it("fails it, saying why, where the fence doesn't grant pods/resize, or the session isn't here", async () => {
    const { a } = setUp({ refuse: /^PATCH .*\/resize$/ });
    await a.applyResizes([{ session, memoryBytes: 3 * GiB }, { session: "11111111-1111-4111-8111-111111111111", memoryBytes: GiB }]);
    expect((await a.resizesReport()).resized?.map((r) => [r.outcome, r.detail])).toEqual([
      ["failed", "its fence doesn't yet let it resize a session's pod"],
      ["failed", "it has no running pod here"],
    ]);
  });

  it("never asks past a container's limit, and reads a pending resize", () => {
    expect(withMemoryRequest({ requests: { memory: "1Gi" }, limits: { memory: "2Gi" } }, 3 * GiB).requests.memory).toBe("2048Mi");
    expect(resizePending({ status: { conditions: [{ type: "PodResizePending", status: "True", reason: "Infeasible" }] } })).toBe("infeasible");
    expect(resizePending({ status: {} })).toBeNull();
  });
});
