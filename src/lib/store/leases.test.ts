import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { countStatements } from "./connection";
import { openConnection, openStore, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import { backendPid, type LockWatch, untilBlocked } from "./test-lock-wait";

/** AFK-1066: what a hub's two servers agree through the store. */
describe("a pod's presence (AFK-4064)", () => {
  it("names each pod whose server said so within its hold, whoever said so last, and never the leader's lease", async () => {
    const store = openStore(TEST_DB);
    await store.takeLease("server", "afk-hub-a/1/x", 60_000);
    await store.notePod("afk-hub-a", "afk-hub-a/1/x", 60_000);
    await store.notePod("afk-hub-b", "afk-hub-b/1/y", 60_000);
    await store.notePod("afk-hub-b", "afk-hub-b/2/z", 60_000);
    await store.notePod("afk-hub-old", "afk-hub-old/1/w", -1);
    expect(await store.livePods()).toEqual([
      { pod: "afk-hub-a", holder: "afk-hub-a/1/x" },
      { pod: "afk-hub-b", holder: "afk-hub-b/2/z" },
    ]);
    expect(await store.leaseOf("server")).toMatchObject({ holder: "afk-hub-a/1/x", live: true });
  });
});

describe("a pod's presence, quietly (AFK-4064)", () => {
  it("does not nudge the browser when it is noted or its dead are forgotten", async () => {
    let nudges = 0;
    const store = openStore(TEST_DB, { onWrite: () => nudges++ });
    nudges = 0;
    await store.notePod("afk-hub-q", "afk-hub-q/1/x", 60_000);
    await store.notePod("afk-hub-q", "afk-hub-q/1/x", 60_000);
    await store.livePods();
    expect(nudges).toBe(0);
  });
});

describe("the leader's lease", () => {
  it("is taken by one holder at a time, renewed by it, and taken over only once it runs out", async () => {
    const store = openStore(TEST_DB);
    expect(await store.leaseOf("server")).toBeNull();
    expect(await store.takeLease("server", "a", 60_000)).toBe(true);
    expect(await store.takeLease("server", "b", 60_000)).toBe(false);
    expect(await store.takeLease("server", "a", 60_000)).toBe(true);
    expect(await store.leaseOf("server")).toMatchObject({ holder: "a", live: true });

    // A hold of no length has run out by the next statement.
    expect(await store.takeLease("server", "a", -1)).toBe(true);
    expect(await store.takeLease("server", "b", 60_000)).toBe(true);
    expect(await store.leaseOf("server")).toMatchObject({ holder: "b", live: true });
    expect(await store.takeLease("server", "a", 60_000)).toBe(false);
  });

  it("is given up at once by its holder, and only by its holder", async () => {
    const store = openStore(TEST_DB);
    expect(await store.takeLease("server", "a", 60_000)).toBe(true);
    await store.releaseLease("server", "b");
    expect(await store.takeLease("server", "b", 60_000)).toBe(false);
    await store.releaseLease("server", "a");
    expect((await store.leaseOf("server"))?.live).toBe(false);
    expect(await store.takeLease("server", "b", 60_000)).toBe(true);
  });

  it("keeps when it was taken across renewals, and moves it on a takeover", async () => {
    const store = openStore(TEST_DB);
    await store.takeLease("server", "a", 60_000);
    const taken = (await store.leaseOf("server"))!.takenAt;
    await new Promise((r) => setTimeout(r, 5));
    await store.takeLease("server", "a", 60_000);
    expect((await store.leaseOf("server"))!.takenAt).toBe(taken);
    await store.releaseLease("server", "a");
    await new Promise((r) => setTimeout(r, 5));
    await store.takeLease("server", "b", 60_000);
    expect((await store.leaseOf("server"))!.takenAt).not.toBe(taken);
  });
});

describe("claimDo", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("shop");
    const todo = await store.createTodo(product.id, "Work", { creator: "human" });
    return { store, todo };
  }

  it("lets one live session hold a todo's Do, and passes it on once that one has ended", async () => {
    const { store, todo } = await board();
    const first = await store.createSession("todo", todo.id, "Do", "do");
    const second = await store.createSession("todo", todo.id, "Do", "do");
    expect(await store.claimDo(todo.id, first.id)).toBeNull();
    // Claiming again is holding it still.
    expect(await store.claimDo(todo.id, first.id)).toBeNull();
    // A new row reads `starting`, which is live.
    expect(await store.claimDo(todo.id, second.id)).toBe(first.id);
    await store.recordSessionStatus(first.id, "ended");
    expect(await store.claimDo(todo.id, second.id)).toBeNull();
    expect(await store.claimDo(todo.id, first.id)).toBe(second.id);
    await store.recordSessionStatus(second.id, "error");
    expect(await store.claimDo(todo.id, first.id)).toBeNull();
  });

  it("gives one of two claims at once the todo, whichever comes first", async () => {
    const { store, todo } = await board();
    const a = await store.createSession("todo", todo.id, "Do", "do");
    const b = await store.createSession("todo", todo.id, "Do", "do");
    const [ra, rb] = await Promise.all([store.claimDo(todo.id, a.id), store.claimDo(todo.id, b.id)]);
    expect([ra, rb].filter((r) => r === null)).toHaveLength(1);
    expect([ra, rb].filter((r) => r !== null)).toHaveLength(1);
  });

  it("claims in one statement, taking no transaction's turn (AFK-5394)", async () => {
    const { store, todo } = await board();
    const a = await store.createSession("todo", todo.id, "Do", "do");
    const b = await store.createSession("todo", todo.id, "Do", "do");
    const won = await countStatements(() => store.claimDo(todo.id, a.id));
    expect(won).toMatchObject({ value: null, count: 1 });
    // Refused, it reads who holds it.
    const lost = await countStatements(() => store.claimDo(todo.id, b.id));
    expect(lost).toMatchObject({ value: a.id, count: 2 });
    expect([...won.statements, ...lost.statements].filter((t) => /^(BEGIN|SAVEPOINT)$|pg_advisory_xact_lock/.test(t))).toEqual([]);
  });

  it("refuses a holder whose session it can't see, as it refuses a live one (AFK-5394)", async () => {
    const { store, todo } = await board();
    const b = await store.createSession("todo", todo.id, "Do", "do");
    // A claim naming a session the claim's snapshot holds no row for: one made since it began.
    expect(await store.claimDo(todo.id, "a-session-made-since")).toBeNull();
    expect(await store.claimDo(todo.id, b.id)).toBe("a-session-made-since");
  });

  it("keeps each todo's claim apart", async () => {
    const { store, todo } = await board();
    const other = await store.createTodo(todo.productId, "Other work", { creator: "human" });
    const a = await store.createSession("todo", todo.id, "Do", "do");
    const b = await store.createSession("todo", other.id, "Do", "do");
    expect(await store.claimDo(todo.id, a.id)).toBeNull();
    expect(await store.claimDo(other.id, b.id)).toBeNull();
  });
});

/**
 * The claim's race, forced on a real Postgres (Verification standard
 * 1.2.16): PGlite's one connection never lets a claim wait on a row lock.
 * A waiting claim's snapshot is taken before the winning holder's session
 * row is made, which it then reads in its guard: it must refuse, naming
 * that holder, in both orders, a holder ended whose row is held, and no
 * claim yet with the first uncommitted. The checks never run it.
 */
describe.runIf(process.env.AFK_TEST_STORE === "postgres")("claimDo against a claim made beside it, on a real Postgres (AFK-5394)", () => {
  async function world() {
    const connection = openConnection(TEST_DB);
    const store = storeOver(connection);
    const product = await store.createProduct(`race ${Math.random()}`);
    const todo = await store.createTodo(product.id, "Raced", { creator: "human" });
    const waiter = await store.createSession("todo", todo.id, "Do", "do");
    return { store, driver: await connection.db.driver, todo, waiter };
  }

  /**
   * The winning holder's session row, made on the test's own connection: a
   * fresh schema's pool is two, one the test's and one the waiting claim's.
   */
  async function holderIn(tx: { query(text: string, params?: unknown[]): Promise<unknown> }, todoId: string) {
    const id = randomUUID();
    await tx.query("INSERT INTO sessions (id, altitude, attach_id, title, status, mode) VALUES ($1, 'todo', $2, 'Do', 'starting', 'do')", [id, todoId]);
    await tx.query("UPDATE do_claims SET session_id = $1 WHERE todo_id = $2", [id, todoId]);
    return id;
  }

  /** Until the claim waits on a lock the test's transaction holds (AFK-9387). */
  async function waiting(tx: LockWatch, claimed: Promise<unknown>) {
    await untilBlocked(tx, await backendPid(tx), claimed);
  }

  it("refuses behind a takeover of an ended holder's claim, whose holder its snapshot can't see", async () => {
    const { store, driver, todo, waiter } = await world();
    const ended = await store.createSession("todo", todo.id, "Do", "do");
    expect(await store.claimDo(todo.id, ended.id)).toBeNull();
    await store.recordSessionStatus(ended.id, "ended");
    let claimed: Promise<string | null> | null = null;
    let holder = "";
    await driver.begin(async (tx) => {
      await tx.query("SELECT 1 FROM do_claims WHERE todo_id = $1 FOR UPDATE", [todo.id]);
      claimed = store.claimDo(todo.id, waiter.id);
      await waiting(tx, claimed!);
      holder = await holderIn(tx, todo.id);
    });
    expect(await claimed!).toBe(holder);
  });

  it("refuses behind a first claim not yet committed, whose holder its snapshot can't see", async () => {
    const { store, driver, todo, waiter } = await world();
    let claimed: Promise<string | null> | null = null;
    let holder = "";
    await driver.begin(async (tx) => {
      await tx.query("INSERT INTO do_claims (todo_id, session_id, claimed_at) VALUES ($1, 'not yet', statement_timestamp())", [todo.id]);
      claimed = store.claimDo(todo.id, waiter.id);
      await waiting(tx, claimed!);
      holder = await holderIn(tx, todo.id);
    });
    expect(await claimed!).toBe(holder);
  });
});

describe("takeOverLandings", () => {
  it("queues in-flight landings that kept their request to run again, oldest first, and interrupts the rest", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("shop");
    const base = { productId: product.id, repoName: "shop", sessionId: null, ref: "SHOP-1" };
    const running = await store.createLanding({ ...base, branch: "a", headSha: "1", request: { todoRef: "SHOP-1", confirm: { what: "a" } } });
    await store.updateLanding(running.id, { state: "running", step: "checking" });
    const check = await store.startCheckRun({ productId: product.id, repoName: "shop", landingId: running.id, name: "suite", trigger: "land", sha: "1" });
    const queued = await store.createLanding({ ...base, branch: "b", headSha: "2", request: { todoRef: "SHOP-1" } });
    const old = await store.createLanding({ ...base, branch: "c", headSha: "3" });
    const done = await store.createLanding({ ...base, branch: "d", headSha: "4", request: {} });
    await store.updateLanding(done.id, { state: "landed" });

    const { resumed, interrupted } = await store.takeOverLandings();
    expect(resumed.map((r) => r.landing.id)).toEqual([running.id, queued.id]);
    expect(resumed[0].request).toEqual({ todoRef: "SHOP-1", confirm: { what: "a" } });
    expect(resumed[0].landing).toMatchObject({ state: "queued", step: null });
    expect(interrupted).toBe(1);
    expect((await store.getLanding(old.id))?.state).toBe("interrupted");
    expect((await store.getLanding(done.id))?.state).toBe("landed");
    expect((await store.checkRunsOfLanding(running.id)).find((c) => c.id === check.id)?.state).toBe("interrupted");
  });

  it("puts the running back first, in the order they joined their train, whatever the queued ones' first ask (AFK-8733)", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("baker");
    const base = { productId: product.id, repoName: "baker", sessionId: null, ref: "BAK-1", request: { todoRef: "BAK-1" } };
    // Asked first, but queued at the takeover: it goes behind those on the train.
    const early = await store.createLanding({ ...base, branch: "early", headSha: "1" });
    const front = await store.createLanding({ ...base, branch: "front", headSha: "2" });
    const back = await store.createLanding({ ...base, branch: "back", headSha: "3" });
    const unstamped = await store.createLanding({ ...base, branch: "unstamped", headSha: "4" });
    // A re-ask copies its first ask's place, so it is first by ask, yet it joined the train last.
    await store.updateLanding(early.id, { state: "running", result: { train: { joined: "2026-11-19T07:20:18.000Z", carries: [] } } });
    await store.updateLanding(back.id, { state: "running", result: { train: { joined: "2026-11-19T07:15:40.000Z", carries: [] } } });
    await store.updateLanding(front.id, { state: "running", result: { train: { joined: "2026-11-19T07:15:00.000Z", carries: [] } } });
    await store.updateLanding(unstamped.id, { state: "running" });
    const queued = await store.createLanding({ ...base, branch: "queued", headSha: "5" });

    const { resumed, train } = await store.takeOverLandings();
    const mine = resumed.map((r) => r.landing.id).filter((id) => [early.id, front.id, back.id, unstamped.id, queued.id].includes(id));
    expect(mine).toEqual([front.id, back.id, early.id, unstamped.id, queued.id]);
    expect(train.filter((id) => mine.includes(id))).toEqual([front.id, back.id, early.id, unstamped.id]);
  });

  it("leaves alone the landings this server queued itself, and their checks (AFK-2013)", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("bakery");
    const base = { productId: product.id, repoName: "bakery", sessionId: null, ref: "BAKE-1", request: { todoRef: "BAKE-1" } };
    const left = await store.createLanding({ ...base, branch: "left", headSha: "1" });
    await store.updateLanding(left.id, { state: "running" });
    const mine = await store.createLanding({ ...base, branch: "mine", headSha: "2" });
    await store.updateLanding(mine.id, { state: "running", step: "checking" });
    const check = await store.startCheckRun({ productId: product.id, repoName: "bakery", landingId: mine.id, name: "suite", trigger: "land", sha: "2" });
    const queuedMine = await store.createLanding({ ...base, branch: "queued", headSha: "3" });

    const { resumed } = await store.takeOverLandings([mine.id, queuedMine.id]);
    expect(resumed.map((r) => r.landing.id)).toContain(left.id);
    expect(resumed.map((r) => r.landing.id)).not.toContain(mine.id);
    expect(resumed.map((r) => r.landing.id)).not.toContain(queuedMine.id);
    expect(await store.getLanding(mine.id)).toMatchObject({ state: "running", step: "checking" });
    expect((await store.checkRunsOfLanding(mine.id)).find((c) => c.id === check.id)?.state).toBe("running");
  });
});

describe("takeOverLandings, leaving checks to adopt (AFK-4042)", () => {
  it("reads a resumed landing's runs still running in a cell, leaves those it is handed running, and interrupts and names the rest", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("florist");
    const base = { productId: product.id, repoName: "florist", sessionId: null, ref: "FLO-1" };
    const landing = await store.createLanding({ ...base, branch: "a", headSha: "1", request: { todoRef: "FLO-1" } });
    await store.updateLanding(landing.id, { state: "running", step: "checking" });
    const run = (name: string, place: "cell" | "colima" | "mac", landingId: string | null = landing.id) =>
      store.startCheckRun({ productId: product.id, repoName: "florist", landingId, name, trigger: landingId ? "land" : "schedule", sha: "1", place });
    const suite = await run("suite", "cell");
    const types = await run("types", "cell");
    const onMac = await run("ios", "mac");
    const scan = await run("trivy", "cell", null);
    // One made before requests were kept is never resumed, so nothing of it is read to adopt.
    const old = await store.createLanding({ ...base, branch: "old", headSha: "2" });
    await store.updateLanding(old.id, { state: "running" });
    const oldRun = await store.startCheckRun({ productId: product.id, repoName: "florist", landingId: old.id, name: "suite", trigger: "land", sha: "2", place: "cell" });

    const inFlight = (await store.cellChecksInFlight()).filter((c) => c.productId === product.id);
    expect(inFlight.map((c) => c.id).sort()).toEqual([suite.id, types.id].sort());
    expect(inFlight.find((c) => c.id === suite.id)).toMatchObject({ landingId: landing.id, name: "suite", startedAt: suite.startedAt });

    const { resumed, checks } = await store.takeOverLandings([], [suite.id]);
    expect(resumed.map((r) => r.landing.id)).toContain(landing.id);
    const runs = await store.checkRunsOfLanding(landing.id);
    expect(runs.find((c) => c.id === suite.id)?.state).toBe("running");
    expect(runs.find((c) => c.id === types.id)?.state).toBe("interrupted");
    expect(runs.find((c) => c.id === onMac.id)?.state).toBe("interrupted");
    // Each run it interrupted is named, for its pod to be stopped, a scan's and an old landing's included.
    const named = checks.filter((c) => c.productId === product.id);
    expect(named.map((c) => c.id).sort()).toEqual([types.id, onMac.id, scan.id, oldRun.id].sort());
    expect(named.find((c) => c.id === scan.id)).toMatchObject({ landingId: null, startedAt: scan.startedAt });

    // The rerun joins it under the rerun's candidate, the same tree rebased again; an ended one isn't joined.
    expect(await store.adoptCheckRun(suite.id, "9")).toBe(true);
    expect((await store.checkRunsOfLanding(landing.id)).find((c) => c.id === suite.id)).toMatchObject({ state: "running", sha: "9" });
    expect(await store.adoptCheckRun(types.id, "9")).toBe(false);
    // Asked of before its cell joins it (AFK-8733), it keeps the commit its pod checked.
    const other = await run("other", "cell");
    expect(await store.adoptCheckRun(other.id)).toBe(true);
    expect((await store.checkRunsOfLanding(landing.id)).find((c) => c.id === other.id)?.sha).toBe("1");
  });
});

describe("a resumed landing's runs that ended, for its rerun to keep (AFK-5485)", () => {
  it("reads the newest run of each check and shard where it passed, failed or timed out in a cell and made a pod", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("baker");
    const base = { productId: product.id, repoName: "baker", sessionId: null, ref: "BAK-1" };
    const landing = await store.createLanding({ ...base, branch: "a", headSha: "1", request: { todoRef: "BAK-1" } });
    await store.updateLanding(landing.id, { state: "running", step: "checking" });
    let at = Date.parse("2026-11-22T10:00:00.000Z");
    const ended = async (name: string, state: "passed" | "failed" | "timed_out" | "interrupted" | "running", opts: { shard?: number; place?: "cell" | "mac"; reusedFrom?: string; landingId?: string } = {}) => {
      const run = await store.startCheckRun({ productId: product.id, repoName: "baker", landingId: opts.landingId ?? landing.id, name, trigger: "land", sha: "1", place: opts.place ?? "cell", shard: opts.shard ? { index: opts.shard, count: 2 } : null });
      // Each started a second after the last, so the newest is plain.
      await store.restartCheckRunClock(run.id, new Date((at += 1000)).toISOString());
      if (state !== "running") await store.finishCheckRun(run.id, state, `${name} ${state}`, opts.reusedFrom ?? null, new Date(at + 500).toISOString());
      return run;
    };
    await ended("suite", "failed");
    const suite = await ended("suite", "passed");
    const shard1 = await ended("e2e", "timed_out", { shard: 1 });
    await ended("e2e", "passed", { shard: 2 });
    await ended("e2e", "interrupted", { shard: 2 });
    await ended("types", "passed");
    await ended("types", "running");
    await ended("ios", "passed", { place: "mac" });
    await ended("kube-bins", "passed", { reusedFrom: "2" });
    // One made before requests were kept is never resumed.
    const old = await store.createLanding({ ...base, branch: "old", headSha: "2" });
    await store.updateLanding(old.id, { state: "running" });
    await ended("suite", "passed", { landingId: old.id });

    const kept = (await store.cellChecksEnded()).filter((c) => c.productId === product.id);
    expect(kept.map((c) => c.id).sort()).toEqual([suite.id, shard1.id].sort());
    expect(kept.find((c) => c.id === suite.id)).toMatchObject({ landingId: landing.id, name: "suite", shard: null, state: "passed", sha: "1", output: "suite passed" });
    expect(kept.find((c) => c.id === shard1.id)).toMatchObject({ name: "e2e", shard: 1, state: "timed_out" });
    expect(await store.cellChecksEnded([landing.id])).not.toContainEqual(expect.objectContaining({ landingId: landing.id }));
  });

  it("re-points a kept run's commit and output only while its row still ends as it did and names its commit", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("grocer");
    const landing = await store.createLanding({ productId: product.id, repoName: "grocer", sessionId: null, ref: "GRO-1", branch: "a", headSha: "1", request: { todoRef: "GRO-1" } });
    const run = await store.startCheckRun({ productId: product.id, repoName: "grocer", landingId: landing.id, name: "suite", trigger: "land", sha: "1", place: "cell" });
    await store.finishCheckRun(run.id, "passed", "fine", null, "2026-11-22T10:00:30.000Z");
    const was = (await store.checkRunsOfLanding(landing.id))[0];

    expect(await store.keepEndedCheckRun(run.id, { state: "failed", sha: "1" }, "9", "kept\nfine")).toBe(false);
    expect(await store.keepEndedCheckRun(run.id, { state: "passed", sha: "8" }, "9", "kept\nfine")).toBe(false);
    expect(await store.keepEndedCheckRun(run.id, { state: "passed", sha: "1" }, "9", "kept\nfine")).toBe(true);
    expect((await store.checkRunsOfLanding(landing.id))[0]).toEqual({ ...was, sha: "9", output: "kept\nfine" });
    // Kept once, it names the new commit, so the same write again is refused.
    expect(await store.keepEndedCheckRun(run.id, { state: "passed", sha: "1" }, "7", "again")).toBe(false);
  });
});

/** AFK-2288: a running check's output, kept as it comes. */
describe("a running check's tail", () => {
  it("is kept beside its run while it runs, quietly and in a table of its own, and goes at its end", async () => {
    const connection = openConnection(TEST_DB);
    const store = storeOver(connection);
    const { db } = connection;
    const product = await store.createProduct("deli");
    const landing = await store.createLanding({ productId: product.id, repoName: "deli", sessionId: null, ref: "DELI-1", branch: "a", headSha: "1" });
    const run = await store.startCheckRun({ productId: product.id, repoName: "deli", landingId: landing.id, name: "suite", trigger: "land", sha: "1" });
    const runs = db.generations.of("check_runs");
    const everything = db.generations.everything;

    await store.checkRunOutput(run.id, "first");
    await store.checkRunOutput(run.id, "first\nsecond");
    expect((await store.checkRunTails([run.id, "none"])).get(run.id)).toMatchObject({ output: "first\nsecond", at: expect.any(String) });
    // What reads check_runs (Overview, Releases, an environment's checks) isn't sent back to work.
    expect(db.generations.of("check_runs")).toBe(runs);
    expect(db.generations.everything).toBe(everything);
    expect((await store.checkRunsOfLanding(landing.id))[0].output).toBeNull();

    await store.finishCheckRun(run.id, "passed", "first\nsecond\nthird");
    expect((await store.checkRunsOfLanding(landing.id))[0]).toMatchObject({ state: "passed", output: "first\nsecond\nthird" });
    expect((await store.checkRunTails([run.id])).size).toBe(0);
    // A write that lands after its end keeps nothing.
    await store.checkRunOutput(run.id, "late");
    expect((await store.checkRunTails([run.id])).size).toBe(0);
  });

  it("goes with a run a takeover interrupts", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("grocer");
    const landing = await store.createLanding({ productId: product.id, repoName: "grocer", sessionId: null, ref: "GRO-1", branch: "a", headSha: "1" });
    await store.updateLanding(landing.id, { state: "running", step: "checking" });
    const run = await store.startCheckRun({ productId: product.id, repoName: "grocer", landingId: landing.id, name: "suite", trigger: "land", sha: "1" });
    await store.checkRunOutput(run.id, "so far");
    await store.takeOverLandings();
    expect((await store.checkRunTails([run.id])).size).toBe(0);
  });
});

describe("a warm standby, and the lease handed to it (AFK-8527)", () => {
  it("names the warm standby noted most lately, never the asker, nor one that sat down or ran out", async () => {
    const store = openStore(TEST_DB);
    expect(await store.warmStandby("a")).toBeNull();
    await store.standBy("a", "10.0.0.1", 60_000);
    expect(await store.warmStandby("a")).toBeNull();
    await store.standBy("b", "10.0.0.2", 60_000);
    await store.standBy("c", "10.0.0.3", -1);
    expect(await store.warmStandby("a")).toEqual({ holder: "b", ip: "10.0.0.2" });
    await store.sitDown("b");
    expect(await store.warmStandby("a")).toBeNull();
    // Never read as a pod, nor as the leader's lease.
    expect(await store.livePods()).toEqual([]);
    expect(await store.leaseOf("server")).toBeNull();
  });

  it("hands the lease from its holder alone, to a holder that then renews it as its own, with a line read once", async () => {
    const store = openStore(TEST_DB);
    expect(await store.takeLease("server", "a", 60_000)).toBe(true);
    expect(await store.handLease("server", "x", "b", 4_000, "not mine")).toBe(false);
    expect(await store.handLease("server", "a", "b", 4_000, "drained quiet")).toBe(true);
    expect(await store.leaseOf("server")).toMatchObject({ holder: "b", live: true });
    expect(await store.takeLease("server", "a", 60_000)).toBe(false);
    expect(await store.takeLease("server", "c", 60_000)).toBe(false);
    expect(await store.takeLease("server", "b", 60_000)).toBe(true);
    expect(await store.handoverLine("b")).toBe("drained quiet");
    expect(await store.handoverLine("b")).toBeNull();
    // A hold already given up can't be handed.
    await store.releaseLease("server", "b");
    expect(await store.handLease("server", "b", "c", 4_000, "late")).toBe(false);
  });
});
