import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Sizes learned from each product's own sessions (AFK-2625), off-cluster:
 * how a reading becomes a size, and what a session's placement asks of its
 * cell.
 */

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const db = vi.hoisted(() => ({
  reading: { lives: 0, memoryBytes: null as number | null, cores: null as number | null },
  reads: 0,
  job: "do",
  title: "Do it",
  readJobs: [] as string[],
  percentiles: [] as (number | undefined)[],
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
  sessionUseReading: async (q: { job: string; exceptTitles?: readonly string[]; percentile?: number }) => {
    db.reads++;
    db.percentiles.push(q.percentile);
    db.readJobs.push(q.exceptTitles ? `${q.job} except ${q.exceptTitles.join(", ")}` : q.job);
    return db.reading;
  },
}));
vi.mock("../store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/sessions")>()),
  getSession: async (id: string) => ({ id, altitude: "todo", attachId: "t1", job: db.job, mode: db.job, title: db.title, createdAt: new Date().toISOString() }),
  sessionMovedBytes: async () => null,
}));
vi.mock("../store/bound/verifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/verifications")>()),
  verificationOfSession: async () => null,
}));
vi.mock("../runner-link", () => ({ liveLink: () => undefined, prepareRunner: vi.fn() }));
vi.mock("../gateway/revocations", () => ({ revokeGatewayTokens: async () => {}, evalEndsWithSession: async () => {} }));
vi.mock("./ask", () => ({ askCell: vi.fn() }));
vi.mock("./joining", () => ({ cellInPool: async () => null }));

const { LEARN, forgetReadings, sizeFromReading } = await import("./learned-sizes");
const { noteCellCluster, placementOf, podResources, reportSessions, roomForDo, SESSION_SIZES, sizedOf } = await import("./sessions");
const { asksWords } = await import("../size-words");
const { doSizeIn } = await import("./session-sizes");

const pools = { burst: { nodeBytes: 12 * GiB, mostNodes: 2, nodes: ["n1"] } };
const reported = () => reportSessions("c1", { budget: { memoryBytes: 24 * GiB, reserveBytes: 1.5 * GiB, pools }, server: "http://x", sandboxes: [] });

beforeEach(() => {
  forgetReadings();
  db.reads = 0;
  db.job = "do";
  db.title = "Do it";
  db.readJobs = [];
  db.percentiles = [];
  db.reading = { lives: 0, memoryBytes: null, cores: null };
});

describe("a reading, as a size", () => {
  const base = SESSION_SIZES.do;

  it("is the job's default with too few lives, or the installation's size where it names one", () => {
    expect(sizeFromReading({ lives: LEARN.fewest - 1, memoryBytes: GiB, cores: 0.2 }, base, null)).toEqual({ size: base, lives: 9, learned: false });
    const floor = { cpuRequestMillis: 500, cpuLimitMillis: 4000, memoryBytes: 12 * GiB };
    expect(sizeFromReading({ lives: 0, memoryBytes: null, cores: null }, base, floor)).toEqual({ size: floor, lives: 0, learned: false });
  });

  it("rounds memory up to 256 MiB and CPU up to 50m, keeping the job's CPU limit", () => {
    expect(sizeFromReading({ lives: 24, memoryBytes: 1.8 * GiB, cores: 0.79 }, base, null)).toEqual({
      size: { memoryBytes: 2 * GiB, cpuRequestMillis: 800, cpuLimitMillis: 2000 },
      lives: 24,
      learned: true,
    });
    // A reading past the job's limit is cut to it (AFK-13336): until then it asked 3000m and raised the limit to match, though a session held to 2000m can't have used 2.96 cores.
    expect(sizeFromReading({ lives: 24, memoryBytes: 300 * MiB, cores: 2.96 }, base, null).size).toEqual({ memoryBytes: 512 * MiB, cpuRequestMillis: 2000, cpuLimitMillis: 2000 });
    expect(sizeFromReading({ lives: 24, memoryBytes: 300 * MiB, cores: 0 }, base, null).size.cpuRequestMillis).toBe(50);
  });

  it("never goes below the installation's size for the product", () => {
    const floor = { cpuRequestMillis: 500, cpuLimitMillis: 4000, memoryBytes: 12 * GiB };
    expect(sizeFromReading({ lives: 50, memoryBytes: 11.3 * GiB, cores: 3 }, base, floor).size).toEqual({ memoryBytes: 12 * GiB, cpuRequestMillis: 3000, cpuLimitMillis: 4000 });
    expect(sizeFromReading({ lives: 50, memoryBytes: 14.1 * GiB, cores: 0.2 }, base, floor).size).toEqual({ memoryBytes: 14.25 * GiB, cpuRequestMillis: 500, cpuLimitMillis: 4000 });
  });

  it("never asks or is let use more CPU than its job's limit before learning, the installation's where higher (AFK-13336)", () => {
    expect(sizeFromReading({ lives: 50, memoryBytes: 3 * GiB, cores: 7.05 }, base, null).size).toEqual({ memoryBytes: 3 * GiB, cpuRequestMillis: 2000, cpuLimitMillis: 2000 });
    expect(sizeFromReading({ lives: 50, memoryBytes: 1 * GiB, cores: 7.05 }, SESSION_SIZES.conversation, null).size).toMatchObject({ cpuRequestMillis: 1000, cpuLimitMillis: 1000 });
    const floor = { cpuRequestMillis: 500, cpuLimitMillis: 4000, memoryBytes: 12 * GiB };
    expect(sizeFromReading({ lives: 50, memoryBytes: 11.3 * GiB, cores: 7.05 }, base, floor).size).toEqual({ memoryBytes: 12 * GiB, cpuRequestMillis: 4000, cpuLimitMillis: 4000 });
  });
});

describe("what a session asks of its cell", () => {
  it("reads its products' use at the percentile its cell names, p95 where it names none (AFK-13695)", async () => {
    db.reading = { lives: 24, memoryBytes: 1.8 * GiB, cores: 0.79 };
    reported();
    await placementOf("s1");
    reportSessions("c1", { budget: { memoryBytes: 24 * GiB, reserveBytes: 1.5 * GiB, pools }, server: "http://x", sandboxes: [], learnedPercentile: 50 });
    await placementOf("s1");
    // The reading at 95 is held, and one at 50 is its own, read afresh.
    await placementOf("s1");
    expect(db.percentiles).toEqual([95, 50]);
    // What the ready sweep reckons a Do of the product asks there reads the same one.
    forgetReadings();
    await doSizeIn("c1", "p1", "widget");
    expect(db.percentiles).toEqual([95, 50, 50]);
    reported();
  });

  it("is the learned reading, limited at a node of its pool", async () => {
    reported();
    db.reading = { lives: 24, memoryBytes: 1.8 * GiB, cores: 0.79 };
    const p = await placementOf("s1");
    expect(p.size).toEqual({ memoryBytes: 2 * GiB, cpuRequestMillis: 800, cpuLimitMillis: 2000, memoryLimitBytes: 12 * GiB });
    expect(podResources(p.size)).toEqual({ requests: { cpu: "800m", memory: "2048Mi" }, limits: { cpu: "2000m", memory: "12288Mi" } });
    const asked = sizedOf(p, "cold", "Widget");
    expect(asked).toMatchObject({ memoryBytes: 2 * GiB, cpuMillis: 800, memoryLimitBytes: 12 * GiB, lives: 24, learned: true, warm: false, moved: false });
    expect(asksWords(asked)).toBe("2.0 GiB and 0.8 CPU, learned from 24 recent Dos of Widget");
  });

  it("is limited at what its node can give it, its allocatable less its DaemonSets' requests, where its cell sizes no pool (AFK-6479, AFK-11778)", async () => {
    // Where the chart sizes pools, the node it sizes them at is the limit, as the case above reads.
    reportSessions("c1", { budget: { memoryBytes: 24 * GiB, reserveBytes: 1.5 * GiB }, server: "http://x", sandboxes: [] });
    const node = { name: "n1", pool: "burst" as const, kubelet: "v1.36.4", capacityBytes: 15 * GiB, allocatableBytes: 14 * GiB, daemonBytes: 0.75 * GiB, swapBytes: 0 };
    noteCellCluster("c1", { version: "1.36.4", nodes: [node], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
    try {
      const p = await placementOf("s1");
      expect(p.size).toEqual({ ...SESSION_SIZES.do, memoryLimitBytes: 13.25 * GiB });
      expect(podResources(p.size).limits.memory).toBe("13568Mi");
    } finally {
      noteCellCluster("c1", { version: "1.36.4", nodes: [], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
    }
  });

  it("starts at the job's default where its product has no record, and says so", async () => {
    reported();
    const p = await placementOf("s1");
    expect(p.size).toEqual({ ...SESSION_SIZES.do, memoryLimitBytes: 12 * GiB });
    expect(p.learned).toEqual({ lives: 0, learned: false });
    expect(asksWords(sizedOf(p, "cold", "Widget"))).toBe("4.5 GiB, the default: Widget has too few recent Dos");
  });

  it("gives a Verify a Do's size and no warm pod, as its default before a product's sizes are learned (AFK-3977)", async () => {
    db.job = "verify";
    reported();
    const k = await placementOf("v2");
    expect(k.size).toEqual({ ...SESSION_SIZES.do, memoryLimitBytes: 12 * GiB });
    expect(k.warm).toBeNull();
  });

  it("gives a codebase pass a Do's size, a Do's reading and no warm pod, and the tech lead's other wakes a conversation's (AFK-4571)", async () => {
    db.job = "tech_lead";
    db.title = "Codebase pass · 11 Nov 2026";
    reported();
    db.reading = { lives: 24, memoryBytes: 3.3 * GiB, cores: 1.2 };
    const k = await placementOf("pass2");
    expect(k).toMatchObject({ job: "tech_lead", codebasePass: true, warm: null });
    expect(k.size).toMatchObject({ memoryBytes: 3.5 * GiB, memoryLimitBytes: 12 * GiB });
    expect(k.warm).toBeNull();
    expect(db.readJobs).toEqual(["do"]);
    expect(asksWords(sizedOf(k, "cold", "Widget"))).toBe("3.5 GiB and 1.2 CPU, learned from 24 recent Dos of Widget");

    db.title = "Tech lead · 11 Nov 2026";
    db.reading = { lives: 0, memoryBytes: null, cores: null };
    const other = await placementOf("tl1");
    expect(other.codebasePass).toBeUndefined();
    expect(other.size).toMatchObject(SESSION_SIZES.conversation);
    expect(other.warm).toBe("warm-conversation");
    // Its reading leaves the passes out.
    expect(db.readJobs).toEqual(["do", "tech_lead except Codebase pass · %, Architecture pass · %"]);
  });

  it("reads the record once in five minutes per product and job", async () => {
    reported();
    db.reading = { lives: 24, memoryBytes: 1.8 * GiB, cores: 0.79 };
    await placementOf("s1");
    await placementOf("s2");
    await roomForDo("p1");
    expect(db.reads).toBe(1);
  });
});

describe("a learned CPU ask past its node (AFK-13336)", () => {
  const at = () => new Date().toISOString();
  const kind = (cpu: Partial<{ allocatableMillis: number; daemonMillis: number; workloadMillis: number }>) => ({ name: "afk-local-control-plane", pool: "burst" as const, kubelet: "v1.36.4", capacityBytes: 20 * GiB, allocatableBytes: 19.5 * GiB, daemonBytes: 0, workloadBytes: 0, swapBytes: 0, ...cpu });
  const onNode = async (node: ReturnType<typeof kind>, overheadMillis?: number) => {
    reportSessions("c1", { budget: { memoryBytes: 19.5 * GiB, reserveBytes: 1.5 * GiB, ...(overheadMillis ? { overheadMillis } : {}) }, server: "http://x", sandboxes: [] });
    noteCellCluster("c1", { version: "1.36.4", nodes: [node], swap: "none", throttling: false, resize: false, unread: null, at: at() });
  };
  const none = () => noteCellCluster("c1", { version: "1.36.4", nodes: [], swap: "none", throttling: false, resize: false, unread: null, at: at() });

  it("asks at most a Do's and a conversation's limit of a product that read 7.05 cores, and each fits a node of 6 CPUs", async () => {
    await onNode(kind({ allocatableMillis: 6000, daemonMillis: 100, workloadMillis: 1650 }));
    db.reading = { lives: 50, memoryBytes: 3 * GiB, cores: 7.05 };
    try {
      const d = await placementOf("s1");
      expect(podResources(d.size)).toMatchObject({ requests: { cpu: "2000m" }, limits: { cpu: "2000m" } });
      db.job = "explore";
      const c = await placementOf("e1");
      expect(podResources(c.size)).toMatchObject({ requests: { cpu: "1000m" }, limits: { cpu: "1000m" } });
      for (const p of [d, c]) expect(p.size.cpuRequestMillis).toBeLessThanOrEqual(6000 - 100 - 1650);
      // Memory learned and clamped as before.
      expect(d.size.memoryBytes).toBe(3 * GiB);
    } finally {
      none();
    }
  });

  it("cuts a request past what the largest node of its pool gives to it, its limit kept, so the session starts", async () => {
    await onNode(kind({ allocatableMillis: 1800, daemonMillis: 100, workloadMillis: 200 }));
    db.reading = { lives: 50, memoryBytes: 3 * GiB, cores: 7.05 };
    try {
      expect(podResources((await placementOf("s1")).size)).toMatchObject({ requests: { cpu: "1500m" }, limits: { cpu: "2000m" } });
      // A sandboxed pod's RuntimeClass CPU comes off it too.
      await onNode(kind({ allocatableMillis: 1800, daemonMillis: 100, workloadMillis: 200 }), 250);
      expect((await placementOf("s1")).size).toMatchObject({ cpuRequestMillis: 1250, cpuLimitMillis: 2000 });
      // A request that fits is left as it is.
      db.reading = { lives: 50, memoryBytes: 3 * GiB, cores: 0.79 };
      forgetReadings();
      expect((await placementOf("s1")).size).toMatchObject({ cpuRequestMillis: 800, cpuLimitMillis: 2000 });
    } finally {
      none();
    }
  });

  it("clamps nothing by the node where its agent sent no node's CPU, or no DaemonSets' read, as one from before", async () => {
    db.reading = { lives: 50, memoryBytes: 3 * GiB, cores: 7.05 };
    try {
      await onNode(kind({}));
      expect((await placementOf("s1")).size).toMatchObject({ cpuRequestMillis: 2000, cpuLimitMillis: 2000 });
      await onNode(kind({ allocatableMillis: 1000 }));
      expect((await placementOf("s1")).size).toMatchObject({ cpuRequestMillis: 2000, cpuLimitMillis: 2000 });
      // Nor where its DaemonSets and workloads leave the node nothing to give.
      await onNode(kind({ allocatableMillis: 1000, daemonMillis: 400, workloadMillis: 600 }));
      expect((await placementOf("s1")).size).toMatchObject({ cpuRequestMillis: 2000, cpuLimitMillis: 2000 });
    } finally {
      none();
    }
  });
});

