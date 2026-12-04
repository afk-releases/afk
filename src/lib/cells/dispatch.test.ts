import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A session's start in its cell (AFK-4498), off-cluster: its pod is asked for
 * at admission, beside the wait for its gateway to carry its route, and its
 * runner's boot is held until that wait ends. The cell, the runner and the
 * gateway's wait are stood in for; the ticket and its trade are real.
 */

const order: string[] = [];
let routeOpen: (ms: number) => void = () => undefined;
let routeWaits = 0;

vi.mock("./ask", () => ({
  GATEWAY_WAIT_MS: 5 * 60_000,
  askCell: vi.fn(async (_cell: string, task: { action: string; args: { ticket: string } }) => {
    order.push(`ask ${task.action}`);
    asked.push(task.args.ticket);
    askedArgs.push(task.args as Record<string, unknown>);
    return { applied: "applied" };
  }),
  awaitGatewayRoute: vi.fn(() => {
    routeWaits++;
    order.push("route wait");
    return new Promise<number>((r) => (routeOpen = r));
  }),
}));
const asked: string[] = [];
const askedArgs: Record<string, unknown>[] = [];

vi.mock("../store/bound/cells", async (orig) => ({
  ...(await orig<typeof import("../store/bound/cells")>()),
  getCell: vi.fn(async () => ({ id: "gw1", name: "Dev Squad's cell" })),
  clientsOfCell: vi.fn(async () => [{ id: "client", slug: "devsquad" }]),
}));
vi.mock("../store/bound/clients", async (orig) => ({
  ...(await orig<typeof import("../store/bound/clients")>()),
  getClient: vi.fn(async () => ({ id: "client", name: "Dev Squad", cellId: "gw1" })),
}));
vi.mock("../store/bound/products", async (orig) => ({
  ...(await orig<typeof import("../store/bound/products")>()),
  listProducts: vi.fn(async () => []),
  // A Do's todo, for a Do back for its verdict (AFK-6072).
  getTodo: vi.fn(async (id: string) => (id === "t1" ? { id, productId: "p1", incidentAt: null, startFailures: 0 } : null)),
  getProduct: vi.fn(async (id: string) => (id === "p1" ? { id, clientId: "client", slug: null, repos: [] } : null)),
  // What a poll's verdicts read (AFK-7395): the Do's todo open, on the client its cell serves.
  todosByIds: vi.fn(async (ids: string[]) => new Map(ids.filter((id) => id === "t1").map((id) => [id, { id, state: "open", productId: "p1" }]))),
  productsByIds: vi.fn(async (ids: string[]) => new Map(ids.filter((id) => id === "p1").map((id) => [id, { id, clientId: "client" }]))),
}));
vi.mock("../store/bound/kill-switch", () => ({ latestKillSwitchAct: async () => null }));
vi.mock("../gateway/revocations", () => ({ revokeGatewayTokens: async () => undefined, evalEndsWithSession: async () => undefined }));
vi.mock("../store/bound/sessions", async (orig) => ({
  ...(await orig<typeof import("../store/bound/sessions")>()),
  getSession: vi.fn(async (id: string) =>
    id.startsWith("do-")
      ? { id, job: "do", altitude: "todo", attachId: "t1", cliSessionId: "cli" }
      : id.startsWith("drv-")
        ? { id, job: "click_op", altitude: "product", attachId: "p1" }
        : { id, job: "explore", altitude: "client", attachId: "client" },
  ),
  sessionMovedBytes: vi.fn(async () => null),
  // How often a Do's session was preempted (AFK-7449): do-p2 twice, every other none.
  sessionPreemptions: vi.fn(async (id: string) => (id === "do-p2" ? 2 : 0)),
  sessionsByIds: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, { id, job: "do", altitude: "todo", attachId: "t1", cliSessionId: "cli", createdAt: new Date().toISOString() }]))),
}));
vi.mock("./joining", () => ({ cellInPool: async (token: string) => (token === "afkcell.gw1" ? "gw1" : token === "afkcell.plain" ? "plain" : null) }));
vi.mock("../gateway/launch", () => ({ gatewayLaunch: () => ({ env: {}, settings: {} }) }));
vi.mock("../gateway/orders", () => ({
  gatewayProductOf: vi.fn(() => null),
  writeGatewayCredentials: vi.fn(async () => {
    order.push("credentials");
    return { route: null, placeholders: new Map(), byAccount: false, skipped: [] };
  }),
}));
// Its account's launch, which reads its secret: stood in for, so the ticket is the real one.
vi.mock("./pod-boot", async (orig) => ({ ...(await orig<typeof import("./pod-boot")>()), podLaunch: () => ({ env: {}, settings: {} }) }));
vi.mock("../gateway/token", () => ({ mintGatewayToken: () => "afkgw.token", SESSION_PLAN: "@" }));
vi.mock("../commit-identity", () => ({ sessionGitEnv: async () => ({}) }));

let hello: () => void = () => undefined;
let turn: (at: number) => void = () => undefined;
vi.mock("../runner-link", async (orig) => ({
  ...(await orig<typeof import("../runner-link")>()),
  prepareRunner: vi.fn(async () => {
    const helloed = new Promise<void>((r) => (hello = r));
    const firstTurn = new Promise<number>((r) => (turn = r));
    const link = { helloed, firstTurn, forward: vi.fn(async () => order.push("prompt")), retire: vi.fn(async () => undefined) };
    return { link, boot: { protocol: 1, sessionId: "s", token: "t", server: "", env: {}, options: {}, hooks: [], mcp: [], canUseTool: false } };
  }),
}));
const infos: string[] = [];
vi.mock("../log", () => ({
  log: { info: (_s: string, line: string) => infos.push(line), warn: () => undefined, error: () => undefined, debug: () => undefined },
}));

vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "zot/afk/runner:1");
vi.stubEnv("AFK_CELL_TOOLCHAIN", JSON.stringify({ image: "zot/afk/toolchain:1", uid: 1000, gid: 1000, path: "/usr/bin" }));
const { dispatchToCell, promiseDoRoom, released, reportSessions, sandboxVerdicts, StartEnded } = await import("./sessions");
const { tradeBootTicket } = await import("./pod-boot");
// The platform's store opens here, not at the first statement inside a test that fakes setTimeout, where the
// migrations it loads at its first open (AFK-12241) never finish loading.
await (await import("../store/bound/connection")).connection.db.ready;

const GiB = 1024 ** 3;
const budget = { memoryBytes: 64 * GiB, reserveBytes: 1.5 * GiB };
const dispatch = (sessionId: string, more: { person?: boolean; ended?: AbortSignal; note?: (line: string) => void; sized?: (asked: unknown) => void } = {}) =>
  dispatchToCell({
    sessionId,
    ...more,
    prompt: "hello",
    options: {},
    account: { id: "acct", provider: "anthropic" },
    credentials: {},
    cwd: "/w",
    memoryDir: null,
    plugin: "/p",
    repoRoot: "/r",
  } as never);
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
// Until the start has asked its cell for its nth pod, where a fixed tick raced the start's awaits on a loaded runner (AFK-13047).
const podAsked = (n = 1) => vi.waitFor(() => expect(askedArgs.length).toBeGreaterThanOrEqual(n), { interval: 50, timeout: 10_000 });

beforeEach(() => {
  order.length = 0;
  asked.length = 0;
  askedArgs.length = 0;
  infos.length = 0;
  routeWaits = 0;
});
afterEach(() => vi.clearAllMocks());

describe("a session's start in a cell whose gateway reports what it serves (AFK-4498)", () => {
  beforeEach(() => reportSessions("gw1", { budget, server: "", sandboxes: [], gateway: { host: "gateway.cell" } } as never));

  it("asks the cell for its pod at admission, without waiting for its route", async () => {
    const started = dispatch("s1");
    await podAsked();
    expect(order).toEqual(["credentials", "route wait", "ask session"]);
    routeOpen(40_000);
    hello();
    await started;
  });

  it("holds its runner's boot, and so its hello and its prompt, until its route is carried", async () => {
    const started = dispatch("s2");
    await podAsked();
    expect(await tradeBootTicket(asked[0]!, "afkcell.gw1", 20)).toMatchObject({ held: expect.any(String) });
    expect(order).not.toContain("prompt");
    const traded = tradeBootTicket(asked[0]!, "afkcell.gw1", 5_000);
    routeOpen(40_000);
    expect(await traded).toHaveProperty("boot");
    hello();
    await started;
    expect(order.at(-1)).toBe("prompt");
  });

  it("starts as today once the wait gives up at its cap", async () => {
    const started = dispatch("s3");
    await podAsked();
    // The wait at its cap ends, saying so on the session, as AFK-2972's did.
    routeOpen(5 * 60_000);
    expect(await tradeBootTicket(asked[0]!, "afkcell.gw1", 5_000)).toHaveProperty("boot");
    hello();
    await started;
  });

  it("reports admission, route, runner and the runner's hello after admission on its start line", async () => {
    const now = vi.spyOn(Date, "now");
    let t = 1_000_000;
    now.mockImplementation(() => t);
    try {
      const started = dispatch("s4");
      await podAsked();
      t += 30_000;
      void tradeBootTicket(asked[0]!, "afkcell.gw1", 60_000);
      await tick();
      t += 10_000;
      routeOpen(40_000);
      await tick();
      hello();
      await started;
      turn(t + 5_000);
      await tick();
    } finally {
      now.mockRestore();
    }
    expect(infos.at(-1)).toMatch(/its gateway's route in 40\.0 s, runner up in 30\.0 s, its runner's hello 40\.0 s after admission, first turn 45\.0 s after start$/);
  });
});

describe("a click op driver's start, on its own variant's route (AFK-12604)", () => {
  beforeEach(() => reportSessions("gw1", { budget, server: "", sandboxes: [], gateway: { host: "gateway.cell" } } as never));
  afterEach(async () => {
    vi.useRealTimers();
    (await import("./gateway-applied")).forgetGatewayApplied();
  });

  it("holds its runner's boot while the gateway is still being given its stand-in host's certificate", async () => {
    // The wait's 500 ms polls and the ticket's hold run on fake time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // The real wait, on the record the cell's polls write, in place of the stand-in the rest of this file uses.
    const real = await vi.importActual<typeof import("./ask")>("./ask");
    vi.mocked((await import("./ask")).awaitGatewayRoute).mockImplementationOnce(real.awaitGatewayRoute);
    vi.mocked((await import("../gateway/orders")).gatewayProductOf).mockReturnValueOnce("p1");
    const { ordersReported, ordersSent, ordersDigest } = await import("./gateway-applied");
    // Its own variant, closed, as clickOpVariantsOf writes it for the driver's session.
    const orders = { publicKey: "k", clients: [{ id: "client", products: [{ id: "p1", open: false, entries: [] }, { id: "p1", session: "drv-1", open: false, closed: true, entries: [] }] }] } as never;
    const serve = (pending: object[]) => ordersReported("gw1", { applied: ordersDigest(orders), served: { digest: ordersDigest(orders), pending } as never });
    // The cell already says what its replicas serve, from orders before the driver's.
    const before = { publicKey: "k", clients: [] } as never;
    ordersSent("gw1", before, Date.now() - 1_000);
    ordersReported("gw1", { applied: ordersDigest(before), served: { digest: ordersDigest(before), pending: [] } as never });
    const started = dispatch("drv-1");
    // On fake time, each of its checks moves the clock on by its 50 ms interval.
    await podAsked();
    ordersSent("gw1", orders);
    // The cell agent reports the stand-in's host pending on the session's own variant, as gateway.mts keys it.
    serve([{ host: "afk.localhost", product: "p1", job: "@drv-1" }]);
    const held = tradeBootTicket(asked[0]!, "afkcell.gw1", 1_200);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(await held).toMatchObject({ held: expect.any(String) });
    const traded = tradeBootTicket(asked[0]!, "afkcell.gw1", 5_000);
    serve([]);
    await vi.advanceTimersByTimeAsync(600);
    expect(await traded).toHaveProperty("boot");
    hello();
    await started;
  });
});

describe("a session's start in a cell whose agent doesn't say what its gateway serves", () => {
  it("isn't held: its boot goes out at once", async () => {
    vi.mocked((await import("../store/bound/clients")).getClient).mockResolvedValue({ id: "client", name: "Dev Squad", cellId: "plain" } as never);
    reportSessions("plain", { budget, server: "", sandboxes: [] } as never);
    const started = dispatch("s5");
    await podAsked();
    expect(routeWaits).toBe(0);
    const at = Date.now();
    expect(await tradeBootTicket(asked[0]!, "afkcell.plain", 5_000)).toHaveProperty("boot");
    expect(Date.now() - at).toBeLessThan(1_000);
    hello();
    await started;
  });
});

describe("whether a person waits on a start, as its cell is told (AFK-4497)", () => {
  // The cell names the person class from this alone, never from the job's label.
  beforeEach(async () => {
    vi.mocked((await import("../store/bound/clients")).getClient).mockResolvedValue({ id: "client", name: "Dev Squad", cellId: "plain" } as never);
    reportSessions("plain", { budget, server: "", sandboxes: [] } as never);
  });

  it("says so where the hub's start says a person waits", async () => {
    const started = dispatch("s6", { person: true });
    await podAsked();
    expect(askedArgs[0]).toMatchObject({ job: "explore", person: true });
    hello();
    await started;
  });

  it("says nothing where none does, as a hub before it", async () => {
    for (const [id, more] of [["s7", {}], ["s8", { person: false }]] as const) {
      askedArgs.length = 0;
      const started = dispatch(id, more);
      await podAsked();
      expect(askedArgs[0]).toMatchObject({ job: "explore" });
      expect(askedArgs[0]).not.toHaveProperty("person");
      hello();
      await started;
    }
  });
});

describe("a Do back for its change Verify's verdict, as its cell is told (AFK-6072)", () => {
  // Its cell names the verdict class from this alone; a full queue holds it back nowhere.
  const kubeCell = (cellId: string) => {
    vi.mocked((clients)!.getClient).mockResolvedValue({ id: "client", name: "Dev Squad", cellId } as never);
    const waiting = (session: string) => ({ session, job: "do", mode: "Running" as const, memoryBytes: 4 * GiB, node: null, waiting: "room" as const });
    reportSessions(cellId, { budget, server: "", queueDepth: 2, sandboxes: [waiting("w1"), waiting("w2")] } as never);
  };
  let clients: typeof import("../store/bound/clients") | null = null;
  beforeEach(async () => {
    clients = await import("../store/bound/clients");
  });

  it("says so where its promise of room was its verdict's", async () => {
    kubeCell("kube");
    await promiseDoRoom("p1", "t1", "verdict");
    const started = dispatch("do-1");
    await podAsked();
    expect(askedArgs[0]).toMatchObject({ job: "do", verdict: true });
    hello();
    await started;
    released("do-1");
  });

  it("says so for an incident's Do, new or coming back, past the full queue (AFK-7391), and that it is an incident's (AFK-3999)", async () => {
    kubeCell("kube3");
    const products = await import("../store/bound/products");
    const todo = vi.mocked(products.getTodo).getMockImplementation()!;
    vi.mocked(products.getTodo).mockImplementation(async (id: string) => (id === "t1" ? ({ id, productId: "p1", incidentAt: "2026-11-15T23:01:00.000Z", startFailures: 0 } as never) : null));
    try {
      const started = dispatch("do-4");
      await podAsked();
      // The incident class where its cell's agent reads it, the verdict class from an agent before it.
      expect(askedArgs[0]).toMatchObject({ job: "do", verdict: true, incident: true });
      hello();
      await started;
    } finally {
      vi.mocked(products.getTodo).mockImplementation(todo);
      released("do-4");
    }
  });

  it("says nothing for a Do back for anything else", async () => {
    kubeCell("kube2");
    await promiseDoRoom("p1", "t1");
    reportSessions("kube2", { budget, server: "", queueDepth: 2, sandboxes: [] } as never);
    const started = dispatch("do-2");
    await podAsked();
    expect(askedArgs[0]).toMatchObject({ job: "do" });
    expect(askedArgs[0]).not.toHaveProperty("verdict");
    hello();
    await started;
    released("do-2");
  });
});

describe("a Do preempted before, as its cell is told (AFK-7449)", () => {
  let clients: typeof import("../store/bound/clients") | null = null;
  beforeEach(async () => {
    clients = await import("../store/bound/clients");
    askedArgs.length = 0;
  });

  it("says how often it was, and nothing for a Do never preempted", async () => {
    vi.mocked(clients!.getClient).mockResolvedValue({ id: "client", name: "Dev Squad", cellId: "kube-p" } as never);
    reportSessions("kube-p", { budget, server: "", queueDepth: 2, sandboxes: [] } as never);
    const back = dispatch("do-p2");
    await podAsked();
    expect(askedArgs[0]).toMatchObject({ job: "do", preempted: 2 });
    hello();
    await back;
    released("do-p2");

    askedArgs.length = 0;
    const fresh = dispatch("do-p0");
    await podAsked();
    expect(askedArgs[0]).toMatchObject({ job: "do" });
    expect(askedArgs[0]).not.toHaveProperty("preempted");
    hello();
    await fresh;
    released("do-p0");
  });
});

describe("a start whose pod is preempted before its runner says hello (AFK-9367)", () => {
  it("asks its cell again at once with a fresh ticket, its do-back tier read again", async () => {
    const clients = await import("../store/bound/clients");
    const store = await import("../store/bound/sessions");
    const { onPodEnd, recordPodEnds } = await import("./sessions");
    onPodEnd(async () => undefined);
    vi.mocked(clients.getClient).mockResolvedValue({ id: "client", name: "Dev Squad", cellId: "kube-pb" } as never);
    reportSessions("kube-pb", { budget, server: "", queueDepth: 2, sandboxes: [] } as never);
    // Never preempted as it starts; once, as the start reads it again.
    vi.mocked(store.sessionPreemptions).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    const lines: string[] = [];
    const started = dispatch("do-pb", { note: (line) => void lines.push(line) });
    await podAsked();
    expect(askedArgs).toHaveLength(1);
    expect(askedArgs[0]).not.toHaveProperty("preempted");
    await recordPodEnds("kube-pb", [{ key: `pod-${Math.random()}/preempted`, session: "do-pb", reason: "preempted", at: new Date(Date.now() + 1_000).toISOString(), limitBytes: null, message: null }]);
    await podAsked(2);
    expect(askedArgs).toHaveLength(2);
    expect(askedArgs[1]).toMatchObject({ job: "do", preempted: 1 });
    expect(asked[1]).not.toBe(asked[0]);
    expect(lines).toContain("its pod in Dev Squad's cell went before its runner said hello, preempted for higher-priority work, so the cell is asked for it again");
    hello();
    await started;
    released("do-pb");
  });
});

describe("a start whose session ends while it waits in its cell (AFK-7395)", () => {
  const kube = (cellId: string, sandboxes: unknown[]) => reportSessions(cellId, { budget, server: "", queueDepth: 1, sandboxes } as never);
  const waiting = (session: string) => ({ session, job: "do", mode: "Running" as const, memoryBytes: 4 * GiB, node: null, waiting: "room" as const });
  // Past the grace a freshly started hub gives the runners it adopts.
  const later = () => Date.now() + 3 * 60_000;
  const research = () => null;
  beforeEach(async () => {
    vi.mocked((await import("../store/bound/clients")).getClient).mockResolvedValue({ id: "client", name: "Dev Squad", cellId: "kube-end" } as never);
  });

  it("ends its pod's wait for room, so the next poll suspends a Do's Sandbox on its open todo", async () => {
    kube("kube-end", []);
    const end = new AbortController();
    const started = dispatch("do-end", { ended: end.signal });
    await podAsked();
    expect(askedArgs[0]).toMatchObject({ job: "do" });
    // Its pod Pending for room: each report renews its boot, so the poll keeps it running.
    kube("kube-end", [waiting("do-end")]);
    expect(await sandboxVerdicts("kube-end", { budget, sandboxes: [waiting("do-end")] } as never, research, later())).toEqual([{ session: "do-end", mode: "Running" }]);
    end.abort();
    await expect(started).rejects.toBeInstanceOf(StartEnded);
    kube("kube-end", [waiting("do-end")]);
    expect(await sandboxVerdicts("kube-end", { budget, sandboxes: [waiting("do-end")] } as never, research, later())).toEqual([{ session: "do-end", mode: "Suspended" }]);
  });

  it("takes a Do waiting in afk's queue out of it, asking its cell for nothing", async () => {
    // The cell's one place for a Do waiting for a node is taken, so this one waits in afk.
    kube("kube-end", [waiting("do-ahead")]);
    const end = new AbortController();
    const started = dispatch("do-queued", { ended: end.signal });
    await tick();
    const queued = (globalThis as unknown as { __afkCellSessions: { queued: Map<string, unknown> } }).__afkCellSessions.queued;
    expect(queued.has("do-queued")).toBe(true);
    end.abort();
    await expect(started).rejects.toBeInstanceOf(StartEnded);
    expect(queued.has("do-queued")).toBe(false);
    expect(askedArgs).toEqual([]);
  });
});

describe("a start dispatched before its cell first reports to this process (AFK-9050)", () => {
  const MiB = 1024 ** 2;
  let clients: typeof import("../store/bound/clients") | null = null;
  beforeEach(async () => {
    clients = await import("../store/bound/clients");
    askedArgs.length = 0;
  });
  afterEach(() => vi.useRealTimers());
  const late = (cellId: string) => vi.mocked(clients!.getClient).mockResolvedValue({ id: "client", name: "Dev Squad", cellId } as never);

  it("asks nothing of its cell until the report, saying so once, then asks the report's size and records it", async () => {
    late("late1");
    const lines: string[] = [];
    const sizes: unknown[] = [];
    const started = dispatch("do-late1", { note: (l) => void lines.push(l), sized: (s) => void sizes.push(s) });
    await tick();
    // Another cell's report wakes the wait, which says nothing again.
    reportSessions("elsewhere", { budget, server: "", sandboxes: [] } as never);
    await tick();
    expect(askedArgs).toEqual([]);
    reportSessions("late1", { budget, server: "", queueDepth: 1, sandboxes: [] } as never);
    await podAsked();
    // Its limit is the room its cell reported, never its job's default 4,608 MiB.
    const limit = 64 * 1024;
    expect(askedArgs[0]).toMatchObject({ job: "do", resources: { limits: { memory: `${limit}Mi` } } });
    expect(sizes).toEqual([expect.objectContaining({ memoryLimitBytes: limit * MiB, warm: false })]);
    expect(lines).toEqual(["waiting for Dev Squad's cell to report"]);
    hello();
    await started;
    released("do-late1");
  });

  it("ends with its session while it waits, asking nothing and counting no failed start", async () => {
    late("late2");
    const end = new AbortController();
    const started = dispatch("do-late2", { ended: end.signal });
    await tick();
    end.abort();
    await expect(started).rejects.toBeInstanceOf(StartEnded);
    expect(askedArgs).toEqual([]);
    const { state } = await import("./session-state");
    expect(state.queued.has("do-late2")).toBe(false);
    expect(state.starting.has("do-late2")).toBe(false);
    const { cellStartReading } = await import("./start-watch");
    expect(cellStartReading("late2").failures).toBe(0);
  });

  it("fails as admission does once the start's wait passes with no report", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    late("late3");
    const { ADMIT_WAIT_MS } = await import("./session-room");
    const started = dispatch("do-late3");
    const failed = expect(started).rejects.toThrow("Dev Squad's cell didn't report in 6 h");
    await vi.advanceTimersByTimeAsync(ADMIT_WAIT_MS + 10_000);
    await failed;
    expect(askedArgs).toEqual([]);
    const { cellStartReading } = await import("./start-watch");
    expect(cellStartReading("late3").failures).toBe(1);
  });
});
