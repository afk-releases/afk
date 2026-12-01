import { afterEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckContext } from "./shared";

/**
 * A landing's check its cell refuses for room (AFK-4041, rule 2.29): the
 * client's checks namespace is held to a quota, and Kubernetes refuses a pod
 * past it at once. The check waits, saying so on its row, and runs once
 * there is room, its clock started again at the ask its cell admitted; past
 * its bound it ends `room` in the cell's words, and any other refusal still
 * ends at once. The cell and the store are stubbed.
 */

// The rejection's shape as the hub met it on 31 Oct: the agent's create (`ok`), then Kubernetes' words.
const REFUSAL =
  'POST /api/v1/namespaces/acme-checks/pods: 403 pods "afk-check-abcdef12" is forbidden: exceeded quota: afk-cell, requested: requests.memory=4160Mi, used: requests.memory=7600Mi, limited: requests.memory=10Gi';
const cell = vi.hoisted(() => ({ refusals: 0, refusal: "", asks: 0, output: "1240 passed", code: 0, waits: [] as number[] }));
const rows = vi.hoisted(() => ({ progress: [] as string[], finished: [] as { state: string; output: string }[], clock: [] as string[], room: [] as string[], roomIds: [] as string[], order: [] as string[] }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => ({ id: "ABCDEF1234567890" }),
  checkRunOutput: async (_id: string, output: string) => {
    rows.progress.push(output);
    // What a new Do in the cell waits behind while its row says it waits (AFK-4037).
    if (output.includes("waits for room")) cell.waits.push((await import("../cells/sessions")).waitsForRoomIn("cell-1"));
  },
  restartCheckRunClock: async (_id: string, at: string) => {
    rows.clock.push(at);
    rows.order.push("admitted");
  },
  waitCheckRunForRoom: async (id: string, since: string) => {
    rows.room.push(since);
    rows.roomIds.push(id);
    rows.order.push("room");
  },
  finishCheckRun: async (_id: string, state: string, output: string) => void rows.finished.push({ state, output }),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  // The agent's create throws Kubernetes' words, and the hub's mailbox rejects with them.
  checkInCell: async () => {
    cell.asks++;
    // What a new Do in the cell waits behind as each ask is made (AFK-4037).
    cell.waits.push(-(await import("../cells/sessions")).waitsForRoomIn("cell-1"));
    if (cell.refusals-- > 0) throw new Error(cell.refusal);
    return { setup: null, check: { code: cell.code, reason: "Completed", output: cell.output }, error: null };
  },
  askCell: async () => ({ removed: true }),
}));
vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "20");
vi.stubEnv("AFK_CHECK_RACE_PAUSE_MS", "5");
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");

const { cellPlace, withRoom, NoCellRoom, onCellPodEnd, WebhookUnanswered } = await import("./cell");

// The race as AFK-1991's landing met it on 3 Nov: two creates wrote the namespace's quota at once (AFK-4978).
const RACE =
  'POST /api/v1/namespaces/acme-checks/pods: 409 Operation cannot be fulfilled on resourcequotas "afk-cell": the object has been modified; please apply your changes to the latest version and try again';
const EXISTS = 'POST /api/v1/namespaces/acme-checks/pods: 409 pods "afk-check-abcdef12" already exists';

const file = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
`);

const ctx = {
  product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
  repo: { name: "trip" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "a".repeat(40),
  mainSha: "b".repeat(40),
  landingId: "land-1",
  sessionId: null,
  trigger: "land",
  shell: {},
} as unknown as CheckContext;

function reset(refusals: number, refusal = REFUSAL) {
  Object.assign(cell, { refusals, refusal, asks: 0, output: "1240 passed", code: 0, waits: [] });
  rows.progress.length = 0;
  rows.finished.length = 0;
  rows.clock.length = 0;
  rows.room.length = 0;
  rows.roomIds.length = 0;
  rows.order.length = 0;
}

const refused = async () => {
  cell.asks++;
  throw new Error(REFUSAL);
};

describe("a landing's check its cell refuses for room (AFK-4041)", () => {
  it("writes a recorded read run's wait for room, its pod's words and the ask its cell admitted to the run's row, as a landing's check does (AFK-10365)", async () => {
    reset(2);
    const said: string[] = [];
    const admitted: string[] = [];
    const reading = { ...file.checks[0], name: "code-health", report: "code-health.csv" };
    const r = await cellPlace.readReport(ctx, file, reading, { row: { id: "READING-ROW", progress: (o) => void said.push(o), admitted: async (at) => void admitted.push(at) } });
    expect(r.state).toBe("passed");
    expect(rows.roomIds).toEqual(["READING-ROW"]);
    expect(said.some((p) => p.includes("waits for room in its cell's checks namespace"))).toBe(true);
    expect(admitted).toHaveLength(1);
    // Without a row, a read run writes nothing of its wait.
    reset(1);
    await cellPlace.readReport(ctx, file, reading, {});
    expect(rows.roomIds).toEqual([]);
  });

  it("waits, saying so on its row, then runs and passes once its cell has room, its clock started at that ask", async () => {
    reset(3);
    const before = new Date().toISOString();
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed" });
    expect(outcome.room).toBeUndefined();
    expect(cell.asks).toBe(4);
    // While it waited its row said so, in the cell's own words.
    expect(rows.progress.some((p) => p.includes("waits for room in its cell's checks namespace") && p.includes(REFUSAL))).toBe(true);
    // Its output keeps how long it waited, before what the check printed.
    expect(outcome.output).toMatch(/\[afk\] waited \d+s for room in its cell's checks namespace\n1240 passed/);
    // One line for the wait, however many asks it took (AFK-4978).
    expect(outcome.output.match(/waited \d+s for room/g)).toHaveLength(1);
    // The run's clock starts again at the fourth ask, the one its cell admitted, so its time is the run alone.
    expect(rows.clock).toHaveLength(1);
    expect(rows.clock[0] > before).toBe(true);
    expect(rows.finished).toEqual([{ state: "passed", output: outcome.output }]);
    // Its row recorded the wait for room once, from the cell's first refusal, as the hub knows it; the admission came after and is the run's start (AFK-4951).
    expect(rows.room).toHaveLength(1);
    expect(rows.room[0] >= before && rows.room[0] < rows.clock[0]).toBe(true);
    expect(rows.order).toEqual(["room", "admitted"]);
  });

  it("holds its cell's new Dos back while the quota refuses it, and lets them go once it is admitted and as it ends (AFK-4037)", async () => {
    const { reportSessions, waitsForRoomIn } = await import("../cells/sessions");
    reportSessions("cell-1", { budget: { memoryBytes: 0, reserveBytes: 0 }, server: "", sandboxes: [] });
    reset(2);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("passed");
    // Nothing as each ask is made (negated), and held while its row says it waits for room.
    expect(cell.waits.filter((n) => n <= 0).every((n) => n === 0)).toBe(true);
    expect(cell.waits.filter((n) => n > 0).length).toBeGreaterThan(0);
    expect(waitsForRoomIn("cell-1")).toBe(0);
  });

  it("leaves the clock alone where its cell had room at once", async () => {
    reset(0);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("passed");
    expect(rows.clock).toEqual([]);
    expect(rows.room).toEqual([]);
    expect(outcome.output).not.toContain("waited");
  });

  it("ends error at once on any other refusal, as before", async () => {
    reset(1, 'POST /api/v1/namespaces/acme-checks/pods: 400 admission webhook "validate.policy" denied the request: image not allowed');
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.room).toBeUndefined();
    expect(outcome.output).toContain("image not allowed");
    expect(cell.asks).toBe(1);
    expect(rows.progress.some((p) => p.includes("waits for room"))).toBe(false);
  });

  it("judges a check that only prints the words on its exit", async () => {
    reset(0);
    cell.output = "a fixture says: exceeded quota";
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("passed");
    expect(cell.asks).toBe(1);
  });

  it("ends room past its bound, quoting the refusal, so the lander tells the Do to land again", async () => {
    const notes: string[] = [];
    let asks = 0;
    const err = await withRoom(async () => (asks++, refused()), { bound: 100, waiting: (n) => notes.push(n) }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(NoCellRoom);
    expect((err as Error).message).toContain("had no room for its pod");
    expect((err as Error).message).toContain(REFUSAL);
    expect(asks).toBeGreaterThan(1);
    expect(notes.length).toBe(asks - 1);
  });

  it("stops waiting at once when the landing stops it", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort("another check failed"), 30);
    const started = Date.now();
    const err = await withRoom(refused, { bound: 60_000, signal: stop.signal, waiting: () => {} }).catch((e: Error) => e);
    expect(err).not.toBeInstanceOf(NoCellRoom);
    expect((err as Error).message).toBe(REFUSAL);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("a check pod the cell's own webhook leaves unanswered (AFK-8597)", () => {
  // Back to their defaults, which an empty value reads as.
  afterEach(() => {
    vi.stubEnv("AFK_CHECK_UNANSWERED_GAP_MS", "");
    vi.stubEnv("AFK_CHECK_UNANSWERED_MS", "");
  });

  const UNANSWERED = 'POST /api/v1/namespaces/acme-checks/pods: 500 Internal error occurred: failed calling webhook "place.acme.cells.afk.dev-squad.com": failed to call webhook: Post "https://afk-cell-agent.afk-cell-acme.svc:8443/place?timeout=10s": EOF';

  it("waits for the webhook, never for room, and hears how long it waited at the ask admitted", async () => {
    vi.stubEnv("AFK_CHECK_UNANSWERED_GAP_MS", "5");
    const room: string[] = [];
    const words: string[] = [];
    const asked: number[] = [];
    let asks = 0;
    const got = await withRoom(
      async () => {
        if (++asks < 4) throw new Error(UNANSWERED);
        return "admitted";
      },
      { bound: 60_000, waiting: (n) => room.push(n), unanswered: (n) => words.push(n), asking: (_at, _waited, unanswered) => asked.push(unanswered) },
    );
    expect(got).toBe("admitted");
    expect(room).toEqual([]);
    expect(words).toHaveLength(3);
    expect(words[0]).toContain("[afk] the cell's own webhook didn't answer its pod's admission, so it asks again in 0s");
    expect(words[0]).toContain(UNANSWERED);
    // 5, 10 and 20 ms apart: each gap doubles, held to four times the first.
    expect(asked[0]).toBe(0);
    expect(asked[3]).toBeGreaterThanOrEqual(35);
  });

  it("throws past its bound, apart from the bound for room, naming the webhook", async () => {
    vi.stubEnv("AFK_CHECK_UNANSWERED_GAP_MS", "5");
    vi.stubEnv("AFK_CHECK_UNANSWERED_MS", "60");
    const err = await withRoom(async () => Promise.reject(new Error(UNANSWERED)), { bound: 1, waiting: () => {} }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(WebhookUnanswered);
    expect((err as Error).message).toMatch(/^the cell's own webhook didn't answer its pod's admission for 0s, over \d+ asks, so it isn't run again: POST/);
  });
});

describe("a check pod whose create lost the race for its namespace's quota (AFK-4978)", () => {
  it("asks again after a short pause, and the check runs and passes, its output naming the race", async () => {
    reset(1, RACE);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed" });
    expect(outcome.room).toBeUndefined();
    expect(cell.asks).toBe(2);
    expect(outcome.output).toMatch(/lost the write of its cell's checks namespace's quota to another create once \("Operation cannot be fulfilled on resourcequotas"\), and asked again after [\d.]+s in all\n1240 passed/);
    // It waited for no room: its row never says so, and its clock is its first ask's.
    expect(rows.room).toEqual([]);
    expect(rows.clock).toEqual([]);
    expect(rows.progress.some((p) => p.includes("waits for room"))).toBe(false);
    expect(outcome.output).not.toContain("for room");
  });

  it("keeps one line for its races, however many", async () => {
    reset(3, RACE);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("passed");
    expect(cell.asks).toBe(4);
    expect(outcome.output.match(/lost the write/g)).toHaveLength(1);
    expect(outcome.output).toContain("another create 3 times");
  });

  it("wakes no check waiting for room: a lost race freed none", async () => {
    reset(1, RACE);
    // A waiter for room that waits again each time it is woken, counting the pods that ended.
    let woken = 0;
    let stop = () => {};
    const wait = () => (stop = onCellPodEnd("cell-1", () => 0, () => (woken++, wait())));
    wait();
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    stop();
    expect(outcome.state).toBe("passed");
    // Only the admitted pod's end woke it.
    expect(woken).toBe(1);
  });

  it("still ends at once on a 409 that names anything else, such as a pod that already exists", async () => {
    reset(1, EXISTS);
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.room).toBeUndefined();
    expect(outcome.output).toContain("already exists");
    expect(cell.asks).toBe(1);
  });

  it("doubles its pause with each race in a row, capped at the room's poll", async () => {
    const paused: number[] = [];
    let asks = 0;
    await withRoom(async () => {
      if (asks++ < 4) throw new Error(RACE);
      return "made";
    }, { bound: 60_000, waiting: () => {}, raced: (_n, ms) => paused.push(ms) });
    const each = paused.map((ms, i) => ms - (paused[i - 1] ?? 0));
    expect(each).toHaveLength(4);
    // 5 ms jittered to 5-15, then 10-30, then capped at 20.
    expect(each[0]).toBeGreaterThanOrEqual(5);
    expect(each[0]).toBeLessThanOrEqual(15);
    expect(each[1]).toBeGreaterThanOrEqual(10);
    expect(each[1]).toBeLessThanOrEqual(20);
    expect(each[3]).toBe(20);
  });

  it("ends room past its bound, naming the race", async () => {
    const err = await withRoom(async () => {
      throw new Error(RACE);
    }, { bound: 60, waiting: () => {} }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(NoCellRoom);
    expect((err as Error).message).toContain("kept losing the write of its quota");
    expect((err as Error).message).toContain(RACE);
  });

  it("stops its pause at once when the landing stops it", async () => {
    vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "60000");
    vi.stubEnv("AFK_CHECK_RACE_PAUSE_MS", "30000");
    try {
      const stop = new AbortController();
      setTimeout(() => stop.abort("another check failed"), 30);
      const started = Date.now();
      const err = await withRoom(async () => {
        throw new Error(RACE);
      }, { bound: 600_000, signal: stop.signal, waiting: () => {} }).catch((e: Error) => e);
      expect(err).not.toBeInstanceOf(NoCellRoom);
      expect((err as Error).message).toBe(RACE);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "20");
      vi.stubEnv("AFK_CHECK_RACE_PAUSE_MS", "5");
    }
  });
});

describe("a record run's hand-over (AFK-8989)", () => {
  const product = { id: "p", clientId: "acme" } as never;

  it("is to the client's cell while nothing waits for room there, and nowhere while a landing's check or another record run waits", async () => {
    const { checkWaitsForRoom } = await import("../cells/sessions");
    const { recordWaitsForRoom } = await import("./cell");
    expect(await cellPlace.recordRoom!(product)).toBe("cell-1");
    checkWaitsForRoom("cell-1", "run:e2e", true, "landing-1");
    expect(await cellPlace.recordRoom!(product)).toBeNull();
    checkWaitsForRoom("cell-1", "run:e2e", false);
    recordWaitsForRoom("cell-1", "rec:e2e", true);
    expect(await cellPlace.recordRoom!(product)).toBeNull();
    // One waiting in another cell holds nothing here.
    recordWaitsForRoom("cell-1", "rec:e2e", false);
    recordWaitsForRoom("cell-2", "rec:e2e", true);
    expect(await cellPlace.recordRoom!(product)).toBe("cell-1");
    recordWaitsForRoom("cell-2", "rec:e2e", false);
  });
});
