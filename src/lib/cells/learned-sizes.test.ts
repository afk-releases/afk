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

const pools = { burst: { nodeBytes: 12 * GiB, mostNodes: 2, nodes: ["n1"] } };
const reported = () => reportSessions("c1", { budget: { memoryBytes: 24 * GiB, reserveBytes: 1.5 * GiB, pools }, server: "http://x", sandboxes: [] });

beforeEach(() => {
  forgetReadings();
  db.reads = 0;
  db.job = "do";
  db.title = "Do it";
  db.readJobs = [];
  db.reading = { lives: 0, memoryBytes: null, cores: null };
});

describe("a reading, as a size", () => {
  const base = SESSION_SIZES.do;

  it("is the job's default with too few lives, or the installation's size where it names one", () => {
    expect(sizeFromReading({ lives: LEARN.fewest - 1, memoryBytes: GiB, cores: 0.2 }, base, null)).toEqual({ size: base, lives: 9, learned: false });
    const floor = { cpuRequestMillis: 500, cpuLimitMillis: 4000, memoryBytes: 12 * GiB };
    expect(sizeFromReading({ lives: 0, memoryBytes: null, cores: null }, base, floor)).toEqual({ size: floor, lives: 0, learned: false });
  });

  it("rounds memory up to 256 MiB and CPU up to 50m, keeping the job's CPU limit unless the request is past it", () => {
    expect(sizeFromReading({ lives: 24, memoryBytes: 1.8 * GiB, cores: 0.79 }, base, null)).toEqual({
      size: { memoryBytes: 2 * GiB, cpuRequestMillis: 800, cpuLimitMillis: 2000 },
      lives: 24,
      learned: true,
    });
    expect(sizeFromReading({ lives: 24, memoryBytes: 300 * MiB, cores: 2.96 }, base, null).size).toEqual({ memoryBytes: 512 * MiB, cpuRequestMillis: 3000, cpuLimitMillis: 3000 });
    expect(sizeFromReading({ lives: 24, memoryBytes: 300 * MiB, cores: 0 }, base, null).size.cpuRequestMillis).toBe(50);
  });

  it("never goes below the installation's size for the product", () => {
    const floor = { cpuRequestMillis: 500, cpuLimitMillis: 4000, memoryBytes: 12 * GiB };
    expect(sizeFromReading({ lives: 50, memoryBytes: 11.3 * GiB, cores: 3 }, base, floor).size).toEqual({ memoryBytes: 12 * GiB, cpuRequestMillis: 3000, cpuLimitMillis: 4000 });
    expect(sizeFromReading({ lives: 50, memoryBytes: 14.1 * GiB, cores: 0.2 }, base, floor).size).toEqual({ memoryBytes: 14.25 * GiB, cpuRequestMillis: 500, cpuLimitMillis: 4000 });
  });
});

describe("what a session asks of its cell", () => {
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
