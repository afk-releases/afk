import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a Verify asks of a one-node cell that keeps a reserve (AFK-11092),
 * off-cluster: at most the room its node gives a pod beside the sessions its
 * class can't preempt, an idle role's among them, so it starts beside them
 * rather than wait Pending; Dos it preempts, so they leave it its size.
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
  round: null as string | null,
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
  verificationOfSession: async () => (db.round ? { todoId: db.round } : null),
}));
vi.mock("../runner-link", () => ({ liveLink: () => undefined, prepareRunner: vi.fn() }));
vi.mock("../gateway/revocations", () => ({ revokeGatewayTokens: async () => {}, evalEndsWithSession: async () => {} }));
vi.mock("./ask", () => ({ askCell: vi.fn() }));
vi.mock("./joining", () => ({ cellInPool: async () => null }));

const { forgetReadings } = await import("./learned-sizes");
const { noteCellCluster, placementOf, reportSessions, SESSION_SIZES } = await import("./sessions");
const { promiseDoRoom, released } = await import("./session-room");

type Sandbox = { session: string; job: string; mode: "Running"; memoryBytes: number; node: string };
const running = (session: string, job: string, gib: number): Sandbox => ({ session, job, mode: "Running", memoryBytes: gib * GiB, node: "n1" });

// The local sample at 16 GiB: its one node gives a session's pod 5 GiB beside
// the cluster's own workloads, and the cell keeps a 4 GiB reserve beside its Dos.
// A session's limit is what the node's shape gives a pod, its allocatable less
// its DaemonSets (AFK-11778), whatever the workloads hold.
const NODE = 15.75;
const onSample = (sandboxes: Sandbox[], o: { workloadGiB?: number; reserveGiB?: number; grows?: boolean; nodes?: number } = {}) => {
  const n = (name: string) => ({ name, pool: "burst" as const, kubelet: "v1.37.0", capacityBytes: 16.5 * GiB, allocatableBytes: 16 * GiB, daemonBytes: 0.25 * GiB, workloadBytes: (o.workloadGiB ?? 10.75) * GiB, swapBytes: 0 });
  const nodes = Array.from({ length: o.nodes ?? 1 }, (_, i) => n(`n${i + 1}`));
  noteCellCluster("c1", { version: "1.37.0", nodes, swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
  const pools = o.grows ? { pools: { burst: { nodeBytes: 16 * GiB, mostNodes: 2, nodes: ["n1"] } } } : {};
  reportSessions("c1", { budget: { memoryBytes: 5 * GiB, reserveBytes: (o.reserveGiB ?? 4) * GiB, ...pools }, server: "http://x", sandboxes });
};

const verify = async (id = "v1") => {
  db.job = "verify";
  db.title = "Verify it";
  const p = await placementOf(id);
  return [p.size.memoryBytes / GiB, (p.size.memoryLimitBytes ?? 0) / GiB, p.clampedFrom === undefined ? null : p.clampedFrom / GiB];
};

beforeEach(() => {
  forgetReadings();
  db.job = "do";
  db.title = "Do it";
  db.moved = null;
  db.round = null;
  // Too few lives: the job's default, 4.5 GiB.
  db.reading = { lives: 0, memoryBytes: null, cores: null };
});

describe("a Verify on the local sample's one node (AFK-11092)", () => {
  it("asks the room beside an idle role's session, its limit the node's, so it starts at once", async () => {
    onSample([running("r1", "architect", 1.5)]);
    expect(await verify()).toEqual([3.5, NODE, 4.5]);
  });

  it("asks the room beside every session it can't preempt and the warm pods, but not beside a Do", async () => {
    onSample([running("r1", "architect", 1.5), running("e1", "explore", 1), running("d1", "do", 4.5)]);
    expect(await verify()).toEqual([2.5, NODE, 4.5]);
  });

  it("holds none of its own room beside it: its pod as reported, nor the ready sweep's promise to it", async () => {
    db.round = "t1";
    await promiseDoRoom("p1", "t1", "verify");
    onSample([running("r1", "architect", 1.5), running("v1", "verify", 4.5)]);
    expect(await verify()).toEqual([3.5, NODE, 4.5]);
    released("promise:verify:t1");
  });

  it("counts another Verify's promise of room, which its class can't preempt", async () => {
    onSample([]);
    // A promise takes a Do's size, which the reserve clamps to the 1 GiB beside it.
    await promiseDoRoom("p1", "t2", "verify");
    expect(await verify()).toEqual([4, NODE, 4.5]);
    released("promise:verify:t2");
  });

  it("asks its size where the room beside them holds it", async () => {
    onSample([running("r1", "architect", 1.5)], { workloadGiB: 4 });
    expect(await verify()).toEqual([4.5, NODE, null]);
  });

  it("asks as before where nothing is left beside them, and waits", async () => {
    onSample([running("r1", "architect", 3), running("r2", "tech_lead", 2)]);
    expect(await verify()).toEqual([4.5, NODE, null]);
  });

  it("asks as before on a cell whose pool can add a node, or that keeps no reserve", async () => {
    onSample([running("r1", "architect", 1.5)], { grows: true });
    expect((await verify())[0]).toBe(4.5);
    onSample([running("r1", "architect", 1.5)], { reserveGiB: 0 });
    expect((await verify())[0]).toBe(4.5);
  });

  // Staging's cell sizes no pool on two system nodes: the roles on one leave the other room for the Verify whole.
  it("asks its whole size on a cell of more than one node with no pool, whose roles may sit on another node", async () => {
    onSample([running("r1", "architect", 1.5), running("r2", "tech_lead", 1.5)], { nodes: 2 });
    expect(await verify()).toEqual([4.5, NODE, null]);
  });

  it("leaves a Do's size to the reserve alone", async () => {
    onSample([running("r1", "architect", 1.5)]);
    const p = await placementOf("d2");
    expect(p.size.memoryBytes).toBe(GiB);
    expect(SESSION_SIZES.do.memoryBytes).toBe(4.5 * GiB);
  });
});
