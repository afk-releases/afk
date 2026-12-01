import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a session asks of a one-node cell whose node also runs the cluster's
 * own workloads (AFK-10860), off-cluster: its memory request clamped at what
 * the node can give its pod beside them, less the reserve for a Do or a
 * codebase pass, and held only where that leaves it nothing; its limit what
 * the node gives a pod as its shape sets it, whatever the workloads hold
 * (AFK-11778).
 */

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const db = vi.hoisted(() => ({
  reading: { lives: 0, memoryBytes: null as number | null, cores: null as number | null },
  reads: 0,
  job: "do",
  title: "Do it",
  readJobs: [] as string[],
  moved: null as number | null,
}));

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
  getTodo: async () => ({ id: "t1", productId: "p1" }),
  getProduct: async () => ({ id: "p1", slug: "widget", name: "Widget", clientId: "cl1", repos: [] }),
  listProductRepos: async () => [],
  listProducts: async () => [],
}));
vi.mock("../store/bound/resource-use", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/resource-use")>()),
  sessionUseReading: async (q: { job: string; exceptTitles?: readonly string[] }) => {
    db.reads++;
    db.readJobs.push(q.exceptTitles ? `${q.job} except ${q.exceptTitles.join(", ")}` : q.job);
    return db.reading;
  },
}));
vi.mock("../store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/sessions")>()),
  getSession: async (id: string) => ({ id, altitude: "todo", attachId: "t1", job: db.job, mode: db.job, title: db.title, createdAt: new Date().toISOString() }),
  sessionMovedBytes: async () => db.moved,
}));
vi.mock("../store/bound/verifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/verifications")>()),
  verificationOfSession: async () => null,
}));
vi.mock("../runner-link", () => ({ liveLink: () => undefined, prepareRunner: vi.fn() }));
vi.mock("../gateway/revocations", () => ({ revokeGatewayTokens: async () => {}, evalEndsWithSession: async () => {} }));
vi.mock("./ask", () => ({ askCell: vi.fn() }));
vi.mock("./joining", () => ({ cellInPool: async () => null }));

const { forgetReadings } = await import("./learned-sizes");
const { doSizeIn } = await import("./session-sizes");
const { clampedSize, neverHeld, neverHoldsDo, noteCellCluster, placementOf, podResources, reportSessions, sessionCap, sizedOf, SESSION_SIZES } = await import("./sessions");
const { asksWords } = await import("../size-words");

// The local sample's one 16 GiB node, its DaemonSets, and the hub's and the cell's own parts beside them.
// What its shape gives a pod: its allocatable less its DaemonSets' 0.25 GiB.
const NODE = 15.75 * GiB;
const onSample = (o: { workloadGiB?: number; daemons?: boolean; reserveGiB?: number; grows?: boolean } = {}) => {
  const n = { name: "n1", pool: "burst" as const, kubelet: "v1.37.0", capacityBytes: 16.5 * GiB, allocatableBytes: 16 * GiB, ...(o.daemons === false ? {} : { daemonBytes: 0.25 * GiB }), workloadBytes: (o.workloadGiB ?? 9.75) * GiB, swapBytes: 0 };
  noteCellCluster("c1", { version: "1.37.0", nodes: [n], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
  // A pool that can still add a node keeps no reserve beside its Dos (AFK-10246).
  const pools = o.grows ? { pools: { burst: { nodeBytes: 16 * GiB, mostNodes: 2, nodes: ["n1"] } } } : {};
  reportSessions("c1", { budget: { memoryBytes: 8.5 * GiB, reserveBytes: (o.reserveGiB ?? 1.5) * GiB, ...pools }, server: "http://x", sandboxes: [] });
};

beforeEach(() => {
  forgetReadings();
  db.job = "do";
  db.title = "Do it";
  db.moved = null;
  // The sample's Dos learned 7.0 GiB.
  db.reading = { lives: 24, memoryBytes: 7 * GiB, cores: 0.5 };
});

describe("a Do on a one-node cell beside the cluster's own workloads (AFK-10860)", () => {
  it("asks at most what the node gives its pod, less the reserve its pool can't grow past, its limit the node's", async () => {
    onSample();
    expect(sessionCap("c1", "do")).toBe(4.5 * GiB);
    const p = await placementOf("s1");
    expect(p.size).toEqual({ cpuRequestMillis: 500, cpuLimitMillis: 2000, memoryBytes: 4.5 * GiB, memoryLimitBytes: NODE });
    expect(p.clampedFrom).toBe(7 * GiB);
    expect(podResources(p.size)).toEqual({ requests: { cpu: "500m", memory: "4608Mi" }, limits: { cpu: "2000m", memory: "16128Mi" } });
    // The ready sweep and Activity read the same size.
    expect((await doSizeIn("c1", "p1", "widget")).memoryBytes).toBe(4.5 * GiB);
  });

  it("asks all of it where its pool can still add a node", async () => {
    onSample({ grows: true });
    const p = await placementOf("s1");
    // Its limit is the node the chart sizes its pool at.
    expect([p.size.memoryBytes, p.size.memoryLimitBytes]).toEqual([6 * GiB, 16 * GiB]);
  });

  it("asks as it learned where that fits, unclamped", async () => {
    onSample({ workloadGiB: 2 });
    const p = await placementOf("s1");
    expect(p.size).toEqual({ cpuRequestMillis: 500, cpuLimitMillis: 2000, memoryBytes: 7 * GiB, memoryLimitBytes: NODE });
    expect(p.clampedFrom).toBeUndefined();
  });

  it("clamps a job's default size and a size raised by a move alike", async () => {
    // 4 GiB beside them, 2.5 of it a Do's: under the 4.5 GiB default.
    onSample({ workloadGiB: 11.75 });
    db.reading = { lives: 0, memoryBytes: null, cores: null };
    const def = await placementOf("s1");
    expect([def.size.memoryBytes, def.size.memoryLimitBytes, def.clampedFrom]).toEqual([2.5 * GiB, NODE, SESSION_SIZES.do.memoryBytes]);
    db.moved = 9 * GiB;
    const moved = await placementOf("s1");
    expect(moved).toMatchObject({ moved: true, clampedFrom: 9 * GiB });
    expect([moved.size.memoryBytes, moved.size.memoryLimitBytes]).toEqual([2.5 * GiB, NODE]);
  });

  it("is never held for its size while the node gives it anything, and held where the reserve leaves it nothing", async () => {
    onSample();
    expect(neverHeld("c1", "local", "do", { ...SESSION_SIZES.do, memoryBytes: 7 * GiB })).toBeNull();
    expect(await neverHoldsDo("p1")).toBeNull();
    onSample({ reserveGiB: 6 });
    expect(sessionCap("c1", "do")).toBe(0);
    expect(await neverHoldsDo("p1")).toBe("a do session needs 7168 MiB, more than the largest node of local holds (6144 MiB)");
  });

  it("keeps the hold where the node's DaemonSets weren't read, since what a pod gets isn't known", async () => {
    onSample({ daemons: false });
    expect(sessionCap("c1", "do")).toBeNull();
    expect(clampedSize("c1", "do", { ...SESSION_SIZES.do, memoryBytes: 7 * GiB }).memoryBytes).toBe(7 * GiB);
    expect(neverHeld("c1", "local", "do", { ...SESSION_SIZES.do, memoryBytes: 7 * GiB })).toBe("a do session needs 7168 MiB, more than the largest node of local holds (6400 MiB)");
  });

  it("records the size it learned beside the size it asks, and says so in its details", async () => {
    onSample();
    const asked = sizedOf(await placementOf("s1"), "cold", "Widget");
    expect(asked).toMatchObject({ memoryBytes: 4.5 * GiB, learnedBytes: 7 * GiB, memoryLimitBytes: NODE, learned: true });
    expect(asksWords(asked)).toBe("4.5 GiB, the most the cell can give: 7.0 GiB learned from 24 recent Dos of Widget");
    onSample({ workloadGiB: 2 });
    expect(sizedOf(await placementOf("s1"), "cold", "Widget")).toMatchObject({ memoryBytes: 7 * GiB, learnedBytes: 7 * GiB });
  });
});

describe("a codebase pass on that cell, sized and admitted as a Do (AFK-11403)", () => {
  beforeEach(() => {
    db.job = "tech_lead";
    db.title = "Codebase pass · 11 Nov 2026";
  });

  it("asks at most what the node gives its pod, less the reserve its pool can't grow past, its limit the node's", async () => {
    onSample();
    expect(sessionCap("c1", { job: "tech_lead", codebasePass: true })).toBe(4.5 * GiB);
    const p = await placementOf("pass-1");
    expect([p.size.memoryBytes, p.size.memoryLimitBytes, p.clampedFrom]).toEqual([4.5 * GiB, NODE, 7 * GiB]);
    expect(asksWords(sizedOf(p, "cold", "Widget"))).toBe("4.5 GiB, the most the cell can give: 7.0 GiB learned from 24 recent Dos of Widget");
  });

  it("asks all of it where its pool can still add a node", async () => {
    onSample({ grows: true });
    const p = await placementOf("pass-1");
    expect([p.size.memoryBytes, p.size.memoryLimitBytes]).toEqual([6 * GiB, 16 * GiB]);
  });
});

describe("a role session, a Verify or an exploration on that cell (AFK-10860)", () => {
  it.each([
    ["verify", "Verify it"],
    ["explore", "Explore it"],
    ["product_manager", "Product manager · 11 Nov 2026"],
  ])("a %s asks at most all the node gives its pod, no reserve kept, its limit the node's", async (job, title) => {
    onSample();
    db.job = job;
    db.title = title;
    const p = await placementOf(`${job}-1`);
    expect([p.size.memoryBytes, p.size.memoryLimitBytes, p.clampedFrom]).toEqual([6 * GiB, NODE, 7 * GiB]);
  });

  it("a moved conversation too", async () => {
    onSample();
    db.job = "explore";
    db.moved = 8 * GiB;
    const p = await placementOf("e-moved");
    expect([p.size.memoryBytes, p.size.memoryLimitBytes]).toEqual([6 * GiB, NODE]);
  });
});

describe("an exploration a person starts while a warm pod waits on that cell (AFK-11778)", () => {
  it("starts cold at what it learned where that asks more than the warm pod", async () => {
    onSample();
    db.job = "explore";
    db.title = "Explore it";
    const p = await placementOf("e-big");
    expect([p.warm, p.size.memoryBytes, p.size.memoryLimitBytes]).toEqual([null, 6 * GiB, NODE]);
  });

  it("claims the warm pod where what it learned fits, and is given the pod's request and its node's limit", async () => {
    onSample();
    db.job = "explore";
    db.title = "Explore it";
    db.reading = { lives: 24, memoryBytes: GiB, cores: 0.1 };
    const p = await placementOf("e-small");
    expect(p.warm).toBe("warm-conversation");
    expect(sizedOf(p, "warm", "Widget")).toMatchObject({ memoryBytes: SESSION_SIZES.conversation.memoryBytes, memoryLimitBytes: NODE, warm: true });
  });
});

describe("a cold session on a cell whose pools' nodes differ (AFK-11778)", () => {
  // Dos burst onto 12 GiB nodes; conversations and the warm pods also run on the steady pool's 32 GiB one.
  const onPools = () => {
    const node = (name: string, pool: "burst" | "steady", gib: number) => ({ name, pool, kubelet: "v1.37.0", capacityBytes: gib * GiB, allocatableBytes: gib * GiB, daemonBytes: 0.5 * GiB, workloadBytes: 3 * GiB, swapBytes: 0 });
    noteCellCluster("c1", { version: "1.37.0", nodes: [node("n1", "burst", 12), node("n2", "steady", 32)], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
    const pools = { burst: { nodeBytes: 12 * GiB, mostNodes: 3, nodes: ["n1"] }, steady: { nodeBytes: 32 * GiB, mostNodes: 1, nodes: ["n2"] } };
    reportSessions("c1", { budget: { memoryBytes: 44 * GiB, reserveBytes: 1.5 * GiB, overheadBytes: 256 * MiB, pools }, server: "http://x", sandboxes: [] });
  };

  it("limits a Do at the node the chart sizes the burst pool at, and a conversation at the larger pool's, as the warm pods", async () => {
    onPools();
    const { nodeLimitBytes, warmLimitBytes } = await import("./session-sizes");
    const doing = await placementOf("s1");
    expect([doing.size.memoryBytes, doing.size.memoryLimitBytes]).toEqual([7 * GiB, 12 * GiB - 256 * MiB]);
    db.job = "explore";
    db.title = "Explore it";
    const talking = await placementOf("e-1");
    expect([talking.warm, talking.size.memoryBytes, talking.size.memoryLimitBytes]).toEqual([null, 7 * GiB, 32 * GiB - 256 * MiB]);
    expect([nodeLimitBytes("c1", "do"), nodeLimitBytes("c1", "explore"), warmLimitBytes("c1")]).toEqual([12 * GiB - 256 * MiB, 32 * GiB - 256 * MiB, 32 * GiB - 256 * MiB]);
  });
});
