import { afterEach, describe, expect, it, vi } from "vitest";
import { noteCellCluster } from "./session-state";
import { sessions, dbModule, POD_STUCK_MS, admit, byPersonUse, podRefusal, cellPools, forStart, cellUse, neverHeld, placeByNode, reportSessions, released, sizeFor, SESSION_SIZES, unbound, UNBOUND_HOLD_MS, warmHeld, warmOrders, warmPlan, warmPlanByNode, warmPoolFor, warmReady, GiB, budget } from "./sessions.fixture";
import type { Placement } from "./sessions";

/**
 * Sessions in cells (AFK-639), off-cluster: what a cell's memory holds,
 * how a cell placed by Kubernetes queues its sessions, and its pools
 * (AFK-1292). The agent's side is `cell-agent/agent.test.ts`, and the
 * mocks and values these files share are `sessions.fixture.ts`, imported
 * first.
 */

describe("a cell's memory", () => {
  it("counts a Verify among no Dos (AFK-3977)", () => {
    const doSize = SESSION_SIZES.do;
    reportSessions("v1", { budget, server: "", sandboxes: [{ session: "v-1", job: "verify", mode: "Running", memoryBytes: doSize.memoryBytes }] });
    expect(cellUse("v1")).toEqual({ memoryBytes: doSize.memoryBytes, dos: 0, sessions: 1 });
  });

  const placement = (id: string, job: "do" | "explore", cellId = "c1") => ({
    sessionId: id,
    cellId,
    cellName: "Dev Squad's cell",
    clientId: "client",
    clientSlug: "client",
    productId: "p",
    productSlug: "afk",
    job,
    size: sizeFor(job, "afk"),
    warm: warmPoolFor(job, "afk"),
  });

  afterEach(() => {
    for (const id of ["d1", "d2", "e1", "e2", "e3"]) released(id);
  });

  it("counts a sandboxed cell's overhead on every pod (AFK-1135)", () => {
    const doSize = SESSION_SIZES.do;
    const kata = { ...budget, overheadBytes: 600 * 1024 ** 2 };
    const used = doSize.memoryBytes + kata.overheadBytes;
    reportSessions("k1", { budget: kata, server: "", sandbox: "kata-vm-isolation", sandboxes: [{ session: "d1", job: "do", mode: "Running", memoryBytes: doSize.memoryBytes }] });
    expect(cellUse("k1").memoryBytes).toBe(used);
    // A warm pod holds the overhead too: a 3 GiB reserve holds one, where it would hold two on runc.
    expect(warmPlan({ memoryBytes: 9 * GiB, reserveBytes: 3 * GiB, overheadBytes: 600 * 1024 ** 2 }, 0, [{ clientId: "a", pool: "warm-conversation" }, { clientId: "b", pool: "warm-conversation" }]).map((w) => w.replicas)).toEqual([1, 0]);
  });

  it("waits for a cell that hasn't reported, then admits, and counts a start until the cell reports it", async () => {
    const lines: string[] = [];
    const p: Placement = placement("d1", "do", "c9");
    const waiting = admit(p, (l) => void lines.push(l), 60_000);
    await new Promise((r) => setTimeout(r, 20));
    expect(lines).toEqual(["waiting for room in Dev Squad's cell"]);
    reportSessions("c9", { budget, server: "http://agent:8083", sandboxes: [] });
    await waiting;
    expect(cellUse("c9")).toEqual({ memoryBytes: SESSION_SIZES.do.memoryBytes, dos: 1, sessions: 1 });
    // Its pod asked of the cell, as its launch marks it (AFK-4197): the cell's report of it is its own from here.
    p.asked = true;
    reportSessions("c9", { budget, server: "", sandboxes: [{ session: "d1", job: "do", mode: "Running", memoryBytes: SESSION_SIZES.do.memoryBytes }] });
    expect(cellUse("c9").sessions).toBe(1);
    reportSessions("c9", { budget, server: "", sandboxes: [{ session: "d1", job: "do", mode: "Suspended", memoryBytes: SESSION_SIZES.do.memoryBytes }] });
    expect(cellUse("c9").memoryBytes).toBe(0);
  });

  it("holds a second Do in afk's queue while the first runs, and still starts an exploration", async () => {
    reportSessions("c1", { budget, server: "", sandboxes: [{ session: "d1", job: "do", mode: "Running", memoryBytes: SESSION_SIZES.do.memoryBytes }] });
    const lines: string[] = [];
    let second = false;
    const d2 = admit(placement("d2", "do"), (l) => void lines.push(l), 60_000).then(() => (second = true));
    await admit(placement("e1", "explore"), undefined, 1_000);
    await new Promise((r) => setTimeout(r, 20));
    expect(second).toBe(false);
    expect(lines).toEqual(["waiting for room in Dev Squad's cell"]);
    // The first Do's Sandbox is suspended (it rested): the second starts.
    reportSessions("c1", { budget, server: "", sandboxes: [{ session: "d1", job: "do", mode: "Suspended", memoryBytes: SESSION_SIZES.do.memoryBytes }] });
    await d2;
    expect(second).toBe(true);
  });

  it("refuses a session where the cell's memory leaves it nothing, rather than queueing it forever", async () => {
    // Its whole memory the reserve, a Do may ask none of it (AFK-10860).
    reportSessions("c3", { budget: { memoryBytes: 4 * GiB, reserveBytes: 4 * GiB }, server: "", sandboxes: [] });
    await expect(admit(placement("d1", "do", "c3"), undefined, 1_000)).rejects.toThrow(/more than Dev Squad's cell's whole memory/);
  });

  it("refuses at once only past the whole memory, with the overhead counted, and admits a session that fits (AFK-2854)", async () => {
    reportSessions("c4", { budget: { memoryBytes: 4 * GiB, reserveBytes: 1.5 * GiB, overheadBytes: 256 * 1024 ** 2 }, server: "", sandboxes: [] });
    expect(neverHeld("c4", "Dev Squad's cell", "do", { ...SESSION_SIZES.do, memoryBytes: 3 * GiB })).toBeNull();
    expect(neverHeld("c4", "Dev Squad's cell", "explore", SESSION_SIZES.conversation)).toBeNull();
    await admit(placement("e1", "explore", "c4"), undefined, 1_000);
    // Past it, each is clamped at what the cell gives a pod, its overhead off, and never held (AFK-10860).
    expect(neverHeld("c4", "Dev Squad's cell", "verify", { ...SESSION_SIZES.do, memoryBytes: 4 * GiB })).toBeNull();
    expect(sessions.clampedSize("c4", "verify", { ...SESSION_SIZES.do, memoryBytes: 4 * GiB }).memoryBytes).toBe(3840 * 1024 ** 2);
    expect(neverHeld("c4", "Dev Squad's cell", "explore", { ...SESSION_SIZES.conversation, memoryBytes: 4 * GiB })).toBeNull();
  });
});

describe("a cell placed by Kubernetes: people first (AFK-2626)", () => {
  const placed = { budget, server: "" };
  const doBytes = SESSION_SIZES.do.memoryBytes;
  const placement = (id: string, job: "do" | "explore" | "verify", cellId: string) => ({
    sessionId: id,
    cellId,
    cellName: "Local cell",
    clientId: "client",
    clientSlug: "client",
    productId: "p",
    productSlug: "afk",
    job,
    size: sizeFor(job, "afk"),
    warm: null,
  });

  afterEach(() => {
    for (const id of ["d1", "d2", "d3", "e1", "v1"]) released(id);
  });

  it("starts no session in a cell whose cluster mounts no image volume, and holds nothing where that wasn't read (AFK-10743)", async () => {
    const cluster = (imageVolumes?: boolean | null) => ({ version: "1.34.11", nodes: [], swap: null, throttling: null, resize: true, ...(imageVolumes !== undefined ? { imageVolumes } : {}), at: new Date().toISOString() });
    reportSessions("k7", { ...placed, sandboxes: [] });
    noteCellCluster("k7", cluster(false));
    const line = "Local cell's cluster mounts no image volume, which a session's runner starts from, so no session starts there";
    expect(neverHeld("k7", "Local cell", "do", SESSION_SIZES.do)).toBe(line);
    await expect(admit(placement("e1", "explore", "k7"), undefined, 1_000)).rejects.toThrow(line);
    await expect(admit(placement("v1", "verify", "k7"), undefined, 1_000)).rejects.toThrow(line);
    for (const unread of [null, undefined, true]) {
      noteCellCluster("k7", cluster(unread));
      expect(neverHeld("k7", "Local cell", "do", SESSION_SIZES.do)).toBeNull();
    }
    expect(await admit(placement("e1", "explore", "k7"), undefined, 1_000)).toBe("cold");
  });

  it("lets a Do use the whole budget where it keeps no reserve for conversations", async () => {
    reportSessions("k1", { ...placed, budget: { ...budget, reserveBytes: 0 }, sandboxes: [{ session: "d1", job: "do", mode: "Running", memoryBytes: doBytes }] });
    expect(await admit(placement("d2", "do", "k1"), undefined, 1_000)).toBe("cold");
    expect(sessions.doSlots("k1")).toBe(2);
  });

  it("keeps its reserve beside its Dos where its pool can't add a node, and a conversation and a Verify start in it (AFK-10246)", async () => {
    // 9 GiB less the 1.5 GiB reserve holds one Do of 4.5 GiB, not two.
    reportSessions("k5", { ...placed, sandboxes: [{ session: "d1", job: "do", mode: "Running", memoryBytes: doBytes, node: "n1" }] });
    await expect(admit(placement("d2", "do", "k5"), undefined, -1)).rejects.toThrow(/no room came free/);
    expect(await admit(placement("e1", "explore", "k5"), undefined, -1)).toBe("cold");
    expect(await admit(placement("v1", "verify", "k5"), undefined, -1)).toBe("cold");
    // Its first Do goes however small the cell.
    reportSessions("k6", { ...placed, budget: { ...budget, memoryBytes: 5 * GiB, reserveBytes: 4 * GiB }, sandboxes: [] });
    expect(await admit(placement("d2", "do", "k6"), undefined, -1)).toBe("cold");
  });

  it("hands a conversation and a Verify to the scheduler at once, however full the budget, to preempt a Do", async () => {
    const full = [
      { session: "d1", job: "do", mode: "Running" as const, memoryBytes: doBytes },
      { session: "d2", job: "do", mode: "Running" as const, memoryBytes: doBytes },
    ];
    reportSessions("k3", { ...placed, sandboxes: full });
    expect(await admit(placement("e1", "explore", "k3"), undefined, 50)).toBe("cold");
    expect(await admit(placement("v1", "verify", "k3"), undefined, 50)).toBe("cold");
  });

  it("ends a short wait for room at its own bound, never at the 5 s it waits between looks (AFK-3620)", async () => {
    const full = [
      { session: "d1", job: "do", mode: "Running" as const, memoryBytes: doBytes },
      { session: "d2", job: "do", mode: "Running" as const, memoryBytes: doBytes },
    ];
    reportSessions("k9", { budget, server: "", sandboxes: full });
    vi.useFakeTimers();
    try {
      let ended: unknown = null;
      const waiting = admit(placement("d3", "do", "k9"), undefined, 50).catch((e) => (ended = e));
      await vi.advanceTimersByTimeAsync(100);
      expect(String(ended)).toMatch(/no room came free/);
      await waiting;
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts a conversation on the Dos' pool where no pool has room for it, so it preempts one there", async () => {
    const node = 9 * GiB;
    reportSessions("k6", {
      ...placed,
      budget: { ...budget, pools: { burst: { nodeBytes: node, mostNodes: 1, nodes: ["n1"] }, steady: { nodeBytes: 2 * GiB, mostNodes: 1, nodes: ["s1"] } } },
      sandboxes: [
        { session: "d1", job: "do", mode: "Running", memoryBytes: doBytes, node: "n1", pool: "burst" },
        { session: "d2", job: "do", mode: "Running", memoryBytes: doBytes, node: "n1", pool: "burst" },
        { session: "x1", job: "explore", mode: "Running", memoryBytes: SESSION_SIZES.conversation.memoryBytes, node: "s1", pool: "steady" },
      ],
    });
    const e1 = placement("e1", "explore", "k6");
    expect(await admit(e1, undefined, 50)).toBe("cold");
    expect((e1 as Placement).pool).toBe("burst");
  });
});

describe("a cell placed by Kubernetes: the scheduler is the queue (AFK-2627)", () => {
  // A depth the cell sets (AFK-8991), so these read the queue's order, not its derived depth, and no
  // reserve, so no room kept for conversations holds a Do (AFK-10246).
  const placed = { budget: { ...budget, reserveBytes: 0 }, server: "", queueDepth: 2 };
  const doBytes = SESSION_SIZES.do.memoryBytes;
  const placement = (id: string, job: "do" | "explore", cellId: string): Placement => ({
    sessionId: id,
    cellId,
    cellName: "Local cell",
    clientId: "client",
    clientSlug: "client",
    productId: "p",
    productSlug: "afk",
    job,
    size: sizeFor(job, "afk"),
    warm: null,
  });
  const running = (session: string, job = "do") => ({ session, job, mode: "Running" as const, memoryBytes: doBytes, node: "n1" });
  const pending = (session: string, job = "do") => ({ session, job, mode: "Running" as const, memoryBytes: doBytes, node: null, waiting: "room" as const });

  afterEach(() => {
    for (const id of ["d1", "d2", "d3", "d4", "d5", "e1"]) released(id);
  });

  it("hands Dos over past any budget while fewer than its depth wait for a node, and holds the next in afk", async () => {
    // Three Dos on nodes is past the 9 GiB budget: no arithmetic of afk's holds a fourth back.
    reportSessions("q1", { ...placed, sandboxes: [running("d1"), running("d2"), running("d3")] });
    expect(await admit(placement("d4", "do", "q1"), undefined, 1_000)).toBe("cold");
    expect(await admit(placement("d5", "do", "q1"), undefined, 1_000)).toBe("cold");
    expect(sessions.cellQueue("q1")).toEqual({ running: 3, waiting: 2, dos: 2, full: true });
    // Two wait: a third Do waits in afk, saying so, until one is on a node.
    const lines: string[] = [];
    await expect(admit(placement("e1", "do", "q1"), (l) => void lines.push(l), 50)).rejects.toThrow(/no room came free/);
    expect(lines).toEqual(["waiting for room in Local cell"]);
    expect(sessions.dosAheadIn("q1")).toBe(2);
  });

  it("starts the Dos afk holds in the order they came, as a pod is placed", async () => {
    reportSessions("q2", { ...placed, sandboxes: [pending("d1"), pending("d2")] });
    const order: string[] = [];
    const first = admit(placement("d3", "do", "q2"), undefined, 5_000).then(() => order.push("d3"));
    await new Promise((r) => setTimeout(r, 10));
    const second = admit(placement("d4", "do", "q2"), undefined, 5_000).then(() => order.push("d4"));
    await new Promise((r) => setTimeout(r, 10));
    expect(sessions.dosAheadIn("q2")).toBe(4);
    // One pod placed frees one place in the cell's queue: the first held takes it.
    reportSessions("q2", { ...placed, sandboxes: [running("d1"), pending("d2")] });
    await first;
    expect(order).toEqual(["d3"]);
    reportSessions("q2", { ...placed, sandboxes: [running("d1"), running("d2"), running("d3")] });
    await second;
    expect(order).toEqual(["d3", "d4"]);
  });

  it("counts every job's waiting pod on the screens, and only Dos against its depth, which the cell may set", async () => {
    reportSessions("q3", { ...placed, queueDepth: 1, sandboxes: [running("d1"), pending("e1", "explore")] });
    expect(sessions.cellQueue("q3")).toEqual({ running: 1, waiting: 1, dos: 0, full: false });
    expect(await admit(placement("d2", "do", "q3"), undefined, 1_000)).toBe("cold");
    await expect(admit(placement("d3", "do", "q3"), undefined, 50)).rejects.toThrow(/no room came free/);
    expect(sessions.cellQueue("q3")).toMatchObject({ waiting: 2, dos: 1 });
    // The Cells card names the waiting apart, by session (AFK-6586).
    expect(sessions.waitingSessionsIn("q3")).toEqual(new Set(["e1", "d2"]));
  });

  it("reads an older agent's sessions, which say no node, as running, so Dos are still handed over", async () => {
    const old = (session: string) => ({ session, job: "do", mode: "Running" as const, memoryBytes: doBytes });
    reportSessions("q6", { ...placed, sandboxes: [old("d1"), old("d2"), old("d3")] });
    expect(sessions.cellQueue("q6")).toEqual({ running: 3, waiting: 0, dos: 0, full: false });
    expect(await admit(placement("d4", "do", "q6"), undefined, 1_000)).toBe("cold");
  });

  it("says nothing of a queue on a cell that hasn't reported", () => {
    expect(sessions.cellQueue("q5")).toBeNull();
    expect(sessions.waitingSessionsIn("q5")).toBeNull();
    expect(sessions.dosAheadIn("q5")).toBeNull();
  });
});

describe("a cell's pools (AFK-1292)", () => {
  const talk = SESSION_SIZES.conversation.memoryBytes;
  const doBytes = SESSION_SIZES.do.memoryBytes;
  // Dev Squad's cell sized by node: a D4ps_v6 pool at most one node, holding 11 GiB of sessions.
  const byNode = (burst: { nodes: string[]; most?: number; node?: number }, steady?: { nodes: string[]; most?: number; node?: number }) => ({
    memoryBytes: 0,
    reserveBytes: 3 * GiB,
    pools: {
      burst: { nodeBytes: (burst.node ?? 11) * GiB, mostNodes: burst.most ?? 1, nodes: burst.nodes },
      ...(steady ? { steady: { nodeBytes: (steady.node ?? 12) * GiB, mostNodes: steady.most ?? 1, nodes: steady.nodes } } : {}),
    },
  });
  const placement = (id: string, job: "do" | "explore", cellId: string, productSlug = "afk"): Placement => ({
    sessionId: id,
    cellId,
    cellName: "Dev Squad's cell",
    clientId: "client",
    clientSlug: "client",
    productId: "p",
    productSlug,
    job,
    size: sizeFor(job, productSlug),
    warm: warmPoolFor(job, productSlug),
  });

  afterEach(() => {
    for (const id of ["d1", "d2", "e1", "e2", "e3"]) released(id);
  });

  it("admits a Do into a burst pool at zero, onto the node it will make", async () => {
    reportSessions("n1", { budget: byNode({ nodes: [] }), server: "", sandboxes: [] });
    const p = placement("d1", "do", "n1");
    expect(await admit(p, undefined, 1_000)).toBe("cold");
    expect(p.pool).toBe("burst");
    // Counted while it starts.
    expect(cellPools("n1")!.burst.unplaced).toEqual([doBytes]);
  });

  it("seeds each node with what the cell says runs on it", () => {
    reportSessions("n2", {
      budget: byNode({ nodes: ["aks-1", "aks-2"], most: 2 }),
      server: "",
      sandboxes: [
        { session: "x1", job: "do", mode: "Running", memoryBytes: doBytes, pool: "burst", node: "aks-1" },
        { session: "x2", job: "do", mode: "Running", memoryBytes: doBytes, pool: "burst", node: null, waiting: "node" },
        { session: "x3", job: "do", mode: "Suspended", memoryBytes: doBytes, pool: "burst", node: null },
      ],
    });
    const pools = cellPools("n2")!;
    expect([...pools.burst.onNodes]).toEqual([["aks-1", doBytes], ["aks-2", 0]]);
    expect(pools.burst.unplaced).toEqual([doBytes]);
  });

  it("never admits a session no node of its pools can hold, and says so at once", async () => {
    reportSessions("n3", { budget: byNode({ nodes: [] }), server: "", sandboxes: [] });
    // acme-shop's Dos are 12 GiB, past the 11 GiB a node holds: clamped at it, never held (AFK-10860).
    expect(neverHeld("n3", "Dev Squad's cell", "do", sizeFor("do", "acme-shop"))).toBeNull();
    expect(sessions.clampedSize("n3", "do", sizeFor("do", "acme-shop")).memoryBytes).toBe(11 * GiB);
    // A pool with no nodes at all holds nothing.
    reportSessions("n5", { budget: byNode({ nodes: [], most: 0 }), server: "", sandboxes: [] });
    expect(neverHeld("n5", "Dev Squad's cell", "explore", SESSION_SIZES.conversation)).toMatch(/more than a node of any/);
    expect(neverHeld("n1", "Dev Squad's cell", "do", SESSION_SIZES.do)).toBeNull();
    // A Verify is judged as a Do (AFK-3977), its pool's nodes nothing.
    expect(neverHeld("n5", "Dev Squad's cell", "verify", sizeFor("do", "acme-shop"))).toMatch(/^a verify session needs .* more than a node of Dev Squad's cell's pool holds/);
    expect(neverHeld("n1", "Dev Squad's cell", "verify", SESSION_SIZES.do)).toBeNull();
  });

  it("fills the steady pool with conversations before the burst pool", async () => {
    // Steady holds 12 GiB: eight 1.5 GiB conversations, then the ninth goes to burst.
    const sandboxes = Array.from({ length: 8 }, (_, i) => ({ session: `c${i}`, job: "explore", mode: "Running" as const, memoryBytes: talk, pool: "steady" as const, node: "steady-1" }));
    reportSessions("n6", { budget: byNode({ nodes: [] }, { nodes: ["steady-1"] }), server: "", sandboxes: sandboxes.slice(0, 7) });
    const e1 = placement("e1", "explore", "n6");
    await admit(e1, undefined, 1_000);
    expect(e1.pool).toBe("steady");
    reportSessions("n6", { budget: byNode({ nodes: [] }, { nodes: ["steady-1"] }), server: "", sandboxes });
    released("e1");
    const e2 = placement("e2", "explore", "n6");
    await admit(e2, undefined, 1_000);
    expect(e2.pool).toBe("burst");
    // A Do goes to burst, never steady, and a Verify with it (AFK-3977).
    expect(placeByNode("n6", "do", SESSION_SIZES.do)).toBe("burst");
    expect(placeByNode("n6", "verify", SESSION_SIZES.do)).toBe("burst");
  });

  it("orders warm pods onto the steady pool inside the reserve and what it has room for", () => {
    reportSessions("n8", { budget: byNode({ nodes: [] }, { nodes: ["steady-1"], node: 4 }), server: "", sandboxes: [] });
    const pools = ["a", "b", "c"].map((clientId) => ({ clientId, pool: "warm-conversation" }));
    // A 4 GiB steady node holds two; the 3 GiB reserve also caps it at two.
    expect(warmPlanByNode({ reserveBytes: 3 * GiB }, cellPools("n8", { queued: true })!, pools).map((w) => w.replicas)).toEqual([1, 1, 0]);
    // A conversation on steady leaves room for one.
    reportSessions("n8", {
      budget: byNode({ nodes: [] }, { nodes: ["steady-1"], node: 4 }),
      server: "",
      sandboxes: [{ session: "c1", job: "explore", mode: "Running", memoryBytes: talk, pool: "steady", node: "steady-1" }],
    });
    expect(warmPlanByNode({ reserveBytes: 3 * GiB }, cellPools("n8", { queued: true })!, pools).map((w) => w.replicas)).toEqual([1, 0, 0]);
  });

  it("puts a claimed warm pod's session on the steady pool", async () => {
    reportSessions("n9", {
      budget: byNode({ nodes: [] }, { nodes: ["steady-1"] }),
      server: "",
      sandboxes: [],
      warm: [{ clientId: "client", pool: "warm-conversation", ready: 1, total: 1 }],
    });
    const e3 = placement("e3", "explore", "n9");
    expect(await admit(e3, undefined, 1_000)).toBe("warm");
    expect(e3.pool).toBe("steady");
  });

  it("tells a booting session when its pod waits for a node its pool is making", () => {
    const g = globalThis as unknown as { __afkCellSessions: { nodeWaits: Map<string, unknown> } };
    const told: (string | null)[] = [];
    sessions.onPodWaits("w-1", "n11", (waiting) => void told.push(waiting));
    reportSessions("n11", { budget: byNode({ nodes: [] }), server: "", sandboxes: [{ session: "w-1", job: "do", mode: "Running", memoryBytes: doBytes, pool: "burst", node: null }] });
    expect(told).toEqual([null]);
    reportSessions("n11", { budget: byNode({ nodes: [] }), server: "", sandboxes: [{ session: "w-1", job: "do", mode: "Running", memoryBytes: doBytes, pool: "burst", node: null, waiting: "node" }] });
    expect(told).toEqual([null, "node"]);
    g.__afkCellSessions.nodeWaits.delete("w-1");
  });

  it("fails a booting start at the report that says its pod was refused, naming the quota (AFK-4374)", async () => {
    const { cellStartReading, resetStartWatchForTests } = await import("./start-watch");
    resetStartWatchForTests();
    const now = Date.now();
    const sandbox = { session: "q-1", job: "do", mode: "Running" as const, memoryBytes: doBytes };
    const why = 'pods "s-q-1" is forbidden: exceeded quota: afk-cell, requested: limits.memory=6Gi, used: limits.memory=58Gi, limited: limits.memory=60Gi';
    const refusal = podRefusal("q-1", "n12", "Dev Squad's cell", now);
    let failed: Error | null = null;
    refusal.failed.catch((e: Error) => void (failed = e));
    // A refusal of the same Sandbox from before this start, resumed now: passed over.
    reportSessions("n12", { budget: { memoryBytes: 64 * GiB, reserveBytes: 0 }, server: "", sandboxes: [{ ...sandbox, refused: "an old one", refusedAt: now - 10 * 60_000 }] });
    await Promise.resolve();
    expect(failed).toBeNull();
    expect(refusal.refused()).toBe(false);
    reportSessions("n12", { budget: { memoryBytes: 64 * GiB, reserveBytes: 0 }, server: "", sandboxes: [{ ...sandbox, refused: why, refusedAt: now + 1_000 }] });
    await Promise.resolve();
    expect(failed).not.toBeNull();
    expect(failed!.message).toBe(`its pod in Dev Squad's cell was refused: ${why}`);
    expect(refusal.refused()).toBe(true);
    expect(cellStartReading("n12").failures).toBe(1);
    // Told once: a later report of the same refusal counts no second failure.
    reportSessions("n12", { budget: { memoryBytes: 64 * GiB, reserveBytes: 0 }, server: "", sandboxes: [{ ...sandbox, refused: why, refusedAt: now + 1_000 }] });
    expect(cellStartReading("n12").failures).toBe(1);
    refusal.done();
  });

  it("fails a booting start at the report that says the cloud refused the session's disk, naming it as the disk's (AFK-5153)", async () => {
    const { cellStartReading, resetStartWatchForTests } = await import("./start-watch");
    resetStartWatchForTests();
    const now = Date.now();
    const why = "failed to provision volume with StorageClass \"csi-cinder-high-speed-gen2\": rpc error: code = Internal desc = CreateVolume failed with error Request Entity Too Large: 413";
    const refusal = podRefusal("q-disk", "n12", "Globex's cell", now);
    reportSessions("n12", { budget: { memoryBytes: 64 * GiB, reserveBytes: 0 }, server: "", sandboxes: [{ session: "q-disk", job: "explore", mode: "Running", memoryBytes: doBytes, refused: why, refusedAt: now + 1_000, refusedDisk: true }] });
    await expect(refusal.failed).rejects.toThrow(`its disk in Globex's cell was refused: ${why}`);
    expect(refusal.disk()).toBe(true);
    expect(cellStartReading("n12").failures).toBe(1);
    refusal.done();
  });

  it("fails a booting start once its pod has been stuck on an image two minutes, naming the container and why (AFK-9570)", async () => {
    const { cellStartReading, resetStartWatchForTests } = await import("./start-watch");
    resetStartWatchForTests();
    const now = Date.now();
    const sandbox = { session: "q-stuck", job: "explore", mode: "Running" as const, memoryBytes: doBytes };
    const stuck = (sinceMs: number) => ({ container: "runner", reason: "ErrImagePull", message: "failed to pull and unpack image: not found", since: new Date(now - sinceMs).toISOString() });
    const refusal = podRefusal("q-stuck", "n12", "afk-integration's cell", now);
    let failed: Error | null = null;
    refusal.failed.catch((e: Error) => void (failed = e));
    // Stuck under two minutes: a registry's blip the kubelet's backoff may outlast, so still waited on.
    reportSessions("n12", { budget: { memoryBytes: 64 * GiB, reserveBytes: 0 }, server: "", sandboxes: [{ ...sandbox, stuck: stuck(POD_STUCK_MS - 10_000) }] });
    await Promise.resolve();
    expect(failed).toBeNull();
    reportSessions("n12", { budget: { memoryBytes: 64 * GiB, reserveBytes: 0 }, server: "", sandboxes: [{ ...sandbox, stuck: stuck(POD_STUCK_MS) }] });
    await Promise.resolve();
    expect(failed!.message).toBe("its pod in afk-integration's cell can't come up: runner: ErrImagePull: failed to pull and unpack image: not found");
    expect(refusal.refused()).toBe(true);
    expect(refusal.disk()).toBe(false);
    expect(cellStartReading("n12").failures).toBe(1);
    refusal.done();
  });

  it("stops waiting for a refusal once its start is done, and a later wait isn't ended by an earlier one's done (AFK-4374)", async () => {
    const first = podRefusal("q-2", "n12", "Dev Squad's cell");
    const second = podRefusal("q-2", "n12", "Dev Squad's cell");
    first.done();
    reportSessions("n12", { budget: { memoryBytes: 64 * GiB, reserveBytes: 0 }, server: "", sandboxes: [{ session: "q-2", job: "do", mode: "Running", memoryBytes: doBytes, refused: "exceeded quota: afk-cell" }] });
    await expect(second.failed).rejects.toThrow(/was refused: exceeded quota: afk-cell/);
    second.done();
    const third = podRefusal("q-3", "n12", "Dev Squad's cell");
    third.done();
    reportSessions("n12", { budget: { memoryBytes: 64 * GiB, reserveBytes: 0 }, server: "", sandboxes: [{ session: "q-3", job: "do", mode: "Running", memoryBytes: doBytes, refused: "exceeded quota: afk-cell" }] });
    await Promise.resolve();
    expect(third.refused()).toBe(false);
  });

  describe("a warm claim in flight (AFK-3956)", () => {
    // Steady's one 12 GiB node holding seven conversations: room for the warm pod alone.
    const running = (n: number, extra: { session: string; warm?: boolean }[] = []) => [
      ...Array.from({ length: n }, (_, i) => ({ session: `r${i}`, job: "explore", mode: "Running" as const, memoryBytes: talk, pool: "steady" as const, node: "steady-1" })),
      ...extra.map((x) => ({ ...x, job: "explore", mode: "Running" as const, memoryBytes: talk, pool: "steady" as const, node: "steady-1" })),
    ];
    const report = (sandboxes: ReturnType<typeof running>, ready = 1) =>
      reportSessions("n13", { budget: byNode({ nodes: [] }, { nodes: ["steady-1"] }), server: "", sandboxes, warm: [{ clientId: "client", pool: "warm-conversation", ready, total: ready }] });
    const replicas = async () => (await warmOrders("n13"))!.map((o) => o.replicas);

    afterEach(() => vi.unstubAllEnvs());

    it("keeps its pool ordered on a busy cell until the claim binds", async () => {
      vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "zot/afk/runner:1");
      vi.stubEnv("AFK_CELL_TOOLCHAIN", JSON.stringify({ image: "zot/afk/toolchain:1", uid: 1000, gid: 1000, path: "/usr/bin" }));
      report(running(7));
      expect(await replicas()).toEqual([1]);
      const e1 = placement("e1", "explore", "n13");
      expect(await admit(e1, undefined, 1_000)).toBe("warm");
      // Its room is the warm pod's: counted as new room too, it ordered its own pool to none.
      expect(cellPools("n13", { queued: true })!.steady!.unplaced).toEqual([]);
      expect(await replicas()).toEqual([1]);
      // A conversation that came in beside it fills the node: the pool still keeps the pod being claimed.
      report(running(8));
      expect(await replicas()).toEqual([1]);
      // Bound, its Sandbox reported as its own: the full node orders the pool to none.
      report(running(8, [{ session: "e1", warm: true }]), 0);
      expect(await replicas()).toEqual([0]);
    });

    it("holds its pool off warm starts for a while after a claim that bound nothing, and a bind lifts it", async () => {
      report(running(6));
      const e2 = placement("e2", "explore", "n13");
      expect(await admit(e2, undefined, 1_000)).toBe("warm");
      unbound(e2);
      released("e2");
      expect(warmHeld(e2)).toBe(true);
      // The next conversation starts cold, though the pool says its pod is ready.
      const e3 = placement("e3", "explore", "n13");
      expect(warmReady(e3)).toBe(false);
      expect(await admit(e3, undefined, 1_000)).toBe("cold");
      expect(warmHeld(e3, Date.now() + UNBOUND_HOLD_MS + 1)).toBe(false);
      expect(warmReady(e3)).toBe(true);
      // A claim on the pool that binds lifts a hold at once.
      unbound(e2);
      const g = globalThis as unknown as { __afkCellSessions: { claiming: Map<string, Placement> } };
      g.__afkCellSessions.claiming.set("e1", placement("e1", "explore", "n13"));
      report(running(6, [{ session: "e1", warm: true }]));
      expect(warmHeld(e3)).toBe(false);
    });
  });

  describe("who claims a warm pod, and which pools have one (AFK-4344)", () => {
    const ready = (cellId: string) =>
      reportSessions(cellId, { budget: byNode({ nodes: [] }, { nodes: ["steady-1"] }), server: "", sandboxes: [], warm: [{ clientId: "client", pool: "warm-conversation", ready: 1, total: 1 }] });
    const role = (id: string, job: "ops_manager" | "verify", cellId: string): Placement => ({ ...placement(id, "explore", cellId), job, size: sizeFor(job, "afk"), warm: warmPoolFor(job, "afk") });

    afterEach(() => {
      for (const id of ["r1", "r2", "v1", "w1", "w2", "w3"]) released(id);
      vi.unstubAllEnvs();
    });

    it("starts a role, a wake, a route, a Do and a Verify cold beside a ready warm pod", async () => {
      ready("n14");
      // A role woken by its clock, a tell or a route, and a platform wake: no person waits.
      expect(await admit(forStart(role("r1", "ops_manager", "n14"), false), undefined, 1_000)).toBe("cold");
      expect(await admit(forStart(placement("w1", "explore", "n14"), false), undefined, 1_000)).toBe("cold");
      // A Do and a Verify start cold even where a person's message revives them.
      expect(await admit(forStart(placement("d1", "do", "n14"), true), undefined, 1_000)).toBe("cold");
      expect(await admit(forStart(role("v1", "verify", "n14"), true), undefined, 1_000)).toBe("cold");
      // And the pod is still there for the next person.
      expect(warmReady(placement("w2", "explore", "n14"))).toBe(true);
    });

    it("gives the ready warm pod to an exploration a person starts, or a role a person's message revives", async () => {
      ready("n15");
      expect(await admit(forStart(placement("w1", "explore", "n15"), true), undefined, 1_000)).toBe("warm");
      released("w1");
      expect(await admit(forStart(role("r2", "ops_manager", "n15"), true), undefined, 1_000)).toBe("warm");
    });

    it("orders the busiest pool first and none to a pool nobody started a session in", () => {
      const pools = [
        { clientId: "a", pool: "warm-conversation" },
        { clientId: "b", pool: "warm-conversation" },
        { clientId: "b", pool: "warm-conversation-acme-shop" },
        { clientId: "c", pool: "warm-conversation" },
      ];
      const uses = new Map([["b/warm-conversation-acme-shop", 9], ["c/warm-conversation", 2], ["a/warm-conversation", 2]]);
      const { used, unused } = byPersonUse(pools, uses);
      // Ties keep the order given.
      expect(used.map((p) => `${p.clientId}/${p.pool}`)).toEqual(["b/warm-conversation-acme-shop", "a/warm-conversation", "c/warm-conversation"]);
      expect(unused).toEqual([{ clientId: "b", pool: "warm-conversation" }]);
    });

    it("fills a cell's reserve from the pools people used most, where it has more pools than room", async () => {
      vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "zot/afk/runner:1");
      vi.stubEnv("AFK_CELL_TOOLCHAIN", JSON.stringify({ image: "zot/afk/toolchain:1", uid: 1000, gid: 1000, path: "/usr/bin" }));
      // Four clients by name and a 3 GiB reserve: room for two conversation pods.
      vi.mocked(dbModule.clientsOfCell).mockResolvedValueOnce(["a", "b", "c", "d"].map((id) => ({ id, slug: id, name: id })));
      vi.mocked(dbModule.personStartsInCell).mockResolvedValueOnce([
        { clientId: "d", productSlug: "shop", starts: 12 },
        { clientId: "c", productSlug: null, starts: 3 },
        { clientId: "a", productSlug: "x", starts: 1 },
      ]);
      reportSessions("n16", { budget: byNode({ nodes: [] }, { nodes: ["steady-1"] }), server: "", sandboxes: [] });
      const orders = (await warmOrders("n16"))!;
      expect(orders.map((o) => [o.clientId, o.replicas])).toEqual([
        // By name, a and b would have had them; by use, d and c do.
        ["d", 1],
        ["c", 1],
        ["a", 0],
        // Nobody started a session in b's pool this week: none, and its room left for cold starts.
        ["b", 0],
      ]);
    });
  });

  it("asks a warm pod at most what a conversation may there (AFK-10860), its limit the steady pool's node (AFK-11778)", async () => {
    vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "zot/afk/runner:1");
    vi.stubEnv("AFK_CELL_TOOLCHAIN", JSON.stringify({ image: "zot/afk/toolchain:1", uid: 1000, gid: 1000, path: "/usr/bin" }));
    vi.mocked(dbModule.clientsOfCell).mockResolvedValueOnce([{ id: "a", slug: "a", name: "a" }]);
    vi.mocked(dbModule.personStartsInCell).mockResolvedValueOnce([{ clientId: "a", productSlug: null, starts: 3 }]);
    // Its steady node gives a pod 1 GiB beside its DaemonSets and the cluster's own workloads.
    sessions.noteCellCluster("n17", { version: "1.37.0", nodes: [{ name: "steady-1", pool: "steady", kubelet: "v1.37.0", capacityBytes: 12.5 * GiB, allocatableBytes: 12 * GiB, daemonBytes: GiB, workloadBytes: 10 * GiB, swapBytes: 0 }], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
    reportSessions("n17", { budget: byNode({ nodes: [] }, { nodes: ["steady-1"] }), server: "", sandboxes: [] });
    const [order] = (await warmOrders("n17"))!;
    expect([order.replicas, order.resources.requests.memory, order.resources.limits.memory, order.memoryBytes]).toEqual([1, "1024Mi", "12288Mi", GiB]);
  });

  it("gives a warm pod on a cell that sizes no pool its node's room less its DaemonSets, however the cluster's own workloads move (AFK-11778)", async () => {
    vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "zot/afk/runner:1");
    vi.stubEnv("AFK_CELL_TOOLCHAIN", JSON.stringify({ image: "zot/afk/toolchain:1", uid: 1000, gid: 1000, path: "/usr/bin" }));
    // A cell's count of people's starts is kept a while, so read once.
    vi.mocked(dbModule.personStartsInCell).mockResolvedValueOnce([{ clientId: "a", productSlug: null, starts: 3 }]);
    const order = async (workloadGiB: number) => {
      vi.mocked(dbModule.clientsOfCell).mockResolvedValueOnce([{ id: "a", slug: "a", name: "a" }]);
      sessions.noteCellCluster("n18", { version: "1.37.0", nodes: [{ name: "n1", pool: "burst", kubelet: "v1.37.0", capacityBytes: 16.5 * GiB, allocatableBytes: 16 * GiB, daemonBytes: 0.25 * GiB, workloadBytes: workloadGiB * GiB, swapBytes: 0 }], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
      reportSessions("n18", { budget: { memoryBytes: 8.5 * GiB, reserveBytes: 4 * GiB }, server: "", sandboxes: [] });
      const [o] = (await warmOrders("n18"))!;
      return [o.resources.requests.memory, o.resources.limits.memory, o.memoryBytes];
    };
    expect(await order(6)).toEqual(["1536Mi", "16128Mi", 1.5 * GiB]);
    // The hub's pods during a rollout: the limit, and so the pool's template, stay as they were.
    expect(await order(9)).toEqual(["1536Mi", "16128Mi", 1.5 * GiB]);
  });

  it("knows a pod no node of the pool could ever hold", () => {
    const pool = (nodeGiB: number, mostNodes: number) => ({ nodeBytes: nodeGiB * GiB, mostNodes, onNodes: new Map<string, number>(), unplaced: [] });
    expect(sessions.everHolds(pool(12, 2), 12 * GiB)).toBe(true);
    expect(sessions.everHolds(pool(12, 2), 13 * GiB)).toBe(false);
    expect(sessions.everHolds(pool(12, 0), 1 * GiB)).toBe(false);
    expect(sessions.everHolds(undefined, 1)).toBe(false);
  });

  it("leaves a cell that reports no pools to its whole memory", () => {
    reportSessions("n12", { budget, server: "", sandboxes: [] });
    expect(cellPools("n12")).toBeNull();
    expect(placeByNode("n12", "explore", SESSION_SIZES.conversation)).toBeNull();
    expect(neverHeld("n12", "x", "do", { ...SESSION_SIZES.do, memoryBytes: 8 * GiB })).toBeNull();
    // Past it, clamped at it less the reserve, as a Do there may ask (AFK-10860).
    expect(neverHeld("n12", "x", "do", { ...SESSION_SIZES.do, memoryBytes: 10 * GiB })).toBeNull();
    expect(sessions.clampedSize("n12", "do", { ...SESSION_SIZES.do, memoryBytes: 10 * GiB }).memoryBytes).toBe(7.5 * GiB);
  });
});
