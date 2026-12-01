import { describe, expect, it, vi } from "vitest";
import type { CellCluster, CellClusterNode } from "./types";

/**
 * What each cell's cluster can do (AFK-2628), off-cluster: the hello's
 * report as the hub reads it and says it on the Cells card, the live
 * allocatable a Kubernetes-placed session's limit reads, and the sessions a
 * cell is asked to grow where they are.
 */

const GiB = 1024 ** 3;
const db = vi.hoisted(() => ({ moved: new Map<string, number>() }));

vi.mock("../store/bound/kill-switch", () => ({ latestKillSwitchAct: async () => null }));
vi.mock("../store/bound/cells", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/cells")>()),
  clientsOfCell: async () => [{ id: "cl1", slug: "personal" }],
  getCell: async () => ({ id: "c1", name: "local" }),
}));
vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "c1" }),
}));
vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  getTodo: async () => null,
  getProduct: async () => null,
  listProductRepos: async () => [],
  listProducts: async () => [],
}));
vi.mock("../store/bound/resource-use", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/resource-use")>()),
  recordOomKill: async () => {},
  sessionCgroupPeak: async () => null,
}));
vi.mock("../store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/sessions")>()),
  getSession: async (id: string) => ({ id, altitude: "client", attachId: "cl1", job: "do", createdAt: new Date().toISOString() }),
  appendSessionEvent: async () => {},
  sessionMovedBytes: async (id: string) => db.moved.get(id) ?? null,
  setSessionMovedBytes: async (id: string, bytes: number) => void db.moved.set(id, bytes),
}));
vi.mock("../runner-link", () => ({ liveLink: () => undefined, prepareRunner: vi.fn() }));
vi.mock("../gateway/revocations", () => ({ revokeGatewayTokens: async () => {}, evalEndsWithSession: async () => {} }));
vi.mock("./ask", () => ({ askCell: vi.fn() }));
vi.mock("./joining", () => ({ cellInPool: async () => null }));

const { CLUSTER_NODES_MAX, clusterLine, grownBytes, keptRoom, liveRoom, noteSessionUse, readCellCluster, readResized, sessionUse, USE_FRESH_MS } = await import("./cluster");
const { clampedSize, largestHeld, neverHeld, noteCellCluster, recordResized, reportSessions, resizeOrders, sessionCap } = await import("./sessions");
const { sessionReport } = await import("./session-report");

const node = (name: string, allocGiB: number, pool: CellClusterNode["pool"] = "burst", capGiB = allocGiB + 0.5): CellClusterNode => ({
  name,
  pool,
  kubelet: "v1.36.4",
  capacityBytes: capGiB * GiB,
  allocatableBytes: allocGiB * GiB,
  swapBytes: 0,
});
const cluster = (over: Partial<CellCluster> = {}): CellCluster => ({
  version: "1.36.4",
  nodes: [node("n1", 12), node("n2", 12)],
  swap: "none",
  throttling: false,
  resize: true,
  unread: null,
  at: "2026-10-29T12:00:00.000Z",
  ...over,
});

describe("a hello's cluster, as the hub reads it", () => {
  it("keeps what it declares and nothing else, bounded", () => {
    const read = readCellCluster({ ...cluster(), extra: "x", nodes: [{ ...node("n1", 12), secret: "s" }, { name: "Not A Node!" }], unread: "a\nb" });
    expect(read).toEqual({ ...cluster({ nodes: [node("n1", 12)] }), unread: "a b" });
    expect(Object.keys(read!.nodes[0])).not.toContain("secret");
  });

  it("reads a node's DaemonSets' requests where its agent read them, and leaves them unread where it didn't (AFK-6479)", () => {
    const read = readCellCluster({ ...cluster(), nodes: [{ ...node("n1", 12), daemonBytes: 805306368.7 }, { ...node("n2", 12), daemonBytes: 0 }, { ...node("n3", 12), daemonBytes: -1 }, node("n4", 12)] });
    expect(read!.nodes.map((n) => n.daemonBytes)).toEqual([805306368, 0, undefined, undefined]);
    const workloads = readCellCluster({ ...cluster(), nodes: [{ ...node("n1", 12), workloadBytes: 1073741824.5 }, { ...node("n2", 12), workloadBytes: -1 }, node("n3", 12)] });
    expect(workloads!.nodes.map((n) => n.workloadBytes)).toEqual([1073741824, undefined, undefined]);
  });

  it("reads every node a real cluster can hold, at most Kubernetes' 5,000, and nothing past it (AFK-8992)", () => {
    const nodes = (n: number) => Array.from({ length: n }, (_, i) => node(`n${i}`, 12));
    expect(readCellCluster({ ...cluster(), nodes: nodes(150) })!.nodes).toHaveLength(150);
    expect(readCellCluster({ ...cluster(), nodes: nodes(CLUSTER_NODES_MAX + 5) })!.nodes).toHaveLength(CLUSTER_NODES_MAX);
    // The whole list at its bound fits inside the hello's body, as the hub reads it.
    expect(Buffer.byteLength(JSON.stringify({ nodes: nodes(CLUSTER_NODES_MAX).map((x) => ({ ...x, name: `aks-pool-24717023-vmss${"0".repeat(10)}`, kernel: "6.8.0-1073-azure", daemonBytes: 805306368 })) }))).toBeLessThan(16 * 1024 ** 2);
  });

  it("is undefined from an agent that sent no key, which keeps what was last said, and null for null", () => {
    expect(readCellCluster(undefined)).toBeUndefined();
    expect(readCellCluster(null)).toBeNull();
  });

  it("reads a capability it can't trust as unknown", () => {
    const read = readCellCluster({ ...cluster(), swap: "lots", throttling: "yes", resize: 1, version: "1.36" });
    expect([read?.swap, read?.throttling, read?.resize, read?.version]).toEqual([null, null, null, null]);
  });

  it("reads a poll's resize outcomes, only whole ones", () => {
    const session = "0b6f3c2e-8a51-4d7e-9b0f-1c2d3e4f5a6b";
    expect(readResized([
      { key: `${session}:1:applied`, session, memoryBytes: GiB, outcome: "applied" },
      { key: "k", session, memoryBytes: GiB, outcome: "grown" },
      { key: "k2", session: "not-a-session", memoryBytes: GiB, outcome: "deferred" },
    ])).toEqual([{ key: `${session}:1:applied`, session, memoryBytes: GiB, outcome: "applied" }]);
    expect(readResized([])).toBeUndefined();
  });
});

describe("the Cells card's This cluster row", () => {
  it("says it as the plan's Screens word it", () => {
    const pools = { burst: { nodeBytes: 12 * GiB, mostNodes: 4, nodes: ["n1", "n2"] } };
    expect(clusterLine(cluster(), pools)).toBe("Kubernetes 1.36 · resize in place · no swap · no throttling · nodes of 12 GiB, 2 of up to 4 · 0.5 GiB held back a node");
  });

  it("names one node of a cell with no pools, and swap and throttling where its probe found them", () => {
    expect(clusterLine(cluster({ nodes: [node("afk-local-control-plane", 7.2, "burst", 7.7)], swap: "limited", throttling: true, resize: false }))).toBe(
      "Kubernetes 1.36 · no resize in place · limited swap · throttling · 1 node of 7.2 GiB · 0.5 GiB held back a node",
    );
  });

  it("leaves out what its probe couldn't say, and says why after", () => {
    const pools = { burst: { nodeBytes: 12 * GiB, mostNodes: 1, nodes: [] } };
    expect(clusterLine(cluster({ nodes: [], swap: null, throttling: null, resize: null, unread: "no node in its pool yet" }), pools)).toBe(
      "Kubernetes 1.36 · no nodes yet, up to 1. The rest wasn't read: no node in its pool yet",
    );
  });

  it("says where a session's memory peaks are sampled, as on a kernel before 5.19 (AFK-6628)", () => {
    const pools = { burst: { nodeBytes: 12 * GiB, mostNodes: 1, nodes: [] } };
    expect(clusterLine(cluster({ nodes: [], swap: null, throttling: null, resize: null, peaks: false, unread: "no node in its pool yet" }), pools)).toBe(
      "Kubernetes 1.36 · memory peaks sampled every 10 s · no nodes yet, up to 1. The rest wasn't read: no node in its pool yet",
    );
    expect(clusterLine(cluster({ peaks: true }), pools)).not.toContain("peaks");
  });

  it("says where no session starts because its cluster mounts no image volume, and nothing of it otherwise (AFK-10743)", () => {
    expect(clusterLine(cluster({ imageVolumes: false }))).toBe("Kubernetes 1.36 · resize in place · no swap · no throttling · no image volumes, so no session starts here · 2 nodes of 12 GiB · 0.5 GiB held back a node");
    expect([clusterLine(cluster({ imageVolumes: true })), clusterLine(cluster({ imageVolumes: null }))].filter((l) => l.includes("image"))).toEqual([]);
  });

  it("reads only a flag of whether its cluster mounts image volumes (AFK-10743)", () => {
    expect([readCellCluster({ ...cluster(), imageVolumes: false })?.imageVolumes, readCellCluster({ ...cluster(), imageVolumes: "no" })?.imageVolumes, readCellCluster(cluster())?.imageVolumes]).toEqual([false, null, undefined]);
  });

  it("reads a node's kernel and whether peaks are kept, dropping either where it isn't one", () => {
    const read = readCellCluster({ ...cluster(), peaks: false, nodes: [{ ...node("n1", 12), kernel: "5.15.0-125-generic" }, { ...node("n2", 12), kernel: "<script>" }] });
    expect(read?.peaks).toBe(false);
    expect(read?.nodes.map((n) => n.kernel)).toEqual(["5.15.0-125-generic", undefined]);
    expect(readCellCluster({ ...cluster(), peaks: "no" })?.peaks).toBeNull();
  });

  it("says a steady pool apart, and a pool's nodes of differing sizes as a range", () => {
    expect(clusterLine(cluster({ nodes: [node("a", 6), node("b", 12), node("s", 4, "steady")] }))).toBe(
      "Kubernetes 1.36 · resize in place · no swap · no throttling · 2 nodes of 6–12 GiB · 1 steady node of 4 GiB · 0.5 GiB held back a node",
    );
  });
});

describe("a Kubernetes-placed session's limit", () => {
  it("is the largest node its pools have now, or none where they have none yet", () => {
    expect(liveRoom(cluster({ nodes: [node("a", 6), node("b", 12), node("s", 14, "steady")] }), ["burst"])).toEqual({ bytes: 12 * GiB, daemons: false });
    expect(liveRoom(cluster({ nodes: [node("a", 6), node("s", 14, "steady")] }), ["burst", "steady"])).toEqual({ bytes: 14 * GiB, daemons: false });
    expect(liveRoom(cluster({ nodes: [] }), ["burst"])).toBeNull();
    expect(liveRoom(null, ["burst"])).toBeNull();
  });

  it("is what a node can give a pod, its allocatable less its DaemonSets' requests, where every node's were read (AFK-6479)", () => {
    const withDaemons = (n: CellClusterNode, gib: number) => ({ ...n, daemonBytes: gib * GiB });
    expect(liveRoom(cluster({ nodes: [withDaemons(node("a", 14), 0.75), withDaemons(node("b", 12), 0.25)] }), ["burst"])).toEqual({ bytes: 13.25 * GiB, daemons: true });
    // One node unread reads the pool's DaemonSets as unread.
    expect(liveRoom(cluster({ nodes: [withDaemons(node("a", 14), 0.75), node("b", 12)] }), ["burst"])).toEqual({ bytes: 13.25 * GiB, daemons: false });
    // A node with none is read as none.
    expect(liveRoom(cluster({ nodes: [withDaemons(node("a", 14), 0)] }), ["burst"])).toEqual({ bytes: 14 * GiB, daemons: true });
  });

  it("is less what the cluster's own workloads that run there request, as the hub's and the cell's parts (AFK-10742)", () => {
    const beside = (n: CellClusterNode, daemonGiB: number, workloadGiB?: number) => ({ ...n, daemonBytes: daemonGiB * GiB, ...(workloadGiB === undefined ? {} : { workloadBytes: workloadGiB * GiB }) });
    expect(liveRoom(cluster({ nodes: [beside(node("a", 16), 0.25, 9.75)] }), ["burst"])).toEqual({ bytes: 6 * GiB, daemons: true });
    // The largest room wins, wherever those workloads run; one unread is read as none.
    expect(liveRoom(cluster({ nodes: [beside(node("a", 16), 0.25, 9.75), beside(node("b", 12), 0.25)] }), ["burst"])).toEqual({ bytes: 11.75 * GiB, daemons: true });
    expect(liveRoom(cluster({ nodes: [beside(node("a", 4), 0.25, 9.75)] }), ["burst"])).toEqual({ bytes: 0, daemons: true });
  });

  it("reads live allocatable in place of the chart's budget once its cluster reports a node", () => {
    const report = { budget: { memoryBytes: 8 * GiB, reserveBytes: 0 }, server: "s", sandboxes: [] };
    reportSessions("live", report);
    expect(largestHeld("live", "do")).toBe(8 * GiB);
    noteCellCluster("live", cluster({ nodes: [node("n1", 7.2)] }));
    expect(largestHeld("live", "do")).toBe(7.2 * GiB);
  });

  it("holds a session to the largest live node, not the budget, where its cell reports no pools (AFK-2627)", () => {
    const report = { budget: { memoryBytes: 8 * GiB, reserveBytes: 0 }, server: "s", sandboxes: [] };
    const size = (gib: number) => ({ cpuRequestMillis: 250, cpuLimitMillis: 2000, memoryBytes: gib * GiB });
    noteCellCluster("never", cluster({ nodes: [node("n1", 12)] }));
    reportSessions("never", report);
    expect(neverHeld("never", "Local cell", "do", size(10))).toBeNull();
    // Its DaemonSets unread, what a pod gets isn't known, so nothing is clamped and the hold stands (AFK-10860).
    expect(clampedSize("never", "do", size(13))).toEqual(size(13));
    expect(neverHeld("never", "Local cell", "do", size(13))).toBe("a do session needs 13312 MiB, more than the largest node of Local cell holds (12288 MiB)");
  });

  it("is what its node can give it, less the DaemonSets there, in its limit, the move cap and the never-fits check alike (AFK-6479)", () => {
    const report = (overheadBytes?: number) => ({ budget: { memoryBytes: 20 * GiB, reserveBytes: 0, ...(overheadBytes ? { overheadBytes } : {}) }, server: "s", sandboxes: [] });
    const size = (gib: number) => ({ cpuRequestMillis: 250, cpuLimitMillis: 2000, memoryBytes: gib * GiB });
    noteCellCluster("room", cluster({ nodes: [{ ...node("n1", 14), daemonBytes: 0.75 * GiB }] }));
    reportSessions("room", report());
    expect(largestHeld("room", "do")).toBe(13.25 * GiB);
    expect(neverHeld("room", "AWS cell", "do", size(13.25))).toBeNull();
    // Bigger, it asks that and is never held (AFK-10860).
    expect([sessionCap("room", "do"), neverHeld("room", "AWS cell", "do", size(13.5))]).toEqual([13.25 * GiB, null]);
    // A sandboxed cell's RuntimeClass overhead comes off it too.
    reportSessions("room", report(0.5 * GiB));
    expect(largestHeld("room", "do")).toBe(12.75 * GiB);
    expect(sessionCap("room", "do")).toBe(12.75 * GiB);
    expect(clampedSize("room", "do", size(13)).memoryBytes).toBe(12.75 * GiB);
  });

  it("never fits a pod asking a node's whole allocatable where its fence can't yet read DaemonSets (AFK-6479)", () => {
    const report = { budget: { memoryBytes: 20 * GiB, reserveBytes: 0 }, server: "s", sandboxes: [] };
    const size = (gib: number) => ({ cpuRequestMillis: 250, cpuLimitMillis: 2000, memoryBytes: gib * GiB });
    noteCellCluster("unread", cluster({ nodes: [node("n1", 14)] }));
    reportSessions("unread", report);
    expect(largestHeld("unread", "do")).toBe(14 * GiB);
    expect(neverHeld("unread", "AWS cell", "do", size(13.75))).toBeNull();
    expect(neverHeld("unread", "AWS cell", "do", size(14))).toBe("a do session needs 14336 MiB, and the largest node of AWS cell holds 14336 MiB in all, with nothing beside it");
  });

  it("is judged by a cell's pools too where it reports them, its live room refusing only more", () => {
    const report = { budget: { memoryBytes: 20 * GiB, reserveBytes: 1.5 * GiB, pools: { burst: { nodeBytes: 16 * GiB, mostNodes: 2, nodes: [] } } }, server: "s", sandboxes: [] };
    const size = (gib: number) => ({ cpuRequestMillis: 250, cpuLimitMillis: 2000, memoryBytes: gib * GiB });
    noteCellCluster("pooled", cluster({ nodes: [{ ...node("n1", 14), daemonBytes: GiB }] }));
    reportSessions("pooled", report);
    // Its live room caps what it asks (AFK-10860), below the pool's node.
    expect(sessionCap("pooled", "do")).toBe(13 * GiB);
    expect(neverHeld("pooled", "AWS cell", "do", size(13.5))).toBeNull();
    expect(neverHeld("pooled", "AWS cell", "do", size(4))).toBeNull();
  });

  it("with no node now, holds a cell that reports no pools to the node it last had, and one that reports pools to its pool (AFK-6680)", () => {
    const report = (pools?: boolean) => ({
      budget: { memoryBytes: 6 * GiB, reserveBytes: 0, ...(pools ? { pools: { burst: { nodeBytes: 16 * GiB, mostNodes: 1, nodes: [] } } } : {}) },
      server: "s",
      sandboxes: [],
    });
    const size = (gib: number) => ({ cpuRequestMillis: 250, cpuLimitMillis: 2000, memoryBytes: gib * GiB });
    const seen = cluster({ nodes: [{ ...node("n1", 14), daemonBytes: GiB }] });
    const scaled = keptRoom(cluster({ nodes: [] }), keptRoom(seen, null));
    // A pool the hub never saw a node of: its whole memory.
    noteCellCluster("scaled", cluster({ nodes: [] }));
    reportSessions("scaled", report());
    expect(largestHeld("scaled", "do")).toBe(6 * GiB);
    // Clamped at it, never held (AFK-10860).
    expect(sessionCap("scaled", "product_manager")).toBe(6 * GiB);
    expect(neverHeld("scaled", "AWS cell", "product_manager", size(7.25))).toBeNull();
    // One whose node scaled away: the node it last had, so a session bigger than the budget waits for the next.
    noteCellCluster("scaled", scaled);
    expect(largestHeld("scaled", "do")).toBe(13 * GiB);
    expect(largestHeld("scaled", "product_manager")).toBe(13 * GiB);
    expect(neverHeld("scaled", "AWS cell", "product_manager", size(7.25))).toBeNull();
    expect(neverHeld("scaled", "AWS cell", "do", size(13))).toBeNull();
    expect([sessionCap("scaled", "do"), neverHeld("scaled", "AWS cell", "do", size(13.5))]).toEqual([13 * GiB, null]);
    // A cell that reports pools reads its pool's node, not the one it last had.
    reportSessions("scaled", report(true));
    expect(largestHeld("scaled", "do")).toBe(16 * GiB);
    expect(neverHeld("scaled", "AWS cell", "do", size(15))).toBeNull();
    expect([sessionCap("scaled", "do"), neverHeld("scaled", "AWS cell", "do", size(17))]).toEqual([16 * GiB, null]);
  });

  it("keeps a pool's last room until a node of it is seen again, which replaces it (AFK-6680)", () => {
    const withDaemons = (n: CellClusterNode, gib: number): CellClusterNode => ({ ...n, daemonBytes: gib * GiB });
    const big = keptRoom(cluster({ nodes: [withDaemons(node("a", 14), 1), node("s", 30, "steady")] }), null)!;
    expect(big.lastRoom).toEqual({ burst: { bytes: 13 * GiB, daemons: true }, steady: { bytes: 30 * GiB, daemons: false } });
    const gone = keptRoom(cluster({ nodes: [node("s", 28, "steady")] }), big)!;
    expect(gone.lastRoom).toEqual({ burst: { bytes: 13 * GiB, daemons: true }, steady: { bytes: 28 * GiB, daemons: false } });
    const smaller = keptRoom(cluster({ nodes: [withDaemons(node("b", 7), 1)] }), gone)!;
    expect(smaller.lastRoom!.burst).toEqual({ bytes: 6 * GiB, daemons: true });
    // An agent never says it.
    expect(readCellCluster({ ...cluster(), lastRoom: { burst: { bytes: GiB, daemons: true } } })!.lastRoom).toBeUndefined();
    expect(keptRoom(undefined, big)).toBeUndefined();
  });
});

describe("a session grown where it is", () => {
  const s1 = "11111111-1111-4111-8111-111111111111";
  const s2 = "22222222-2222-4222-8222-222222222222";
  const s3 = "33333333-3333-4333-8333-333333333333";
  const report = (memoryBytes = 2 * GiB) =>
    sessionReport({
      budget: { memoryBytes: 16 * GiB, reserveBytes: 0 },
      server: "s",
      sandboxes: [
        { session: s1, job: "do", mode: "Running", memoryBytes },
        { session: s2, job: "do", mode: "Suspended", memoryBytes: 2 * GiB },
      ],
    })!;

  it("asks its use and a quarter, in whole steps, never past its node", () => {
    expect(grownBytes(2.1 * GiB, 2 * GiB, 12 * GiB)).toBe(2.75 * GiB);
    expect(grownBytes(11 * GiB, 2 * GiB, 12 * GiB)).toBe(12 * GiB);
    expect(grownBytes(1.9 * GiB, 2 * GiB, 12 * GiB)).toBeNull();
    expect(grownBytes(12.5 * GiB, 12 * GiB, 12 * GiB)).toBeNull();
  });

  it("is asked of a running session past its request, once a step, on a cell that resizes in place", () => {
    noteCellCluster("c1", cluster());
    reportSessions("c1", report());
    noteSessionUse(s1, 2.1 * GiB);
    noteSessionUse(s2, 5 * GiB);
    expect(resizeOrders("c1", report())).toEqual([{ session: s1, memoryBytes: 2.75 * GiB }]);
    // Deferred or not, it isn't asked again at the same step.
    expect(resizeOrders("c1", report())).toEqual([]);
    noteSessionUse(s1, 3 * GiB);
    expect(resizeOrders("c1", report())).toEqual([{ session: s1, memoryBytes: 3.75 * GiB }]);
  });

  it("grows a Do no further than it may ask, the reserve its pool can't grow past kept beside it (AFK-10860)", () => {
    const kept = sessionReport({ budget: { memoryBytes: 16 * GiB, reserveBytes: 1.5 * GiB }, server: "s", sandboxes: [{ session: s1, job: "do", mode: "Running", memoryBytes: 2 * GiB }] })!;
    noteCellCluster("grow", cluster({ nodes: [{ ...node("n1", 12), daemonBytes: 0 }] }));
    reportSessions("grow", kept);
    noteSessionUse(s1, 11 * GiB);
    expect(resizeOrders("grow", kept)).toEqual([{ session: s1, memoryBytes: 10.5 * GiB }]);
  });

  it("grows a session that claimed a warm pod as it grows a cold one (AFK-11778)", () => {
    const s4 = "44444444-4444-4444-8444-444444444444";
    const claimed = sessionReport({ budget: { memoryBytes: 16 * GiB, reserveBytes: 0 }, server: "s", sandboxes: [{ session: s4, job: "explore", mode: "Running", memoryBytes: 1.5 * GiB, warm: true }] })!;
    noteCellCluster("warm", cluster());
    reportSessions("warm", claimed);
    noteSessionUse(s4, 2.1 * GiB);
    expect(resizeOrders("warm", claimed)).toEqual([{ session: s4, memoryBytes: 2.75 * GiB }]);
  });

  it("is never asked where the cluster can't resize, nor on a stale reading", () => {
    noteSessionUse(s1, 9 * GiB);
    noteCellCluster("nores", cluster({ resize: null, unread: "its fence doesn't yet let it resize a session's pod" }));
    expect(resizeOrders("nores", report())).toEqual([]);
    noteSessionUse(s1, 9 * GiB, Date.now() - USE_FRESH_MS - 1);
    expect(sessionUse(s1)).toBeNull();
  });

  it("forgets a session whose runner stopped reporting when another reports, without its being read", () => {
    const quiet = "44444444-4444-4444-8444-444444444444";
    const now = Date.now();
    noteSessionUse(quiet, GiB, now - USE_FRESH_MS - 1, now - USE_FRESH_MS - 1);
    noteSessionUse(s2, GiB, now, now);
    expect((globalThis as { __afkSessionUse?: Map<string, unknown> }).__afkSessionUse?.has(quiet)).toBe(false);
  });

  it("keeps an applied resize as what the session asks from then on, and only one asked of that cell", async () => {
    const r = { ...report(), sandboxes: [{ session: s3, job: "do", mode: "Running" as const, memoryBytes: 2 * GiB }] };
    noteCellCluster("c2", cluster());
    reportSessions("c2", r);
    noteSessionUse(s3, 2.1 * GiB);
    expect(resizeOrders("c2", r)).toEqual([{ session: s3, memoryBytes: 2.75 * GiB }]);
    await recordResized("other", [{ key: "k0", session: s3, memoryBytes: 2.75 * GiB, outcome: "applied" }]);
    expect(db.moved.get(s3)).toBeUndefined();
    await recordResized("c2", [{ key: "k1", session: s3, memoryBytes: 2.75 * GiB, outcome: "deferred" }]);
    expect(db.moved.get(s3)).toBeUndefined();
    await recordResized("c2", [{ key: "k2", session: s3, memoryBytes: 2.75 * GiB, outcome: "applied" }]);
    expect(db.moved.get(s3)).toBe(2.75 * GiB);
    // More than it was asked is no resize of this hub's.
    await recordResized("c2", [{ key: "k3", session: s3, memoryBytes: 8 * GiB, outcome: "applied" }]);
    expect(db.moved.get(s3)).toBe(2.75 * GiB);
  });
});
