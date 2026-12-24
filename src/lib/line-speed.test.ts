import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { openConnection, storeOver } from "./store";
import { countStatements } from "./store/connection";
import { TEST_DB } from "./store/test-store";
import { type CheckRunState } from "./domain/check-runs";
import { BY_HUMAN, type LandingState, BY_PLATFORM } from "./domain/todos";
import { buildMetricsScreen, median } from "./metrics-screen";
import { readLandingSpeed, risingFiles } from "./landing-speed";
import { checksIn, placesIn, laneIn, landedIn, testFilesIn, landersOf, landingColumn, landingsByRepoIn, landingsIn, lineSpeed, SPOILING_STATES, startToCloseIn, startToCloseMs, type Window } from "./line-speed";
import { computeOverviewMinute, type OverviewMinuteDeps } from "./overview-minute";
import { AGENT_WEBHOOK_OUTPUT } from "./store/line-speed";
import { agentWebhookDown } from "./cells/sessions";
import { lostTwice, podEndWords, ranAgainNote } from "./check-place/line-lost";
import type { CheckPodEnd } from "./cells/types";

// Each test builds a store of its own, whose DDL takes a while under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Line speed's figures (AFK-2372) over a fixture board: real products, todos
 * and Do sessions, with landings and check runs written as the lander writes
 * them, at the moments each test names. Days are the server's local days,
 * and every moment sits near noon, so it falls on the same day wherever the
 * suite runs.
 */
const H = 3_600_000;
const M = 60_000;
/** Local noon on `day` of Oct 2026, plus `ms`. */
const at = (day: number, ms = 0) => new Date(new Date(2026, 9, day, 12).getTime() + ms);
const dayOf = (day: number): Window => ({ from: new Date(2026, 9, day), to: new Date(2026, 9, day + 1) });

async function board() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
  const product = await store.createProduct(`Speed ${randomUUID()}`);

  /** A todo with a Do started at `start`, closed done at `closed` where given. */
  const todo = async (opts: { productId?: string; start?: Date; closed?: Date } = {}) => {
    const productId = opts.productId ?? product.id;
    const t = await store.createTodo(productId, `Todo ${randomUUID().slice(0, 6)}`, BY_HUMAN);
    const session = await store.createSession("todo", t.id, "a Do", "do");
    await sql("UPDATE sessions SET created_at = ? WHERE id = ?", (opts.start ?? at(20)).toISOString(), session.id);
    if (opts.closed) {
      await store.setTodoState(BY_PLATFORM, t.id, "closed", "done");
      await sql("UPDATE todos SET closed_at = ? WHERE id = ?", opts.closed.toISOString(), t.id);
    }
    return { ...t, productId, sessionId: session.id as string | null };
  };

  /** A landing: asked for at `created`, started `queuedMs` later, ended `ranMs` after that (null: still in flight). */
  const landing = async (
    state: LandingState,
    created: Date,
    opts: { sessionId?: string | null; productId?: string; repo?: string; queuedMs?: number | null; ranMs?: number | null; ref?: string } = {},
  ) => {
    const id = randomUUID();
    const started = opts.queuedMs === null ? null : new Date(created.getTime() + (opts.queuedMs ?? 10 * M));
    const ended = opts.ranMs === null || !started ? null : new Date(started.getTime() + (opts.ranMs ?? 5 * M));
    await sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, 'b', 'abc', ?, ?, ?, ?)`,
      id,
      opts.productId ?? product.id,
      opts.repo ?? "app",
      opts.sessionId === undefined ? null : opts.sessionId,
      opts.ref ?? "T-1",
      state,
      created.toISOString(),
      started?.toISOString() ?? null,
      ended?.toISOString() ?? null,
    );
    return id;
  };

  /** A check run of `landingId`, started at `started` and ending `ms` later (null: still running). */
  const check = async (landingId: string, name: string, state: CheckRunState, started: Date, ms: number | null, output: string | null = null, repo = "app", productId = product.id) => {
    const id = randomUUID();
    await sql(
      `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, 'land', 'abc', ?, ?, ?, ?)`,
      id,
      productId,
      repo,
      landingId,
      name,
      state,
      output,
      started.toISOString(),
      ms === null ? null : new Date(started.getTime() + ms).toISOString(),
    );
    return id;
  };

  return { store, conn, product, todo, landing, check };
}

describe("where each LandingState counts (2.9)", () => {
  it("places every state: interrupted and declined fail, nothing, held and opened count nowhere", () => {
    const placed: Record<LandingState, ReturnType<typeof landingColumn>> = {
      landed: "landed",
      conflict: "conflict",
      failed: "failed",
      interrupted: "failed",
      declined: "failed",
      nothing: null,
      held: null,
      opened: null,
      in_review: null,
      merged: null,
      queued: null,
      running: null,
    };
    for (const [state, column] of Object.entries(placed)) expect(landingColumn(state as LandingState), state).toBe(column);
    expect([...SPOILING_STATES].sort()).toEqual(["conflict", "declined", "failed", "interrupted"]);
  });

  it("counts each column from the board, and leaves out a landing no session made", async () => {
    const b = await board();
    const t = await b.todo();
    for (const state of ["landed", "landed", "conflict", "failed", "interrupted", "declined", "nothing", "held", "opened"] as const) {
      await b.landing(state, at(22), { sessionId: t.sessionId });
    }
    // The lander's own landing of the document store: no session.
    await b.landing("landed", at(22), { sessionId: null });
    const [day] = await landingsIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day).toMatchObject({ landed: 2, conflict: 1, failed: 3 });
  });
});

describe("when a landing counts", () => {
  it("counts on the day it ended, so one still in flight counts nowhere yet", async () => {
    const b = await board();
    const t = await b.todo();
    // Asked for late on the 21st, ended on the 22nd.
    await b.landing("landed", new Date(2026, 9, 21, 23, 50), { sessionId: t.sessionId, queuedMs: 5 * M, ranMs: 10 * M });
    await b.landing("running", at(21), { sessionId: t.sessionId, ranMs: null });
    await b.landing("queued", at(21), { sessionId: t.sessionId, queuedMs: null });
    const [d21, d22] = await landingsIn(b.store, [dayOf(21), dayOf(22)], { productIds: [b.product.id] });
    expect(d21).toMatchObject({ landed: 0, conflict: 0, failed: 0, landToLanded: null, queue: null });
    expect(d22).toMatchObject({ landed: 1, landToLanded: { median: 15 * M, p90: 15 * M }, queue: { median: 5 * M, p90: 5 * M } });
  });

  it("takes land to landed over landed landings and the queue over every one that started", async () => {
    const b = await board();
    const t = await b.todo();
    // Landed: 10+5, 20+5, 30+5 minutes. A failure queued 40 minutes.
    for (const q of [10, 20, 30]) await b.landing("landed", at(22), { sessionId: t.sessionId, queuedMs: q * M });
    await b.landing("failed", at(22), { sessionId: t.sessionId, queuedMs: 40 * M });
    const [day] = await landingsIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day!.landToLanded).toEqual({ median: 25 * M, p90: expect.closeTo(33 * M, 0) });
    expect(day!.queue!.median).toBe(25 * M);
    expect(day!.queue!.p90).toBeCloseTo(37 * M, 0);
  });

  it("reads one repo where asked, and windows that overlap", async () => {
    const b = await board();
    const t = await b.todo();
    await b.landing("landed", at(22), { sessionId: t.sessionId, repo: "app" });
    await b.landing("landed", at(23), { sessionId: t.sessionId, repo: "infra" });
    const week: Window = { from: new Date(2026, 9, 19), to: new Date(2026, 9, 26) };
    const [w, d] = await landingsIn(b.store, [week, dayOf(22)], { productIds: [b.product.id], repo: "app" });
    expect(w!.landed).toBe(1);
    expect(d!.landed).toBe(1);
    const [all] = await landingsIn(b.store, [week], { productIds: null });
    expect(all!.landed).toBeGreaterThanOrEqual(2);
  });
});

describe("landed first time", () => {
  it("is spoiled by a conflict, never by a hold, and counts only todos that landed", async () => {
    const b = await board();
    const clean = await b.todo({ closed: at(23) });
    const conflicted = await b.todo({ closed: at(23) });
    const held = await b.todo({ closed: at(23) });
    await b.todo({ closed: at(23) }); // closed done without a landing
    await b.landing("landed", at(22), { sessionId: clean.sessionId });
    await b.landing("conflict", at(21), { sessionId: conflicted.sessionId });
    await b.landing("landed", at(22), { sessionId: conflicted.sessionId });
    await b.landing("held", at(21), { sessionId: held.sessionId });
    await b.landing("landed", at(22), { sessionId: held.sessionId });
    const [day] = await landingsIn(b.store, [dayOf(23)], { productIds: [b.product.id] });
    expect(day!.firstTime).toEqual({ todos: 3, first: 2 });
  });
});

describe("a check's figures", () => {
  it("takes the median over passing runs only, and names the slowest check", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    for (const ms of [100, 200, 300]) await b.check(l, "suite", "passed", at(22), ms * 1000);
    await b.check(l, "suite", "failed", at(22), 900_000, "AssertionError: expected 1 to be 2");
    await b.check(l, "types", "passed", at(22), 20_000);
    await b.check(l, "types", "running", at(22), null);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    const suite = day!.checks.find((c) => c.name === "suite")!;
    expect(suite).toMatchObject({ runs: 4, passed: 3, lost: 0, medianMs: 200_000 });
    expect(day!.checks.find((c) => c.name === "types")).toMatchObject({ runs: 1, medianMs: 20_000 });
    expect(day!.slowest).toMatchObject({ name: "suite", repo: "app" });
  });

  it("counts each kind of lost run, and a failed run with neither a timeout nor a killed worker isn't lost", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("failed", at(22), { sessionId: t.sessionId });
    const lost: [CheckRunState, string | null][] = [
      ["error", null],
      ["interrupted", null],
      ["timed_out", null],
      ["failed", "src/a.test.ts > waits\nError: Test timed out in 15000ms."],
      ["failed", "Error: Hook timed out in 10000ms."],
      ["failed", "thrown: \"Exceeded timeout of 5000 ms for a test."],
      ["failed", "Error: [vitest-pool]: Worker forks emitted error.\n ❯ EventEmitter.onTaskError"],
      ["failed", "Error: Worker exited unexpectedly"],
      ["failed", "    A jest worker process (pid=122) was terminated by another process: signal=SIGKILL, exitCode=null."],
      ["failed", "ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command was killed with SIGKILL (Forced termination): tsc --noEmit"],
    ];
    for (const [state, output] of lost) await b.check(l, "suite", state, at(22), 60_000, output);
    // Failed for the change, though a test names SIGKILL.
    await b.check(l, "suite", "failed", at(22), 60_000, "FAIL src/kill.test.ts > reaps with SIGKILL\nAssertionError: expected 'SIGTERM'");
    await b.check(l, "suite", "failed", at(22), 60_000, null);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day!.checks[0]).toMatchObject({ name: "suite", runs: lost.length + 2, lost: lost.length, passed: 0, medianMs: null });
    expect(day!.slowest).toBeNull();
  });

  it("counts a skipped check as no run at all: no pass, no loss, no time (AFK-2435)", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    await b.check(l, "suite", "passed", at(22), 60_000);
    await b.check(l, "suite", "skipped", at(22), 0, "declares src/**, and this landing touches none of it: it changes docs/a.md");
    await b.check(l, "docs", "skipped", at(22), 0, "declares docs/**, and this landing touches none of it: it changes src/a.ts");
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day!.checks).toEqual([expect.objectContaining({ name: "suite", runs: 1, passed: 1, lost: 0, medianMs: 60_000 })]);
  });

  it("counts a stopped check as no run at all: no pass, no loss, no time (AFK-2483)", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("failed", at(22), { sessionId: t.sessionId });
    await b.check(l, "types", "failed", at(22), 30_000, "error TS2322");
    await b.check(l, "suite", "stopped", at(22), 25_000, "Test Files  3 passed\n[afk] stopped: types failed first, so the landing fails whatever this check would have said");
    const ok = await b.landing("landed", at(22, H), { sessionId: t.sessionId });
    await b.check(ok, "suite", "passed", at(22, H), 480_000);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    const byName = Object.fromEntries(day!.checks.map((c) => [c.name, c]));
    expect(byName.suite).toMatchObject({ runs: 1, passed: 1, lost: 0, medianMs: 480_000 });
    expect(byName.types).toMatchObject({ runs: 1, passed: 0, lost: 0 });
  });

  it("counts a run that ended still waiting as no run at all, in the checks and in each place's minutes (AFK-8842)", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("failed", at(22), { sessionId: t.sessionId });
    // A Mac check whose job no Mac took, and a cell check refused room: both end error, still waiting for room.
    const line = await b.check(l, "shell", "error", at(22), 40 * M, "[afk] no Mac took shell's job within 40 minutes, so it never ran.");
    const room = await b.check(l, "suite", "error", at(22), 50 * M, "[afk] no room in the cell");
    // One the old code ended timed_out while it still waited in the line.
    const old = await b.check(l, "shell", "timed_out", at(22, H), 10 * M, "[afk] the Mac job was still queued after 600s");
    for (const id of [line, room, old]) await b.conn.db.prepare("UPDATE check_runs SET waits_for = 'room', waiting_since = started_at, place = 'mac' WHERE id = ?").run(id);
    const ok = await b.landing("landed", at(22, 2 * H), { sessionId: t.sessionId });
    const ran = await b.check(ok, "shell", "passed", at(22, 2 * H), 60_000);
    // Admitted after a wait: its row waited for room, and no longer waits.
    await b.conn.db.prepare("UPDATE check_runs SET waited_for = 'room', place = 'mac' WHERE id = ?").run(ran);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day!.checks).toEqual([expect.objectContaining({ name: "shell", runs: 1, passed: 1, lost: 0, medianMs: 60_000 })]);
    const [places] = await placesIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(places).toEqual([expect.objectContaining({ place: "mac", landings: 1, checks: [expect.objectContaining({ check: "shell", runs: 1 })] })]);
  });

  it("judges no run that ended still waiting, which AFK-8842 counts as no run (AFK-8511)", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("failed", at(22), { sessionId: t.sessionId });
    const waited = await b.check(l, "shell", "error", at(22), 40 * M, "[afk] no Mac took shell's job within 40 minutes, so it never ran.");
    await b.conn.db.prepare("UPDATE check_runs SET waits_for = 'room', waiting_since = started_at WHERE id = ?").run(waited);
    const ok = await b.landing("landed", at(22, 2 * H), { sessionId: t.sessionId });
    await b.check(ok, "shell", "passed", at(22, 2 * H), 60_000);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day!.checks).toEqual([expect.objectContaining({ name: "shell", runs: 1, passed: 1, lost: 0, medianMs: 60_000 })]);
  });

  it("counts a reused check as no run at all, in the checks and in each place's minutes (AFK-4128)", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    await b.check(l, "build", "passed", at(22), 120_000);
    const reused = await b.landing("landed", at(22, H), { sessionId: t.sessionId });
    const r = await b.check(reused, "build", "passed", at(22, H), 0, "[afk] reused from 3f2a91c");
    await b.conn.db.prepare("UPDATE check_runs SET reused_from = ?, place = 'cell' WHERE id = ?").run("3f2a91c".padEnd(40, "0"), r);
    await b.conn.db.prepare("UPDATE check_runs SET place = 'cell' WHERE landing_id = ?").run(l);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day!.checks).toEqual([expect.objectContaining({ name: "build", runs: 1, passed: 1, lost: 0, medianMs: 120_000 })]);
    const [places] = await placesIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(places).toEqual([expect.objectContaining({ place: "cell", landings: 1, checks: [expect.objectContaining({ check: "build", runs: 1 })] })]);
  });

  it("reads test files from a vitest or jest summary, the latest passing run's, and none without one", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    await b.check(l, "suite", "passed", at(22), 60_000, " Test Files  550 passed | 8 skipped (558)\n      Tests  7790 passed");
    await b.check(l, "suite", "passed", at(22, H), 60_000, " Test Files  553 passed | 8 skipped (561)\n      Tests  7796 passed");
    await b.check(l, "jest", "passed", at(22), 60_000, "\u001b[1mTest Suites: \u001b[22m\u001b[1m\u001b[32m12 passed\u001b[39m\u001b[22m, 12 total");
    await b.check(l, "types", "passed", at(22), 60_000, "Types generated successfully");
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    const files = Object.fromEntries(day!.checks.map((c) => [c.name, c.testFiles]));
    expect(files).toEqual({ jest: 12, suite: 553, types: null });
  });

  it("counts a landing's shards of one check as one run (AFK-4129): passed only where every shard passed, lost where any was, timed at the slowest, its files summed", async () => {
    const b = await board();
    const t = await b.todo();
    const shard = (id: string, n: number) => b.conn.db.prepare("UPDATE check_runs SET shard = ?, shards = 3 WHERE id = ?").run(n, id);
    const green = await b.landing("landed", at(22), { sessionId: t.sessionId });
    for (const [n, ms] of [[1, 100_000], [2, 300_000], [3, 200_000]]) await shard(await b.check(green, "suite", "passed", at(22), ms, "Test Files  180 passed (180)"), n);
    const lost = await b.landing("failed", at(22, H), { sessionId: t.sessionId });
    await shard(await b.check(lost, "suite", "passed", at(22, H), 100_000), 1);
    await shard(await b.check(lost, "suite", "failed", at(22, H), 50_000, "Error: Worker exited unexpectedly"), 2);
    await shard(await b.check(lost, "suite", "stopped", at(22, H), 60_000, "[afk] stopped: suite 2 of 3 failed first"), 3);
    await b.check(green, "types", "passed", at(22), 20_000);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    const byName = Object.fromEntries(day!.checks.map((c) => [c.name, c]));
    expect(byName.suite).toMatchObject({ runs: 2, passed: 1, lost: 1, medianMs: 300_000, testFiles: 540 });
    expect(byName.types).toMatchObject({ runs: 1, medianMs: 20_000 });
    expect(day!.slowest).toMatchObject({ name: "suite", medianMs: 300_000 });
    // read_landing_speed reads the same figures.
    const read = await readLandingSpeed(b.store, b.product.id, [dayOf(22)]);
    expect(read.windows[0].checks.find((c) => c.check === "suite")).toMatchObject({ runs: 2, passed: 1, lost: 1, medianMs: 300_000, testFiles: 540 });
  });

  it("counts a sharded run interrupted only where afk's restarts are all it lost (AFK-3217)", async () => {
    const b = await board();
    const t = await b.todo();
    const shard = (id: string, n: number) => b.conn.db.prepare("UPDATE check_runs SET shard = ?, shards = 2 WHERE id = ?").run(n, id);
    // afk restarted under both shards: afk's.
    const restarted = await b.landing("failed", at(22), { sessionId: t.sessionId });
    await shard(await b.check(restarted, "suite", "interrupted", at(22), 50_000), 1);
    await shard(await b.check(restarted, "suite", "interrupted", at(22), 60_000), 2);
    // One shard interrupted, the other timed out first: the product's.
    const mixed = await b.landing("failed", at(22, H), { sessionId: t.sessionId });
    await shard(await b.check(mixed, "suite", "timed_out", at(22, H), 50_000), 1);
    await shard(await b.check(mixed, "suite", "interrupted", at(22, H), 60_000), 2);
    // Run whole and interrupted.
    const whole = await b.landing("failed", at(22, 2 * H), { sessionId: t.sessionId });
    await b.check(whole, "suite", "interrupted", at(22, 2 * H), 40_000);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day!.checks.find((c) => c.name === "suite")).toMatchObject({ runs: 3, passed: 0, lost: 3, interrupted: 2 });
  });

  it("counts a shard the line lost and that passed on its run again as the landing's pass, its lost run apart as an unsharded check's (AFK-5099)", async () => {
    const b = await board();
    const t = await b.todo();
    const shard = (id: string, n: number) => b.conn.db.prepare("UPDATE check_runs SET shard = ?, shards = 3 WHERE id = ?").run(n, id);
    const lostToLine = (end: CheckPodEnd) => `x.test.ts ran\n[afk] lost to the line: ${podEndWords(end).why}`;
    const evict: CheckPodEnd = { reason: "evicted" };
    const kill: CheckPodEnd = { reason: "oom_killed", container: "check", limitBytes: 5 * 1024 ** 3 };
    // Shard 2 evicted, then passed on its run again: a pass at its slowest passing shard, and one run lost, afk's.
    const evicted = await b.landing("landed", at(22), { sessionId: t.sessionId });
    await shard(await b.check(evicted, "suite", "passed", at(22), 100_000, "Test Files  180 passed (180)"), 1);
    await shard(await b.check(evicted, "suite", "interrupted", at(22), 400_000, lostToLine(evict)), 2);
    await shard(await b.check(evicted, "suite", "passed", at(22, 7 * M), 250_000, "Test Files  180 passed (180)"), 2);
    await shard(await b.check(evicted, "suite", "passed", at(22), 200_000, "Test Files  180 passed (180)"), 3);
    // Shard 1 killed at the check's own limit, then passed: a pass, and one run lost, the product's.
    const killed = await b.landing("landed", at(22, H), { sessionId: t.sessionId });
    await shard(await b.check(killed, "suite", "interrupted", at(22, H), 50_000, lostToLine(kill)), 1);
    await shard(await b.check(killed, "suite", "passed", at(22, H + M), 150_000, "Test Files  180 passed (180)"), 1);
    await shard(await b.check(killed, "suite", "passed", at(22, H), 120_000, "Test Files  180 passed (180)"), 2);
    await shard(await b.check(killed, "suite", "passed", at(22, H), 130_000, "Test Files  180 passed (180)"), 3);
    // The same two landings of a check run whole.
    await b.check(evicted, "whole", "interrupted", at(22), 400_000, lostToLine(evict));
    await b.check(evicted, "whole", "passed", at(22, 7 * M), 250_000, "Test Files  540 passed (540)");
    await b.check(killed, "whole", "interrupted", at(22, H), 50_000, lostToLine(kill));
    await b.check(killed, "whole", "passed", at(22, H + M), 150_000, "Test Files  540 passed (540)");
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    const byName = Object.fromEntries(day!.checks.map((c) => [c.name, c]));
    const counts = { runs: 4, passed: 2, lost: 2, interrupted: 1, killed: 1, medianMs: 200_000, testFiles: 540 };
    expect(byName.suite).toMatchObject(counts);
    expect(byName.whole).toMatchObject(counts);
    const read = await readLandingSpeed(b.store, b.product.id, [dayOf(22)]);
    for (const check of ["suite", "whole"]) expect(read.windows[0].checks.find((c) => c.check === check)).toMatchObject({ runs: 4, passed: 2, lost: 2, interrupted: 1 });
  });

  it("counts as afk's a run its cell's webhook refused as the agent restarted, and any lost run of the lander's secrets scan (AFK-5386) or code-health reading (AFK-10365)", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("failed", at(22), { sessionId: t.sessionId });
    const refused =
      'POST /api/v1/namespaces/trip-checks/pods: 500 Internal error occurred: failed calling webhook "place.acme.cells.afk.dev-squad.com": failed to call webhook: Post "https://afk-cell-agent.afk-cell-acme.svc:8443/place?timeout=10s": no endpoints available for service "afk-cell-agent"';
    // The rows recorded before the cell's place ended such a run interrupted, of a landing's check and of the scan alike.
    await b.check(l, "suite", "error", at(22), 1_000, refused);
    await b.check(l, "suite", "error", at(22, M), 1_000, "pnpm: command not found");
    await b.check(l, "suite", "passed", at(22, 2 * M), 60_000);
    await b.check(l, "secrets", "error", at(22), 1_000, refused);
    // The scan lost any other way is the lander's too (AFK-4822); one that found a secret is the change's, and not lost.
    await b.check(l, "secrets", "timed_out", at(22, M), 60_000, "");
    await b.check(l, "secrets", "failed", at(22, 2 * M), 1_000, "leaks found: 1");
    await b.check(l, "secrets", "passed", at(22, 3 * M), 1_000, "no leaks found");
    await b.check(l, "code-health", "error", at(22), 1_000, "the code-health reading couldn't run:\nthe cell agent didn't answer");
    await b.check(l, "code-health", "timed_out", at(22, M), 60_000, "");
    await b.check(l, "code-health", "passed", at(22, 2 * M), 1_000, "nothing found: no function taken past a Code health limit");
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    const byName = Object.fromEntries(day!.checks.map((c) => [c.name, c]));
    expect(byName.suite).toMatchObject({ runs: 3, lost: 2, interrupted: 1 });
    expect(byName.secrets).toMatchObject({ runs: 4, passed: 1, lost: 2, interrupted: 2 });
    expect(byName["code-health"]).toMatchObject({ runs: 3, passed: 1, lost: 2, interrupted: 2 });
    // The product's own share leaves them out: 1 of 2 suite runs, and none of the scan's 2.
    const read = await readLandingSpeed(b.store, b.product.id, [dayOf(22)]);
    expect(read.windows[0].checks.find((c) => c.check === "secrets")).toMatchObject({ runs: 4, lost: 2, interrupted: 2 });
  });

  it("counts a run killed at its check's own memory limit as the product's lost run, by the end afk wrote last (AFK-5465)", async () => {
    const b = await board();
    const t = await b.todo();
    const kill: CheckPodEnd = { reason: "oom_killed", container: "check", limitBytes: 5 * 1024 ** 3 };
    const evict: CheckPodEnd = { reason: "evicted" };
    // A run the line ended, as the cell's place writes it (`placeCheck` in check-place/cell.ts), joined after a restart or not.
    const firstEnd = (end: CheckPodEnd, joined = false) => `x.test.ts ran\n[afk] lost to the line: ${podEndWords(end).why}${joined ? ", so it runs again with pod suite-2" : ""}`;
    // Its run again, ended by the line too: lostTwice's note names both ends.
    const secondEnd = (before: CheckPodEnd, now: CheckPodEnd) =>
      lostTwice({ name: "suite", state: "interrupted", output: firstEnd(now), lineLost: podEndWords(now) }, podEndWords(before));
    const pair = async (hour: number, first: { state: CheckRunState; output: string }, second: { state: CheckRunState; output: string }) => {
      const l = await b.landing("failed", at(22, hour * H), { sessionId: t.sessionId });
      await b.check(l, "suite", first.state, at(22, hour * H), 50_000, first.output);
      await b.check(l, "suite", second.state, at(22, hour * H + M), 50_000, second.output);
    };
    const killThenKill = secondEnd(kill, kill);
    const killThenEvict = secondEnd(kill, evict);
    const evictThenKill = secondEnd(evict, kill);
    expect([killThenKill.state, killThenEvict.state, evictThenKill.state]).toEqual(["failed", "interrupted", "interrupted"]);
    // Kill then kill: both the product's lost runs, both killed.
    await pair(0, { state: "interrupted", output: firstEnd(kill, true) }, killThenKill);
    // Kill then a failing test, which prints the line itself: a plain failure, neither lost nor killed.
    await pair(1, { state: "interrupted", output: firstEnd(kill) }, { state: "failed", output: `${ranAgainNote(podEndWords(kill))}\nAssertionError: expected "[afk] lost to the line: ${podEndWords(kill).why}" to be ""` });
    // Kill then eviction: the second afk's.
    await pair(2, { state: "interrupted", output: firstEnd(kill) }, killThenEvict);
    // Eviction then kill: the first afk's, the second the product's.
    await pair(3, { state: "interrupted", output: firstEnd(evict) }, evictThenKill);
    // Killed at a limit the line didn't name: the product's, with no limit to say.
    const nameless = await b.landing("failed", at(22, 4 * H), { sessionId: t.sessionId });
    await b.check(nameless, "e2e", "interrupted", at(22, 4 * H), 50_000, firstEnd({ reason: "oom_killed" }));
    await b.check(nameless, "e2e", "interrupted", at(22, 4 * H + M), 50_000, firstEnd({ reason: "preempted" }));
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    const byName = Object.fromEntries(day!.checks.map((c) => [c.name, c]));
    // 8 runs: 7 lost, the 2 evictions afk's, and the 5 kills the product's.
    expect(byName.suite).toMatchObject({ runs: 8, lost: 7, interrupted: 2, killed: 5, killedLimit: "5g" });
    expect(byName.e2e).toMatchObject({ runs: 2, lost: 2, interrupted: 1, killed: 1, killedLimit: null });
    const read = await readLandingSpeed(b.store, b.product.id, [dayOf(22)]);
    expect(read.windows[0].checks.find((c) => c.check === "suite")).toMatchObject({ runs: 8, lost: 7, interrupted: 2, killed: 5, killedLimit: "5g" });
  });

  it("reads the refusal as the cell's sessions do (AFK-5386)", () => {
    const refused = 'Internal error occurred: failed calling webhook "place.devsquad.cells.afk.dev-squad.com": failed to call webhook';
    for (const why of [refused, "exceeded quota: afk-cell, requested: limits.memory=6Gi", 'failed calling webhook "validate.kyverno.svc"']) {
      expect(new RegExp(AGENT_WEBHOOK_OUTPUT).test(why)).toBe(agentWebhookDown(why));
    }
    expect(agentWebhookDown(refused)).toBe(true);
  });

  it("leaves out the checks of a landing no session made", async () => {
    const b = await board();
    const l = await b.landing("landed", at(22), { sessionId: null });
    await b.check(l, "secrets", "passed", at(22), 1_000);
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day!.checks).toEqual([]);
  });
});

describe("before 11 Oct", () => {
  it("has no landing or check figure, null rather than zero, while Start to close still reads", async () => {
    const b = await board();
    await b.todo({ start: at(8), closed: at(9) });
    const before = dayOf(9);
    const [w] = await lineSpeed(b.store, [before], { productIds: [b.product.id] });
    expect(w.landings).toBeNull();
    expect(w.checks).toBeNull();
    expect(w.startToClose).toEqual({ todos: 1, spread: { median: 24 * H, p90: 24 * H } });
    const [on11] = await landingsIn(b.store, [dayOf(11)], { productIds: [b.product.id] });
    expect(on11).toMatchObject({ landed: 0 });
  });
});

describe("Start to close", () => {
  it("equals Flow's Working for the same todos", async () => {
    const b = await board();
    const other = await b.store.createProduct(`Other ${randomUUID()}`);
    // Mon 12 Oct to Sun 25 Oct: two weeks of done todos, one on another product.
    for (const [start, closed] of [
      [at(12), at(13, 3 * H)],
      [at(13), at(16)],
      [at(14), at(14, 7 * H)],
      [at(19), at(22)],
      [at(20, 2 * H), at(21, 5 * H)],
    ] as const) {
      await b.todo({ start, closed });
    }
    await b.todo({ productId: other.id, start: at(19), closed: at(19, H) });
    const screen = await buildMetricsScreen({ ...b.store, hrefs: { todo: () => "" } }, {
      now: at(24).toISOString(),
      scope: { kind: "product", name: "Speed", productIds: [b.product.id] },
    });
    const weeks = screen.flow.weeks.map((w) => ({ from: new Date(`${w.monday}T00:00:00`), to: new Date(new Date(`${w.monday}T00:00:00`).getTime() + 7 * 24 * H) }));
    const ours = await startToCloseIn(b.store, weeks, { productIds: [b.product.id] });
    expect(ours.map((s) => s.spread?.median ?? null)).toEqual(screen.flow.weeks.map((w) => w.workingMs));
    expect(ours.map((s) => s.todos)).toEqual(screen.flow.weeks.map((w) => w.led));
    expect(ours.slice(-2).map((s) => s.todos)).toEqual([3, 2]);
  });
});

describe("landings that landed (AFK-2374)", () => {
  it("are those a session made that ended landed: what landingsIn counts, oldest first, in one statement", async () => {
    const b = await board();
    const t = await b.todo({ start: at(22) });
    await b.landing("landed", at(23, 2 * H), { sessionId: t.sessionId, ref: "T-2" });
    await b.landing("landed", at(23), { sessionId: t.sessionId, ref: "T-1", repo: "web" });
    await b.landing("conflict", at(23), { sessionId: t.sessionId });
    // The lander's own landing of the document store: no session, so it counts nowhere.
    await b.landing("landed", at(23, H), { sessionId: null, ref: "store" });
    // Ended the next day, and still in flight: neither is the 23rd's.
    await b.landing("landed", at(23, 12 * H), { sessionId: t.sessionId });
    await b.landing("running", at(23), { sessionId: t.sessionId, ranMs: null });

    const scope = { productIds: [b.product.id] };
    const counted = await countStatements(() => landedIn(b.store, dayOf(23), scope));
    expect(counted.count).toBe(1);
    expect(counted.value.map((l) => [l.ref, l.repo, l.productId])).toEqual([
      ["T-1", "web", b.product.id],
      ["T-2", "app", b.product.id],
    ]);
    expect(counted.value.every((l) => !Number.isNaN(Date.parse(l.endedAt)))).toBe(true);
    const [figures] = await landingsIn(b.store, [dayOf(23)], scope);
    expect(counted.value).toHaveLength(figures!.landed);
    // One repo, and before 11 Oct (no record), as the counts read them.
    expect(await landedIn(b.store, dayOf(23), { ...scope, repo: "web" })).toHaveLength(1);
    expect(await landedIn(b.store, dayOf(9), scope)).toEqual([]);
  });
});

describe("Overview's Start to close (AFK-2374)", () => {
  it("is the module's Start to close over the same todos, worked out in the minute with no statement of its own", async () => {
    const b = await board();
    const minuteDeps = (): OverviewMinuteDeps => ({
      ...b.store,
      // This board's own: the shared test store holds other tests' todos.
      doneTodosBetween: async (from, to) => (await b.store.doneTodosBetween(from, to)).filter((t) => t.productId === b.product.id),
      accountsWithReadings: async () => [],
      listAccounts: async () => [],
    });
    const counts: number[] = [];
    for (let n = 1; n <= 3; n++) {
      for (const [start, closed] of [
        [at(13), at(13, 3 * H)],
        [at(19), at(22)],
        [at(20, 2 * H), at(21, 5 * H)],
        // Closed before its Do began, as a hand close can be: never below nothing.
        [at(22, 2 * H), at(22)],
      ] as const) {
        await b.todo({ start, closed });
      }
      const counted = await countStatements(() => computeOverviewMinute(minuteDeps(), at(24).toISOString()));
      counts.push(counted.count);
      const minute = counted.value;
      const weeks = minute.mondays.map((m) => ({ from: new Date(`${m}T00:00:00`), to: new Date(new Date(`${m}T00:00:00`).getTime() + 7 * 24 * H) }));
      const module = await startToCloseIn(b.store, weeks, { productIds: [b.product.id] });
      for (let i = 0; i < weeks.length; i++) {
        const spans = minute.done.filter((t) => t.week === i && t.startToCloseMs !== null).map((t) => t.startToCloseMs!);
        expect(spans.length).toBe(module[i].todos);
        expect(median(spans)).toBe(module[i].spread?.median ?? null);
      }
      expect(module.slice(-2).map((w) => w.todos)).toEqual([n, 3 * n]);
    }
    // The minute's own reads, flat whatever the todos: Start to close reads nothing of its own.
    expect(counts).toEqual([6, 6, 6]);
    expect(startToCloseMs(at(22, 2 * H).toISOString(), at(22).toISOString())).toBe(0);
  });
});

describe("each test file's time (AFK-2361)", () => {
  it("gives each file's median over a window's passing runs that timed it, by check, the slowest first", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    const times = [
      { a: 1_000, b: 9_000 },
      { a: 3_000, b: 11_000 },
      { a: 2_000, b: 10_000, c: 50 },
    ];
    for (const [k, files] of times.entries()) {
      const run = await b.check(l, "suite", "passed", at(22, k * H), 60_000);
      await b.store.recordTestFileTimes(run, Object.entries(files).map(([file, ms]) => ({ file: `src/${file}.test.ts`, ms })));
    }
    // A failed run's times, another day's, and a landing no session made: none counts here.
    const failed = await b.check(l, "suite", "failed", at(22, 4 * H), 60_000);
    await b.store.recordTestFileTimes(failed, [{ file: "src/a.test.ts", ms: 99_000 }]);
    const later = await b.check(l, "suite", "passed", at(23), 60_000);
    await b.store.recordTestFileTimes(later, [{ file: "src/a.test.ts", ms: 99_000 }]);
    const unmade = await b.landing("landed", at(22), { sessionId: null });
    await b.store.recordTestFileTimes(await b.check(unmade, "suite", "passed", at(22), 60_000), [{ file: "src/a.test.ts", ms: 99_000 }]);
    // A check with no report has no figure.
    await b.check(l, "types", "passed", at(22), 60_000);
    const [day, next] = await testFilesIn(b.store, [dayOf(22), dayOf(23)], { productIds: [b.product.id] });
    expect(day).toEqual([
      {
        productId: b.product.id,
        repo: "app",
        check: "suite",
        whole: false,
        files: [
          { path: "src/b.test.ts", runs: 3, medianMs: 10_000, gone: false },
          { path: "src/a.test.ts", runs: 3, medianMs: 2_000, gone: false },
          { path: "src/c.test.ts", runs: 1, medianMs: 50, gone: false },
        ],
      },
    ]);
    expect(next![0].files).toEqual([{ path: "src/a.test.ts", runs: 1, medianMs: 99_000, gone: false }]);
  });

  it("reads a file the window's newest passing run didn't time as gone (AFK-3897)", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    const early = await b.check(l, "suite", "passed", at(22), 60_000);
    await b.store.recordTestFileTimes(early, [{ file: "src/split.test.ts", ms: 90_000 }, { file: "src/kept.test.ts", ms: 1_000 }]);
    const late = await b.check(l, "suite", "passed", at(22, H), 60_000);
    await b.store.recordTestFileTimes(late, [{ file: "src/split-a.test.ts", ms: 9_000 }, { file: "src/kept.test.ts", ms: 1_000 }]);
    // A failed run after them times nothing it's judged by.
    await b.check(l, "suite", "failed", at(22, 2 * H), 60_000);
    const [day] = await testFilesIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day![0].files).toEqual([
      { path: "src/split.test.ts", runs: 1, medianMs: 90_000, gone: true },
      { path: "src/split-a.test.ts", runs: 1, medianMs: 9_000, gone: false },
      { path: "src/kept.test.ts", runs: 2, medianMs: 1_000, gone: false },
    ]);
  });

  it("takes a landing's shards as one run for gone, and only one whose every shard passed and was timed (AFK-3897)", async () => {
    const b = await board();
    const t = await b.todo();
    const shard = (id: string, n: number) => b.conn.db.prepare("UPDATE check_runs SET shard = ?, shards = 2 WHERE id = ?").run(n, id);
    // A two-shard landing, each shard timing its own files: none of either is gone.
    const both = await b.landing("landed", at(22), { sessionId: t.sessionId });
    for (const [n, file] of ["src/one.test.ts", "src/two.test.ts"].entries()) {
      const run = await b.check(both, "suite", "passed", at(22, n * 60_000), 60_000);
      await shard(run, n + 1);
      await b.store.recordTestFileTimes(run, [{ file, ms: 5_000 }]);
    }
    // A later landing whose second shard failed: its first shard alone marks nothing gone.
    const half = await b.landing("landed", at(22, H), { sessionId: t.sessionId });
    const first = await b.check(half, "suite", "passed", at(22, H), 60_000);
    await shard(first, 1);
    await b.store.recordTestFileTimes(first, [{ file: "src/one.test.ts", ms: 5_000 }]);
    await shard(await b.check(half, "suite", "failed", at(22, H), 60_000), 2);
    const [day] = await testFilesIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day![0].files.map((f) => [f.path, f.gone])).toEqual([
      ["src/one.test.ts", false],
      ["src/two.test.ts", false],
    ]);
    // A later landing whose two shards passed and were timed, without two.test.ts: that file is gone.
    const next = await b.landing("landed", at(22, 2 * H), { sessionId: t.sessionId });
    for (const [n, file] of ["src/one.test.ts", "src/three.test.ts"].entries()) {
      const run = await b.check(next, "suite", "passed", at(22, 2 * H + n * 60_000), 60_000);
      await shard(run, n + 1);
      await b.store.recordTestFileTimes(run, [{ file, ms: 5_000 }]);
    }
    const [after] = await testFilesIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(after![0].files.map((f) => [f.path, f.gone])).toEqual([
      ["src/one.test.ts", false],
      ["src/three.test.ts", false],
      ["src/two.test.ts", true],
    ]);
  });

  it("takes a landing for gone whose lost shard passed on its run again (AFK-5099)", async () => {
    const b = await board();
    const t = await b.todo();
    const shard = (id: string, n: number) => b.conn.db.prepare("UPDATE check_runs SET shard = ?, shards = 2 WHERE id = ?").run(n, id);
    const before = await b.landing("landed", at(22), { sessionId: t.sessionId });
    for (const [n, file] of ["src/one.test.ts", "src/two.test.ts"].entries()) {
      const run = await b.check(before, "suite", "passed", at(22, n * M), 60_000);
      await shard(run, n + 1);
      await b.store.recordTestFileTimes(run, [{ file, ms: 5_000 }]);
    }
    // A later landing whose second shard was evicted and passed on its run again, without two.test.ts: that file is gone.
    const next = await b.landing("landed", at(22, H), { sessionId: t.sessionId });
    const first = await b.check(next, "suite", "passed", at(22, H), 60_000);
    await shard(first, 1);
    await b.store.recordTestFileTimes(first, [{ file: "src/one.test.ts", ms: 5_000 }]);
    await shard(await b.check(next, "suite", "interrupted", at(22, H), 30_000, `[afk] lost to the line: ${podEndWords({ reason: "evicted" }).why}`), 2);
    const again = await b.check(next, "suite", "passed", at(22, H + M), 60_000);
    await shard(again, 2);
    await b.store.recordTestFileTimes(again, [{ file: "src/three.test.ts", ms: 5_000 }]);
    const [day] = await testFilesIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day![0].files.map((f) => [f.path, f.gone])).toEqual([
      ["src/one.test.ts", false],
      ["src/three.test.ts", false],
      ["src/two.test.ts", true],
    ]);
  });

  it("reads one kind of time per check in a window, the newest run's, and compares no rise across kinds (AFK-3897)", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(21), { sessionId: t.sessionId });
    // A day of spans, every run of a heavy beforeAll at nothing, then a day of whole files.
    for (let k = 0; k < 10; k++) {
      const run = await b.check(l, "suite", "passed", at(21, k * 60_000), 60_000);
      await b.store.recordTestFileTimes(run, [{ file: "src/budget.test.ts", ms: 0 }, { file: "src/plain.test.ts", ms: 2_000 }]);
    }
    for (let k = 0; k < 11; k++) {
      // The day of the switch holds a span too, before its whole-file runs: the newest kind is read alone.
      // Ten whole-file runs pass the run floor, so only the kinds keep the rise out.
      const run = await b.check(l, "suite", "passed", at(22, k * 60_000), 60_000);
      await b.store.recordTestFileTimes(run, [{ file: "src/budget.test.ts", ms: k === 0 ? 0 : 20_000 }, { file: "src/plain.test.ts", ms: 2_100 }], null, k > 0);
    }
    const [now, before] = await testFilesIn(b.store, [dayOf(22), dayOf(21)], { productIds: [b.product.id] });
    expect(now![0]).toMatchObject({ whole: true, files: [{ path: "src/budget.test.ts", runs: 10, medianMs: 20_000 }, { path: "src/plain.test.ts", runs: 10 }] });
    expect(before![0].whole).toBe(false);
    expect(risingFiles(now![0], before![0])).toEqual([]);
    const read = await readLandingSpeed(b.store, b.product.id, [dayOf(22), dayOf(21)]);
    expect(read.windows[0].checks[0]).toMatchObject({ fileTimes: "whole", goneFiles: 0, risingFiles: [] });
    expect(read.windows[1].checks[0]).toMatchObject({ fileTimes: "span" });
  });

  it("keeps one row a run, a file named twice summed, and forgets rows past the prune", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    const run = await b.check(l, "suite", "passed", at(22), 60_000);
    await b.store.recordTestFileTimes(run, [
      { file: "src/a.test.ts", ms: 400.4 },
      { file: "src/a.test.ts", ms: 600 },
      { file: "src/nul\u0000.test.ts", ms: 5 },
    ]);
    const rows = (await b.conn.db.prepare("SELECT files::text AS files FROM test_file_times WHERE check_run_id = ?").all(run)) as { files: string }[];
    expect(rows.map((r) => JSON.parse(r.files))).toEqual([{ "src/a.test.ts": 1_000, "src/nul\uFFFD.test.ts": 5 }]);
    await b.store.recordTestFileTimes(run, []);
    await b.store.pruneTestFileTimes(new Date(Date.now() - 60_000).toISOString());
    expect(await b.conn.db.prepare("SELECT count(*)::int AS n FROM test_file_times WHERE check_run_id = ?").get(run)).toEqual({ n: 1 });
    await b.store.pruneTestFileTimes(new Date(Date.now() + 60_000).toISOString());
    expect(await b.conn.db.prepare("SELECT count(*)::int AS n FROM test_file_times WHERE check_run_id = ?").get(run)).toEqual({ n: 0 });
  });

  it("reads in one statement whatever the windows and products", async () => {
    const b = await board();
    const counts: number[] = [];
    const products: string[] = [];
    for (let n = 1; n <= 3; n++) {
      const p = await b.store.createProduct(`Files ${randomUUID()}`);
      products.push(p.id);
      const t = await b.todo({ productId: p.id });
      const l = await b.landing("landed", at(22), { sessionId: t.sessionId, productId: p.id });
      await b.store.recordTestFileTimes(await b.check(l, "suite", "passed", at(22), 60_000, null, "app", p.id), [{ file: "src/a.test.ts", ms: 1_000 }]);
      const days = [19, 20, 21, 22, 23, 24, 25].slice(0, 2 * n).map(dayOf);
      counts.push((await countStatements(() => testFilesIn(b.store, days, { productIds: products }))).count);
    }
    expect(counts).toEqual([1, 1, 1]);
  });
});

describe("selected, whole and listed runs (AFK-11880)", () => {
  /** A run with no landing, a release gate's or one handed a list (AFK-11878), started at `started` and ending `ms` later. */
  const apart = async (b: Awaited<ReturnType<typeof board>>, kind: "release" | "listed", state: CheckRunState, run: { started: Date; ms: number }) => {
    const { started, ms } = run;
    const id = randomUUID();
    await b.conn.db
      .prepare(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, started_at, ended_at)
         VALUES (?, ?, 'app', NULL, 'suite', ?, 'abc', ?, ?, ?)`,
      )
      .run(id, b.product.id, kind, state, started.toISOString(), new Date(started.getTime() + ms).toISOString());
    return id;
  };
  const times = (b: Awaited<ReturnType<typeof board>>, run: string, files: Record<string, number>, tests: number | null = null) =>
    b.store.recordTestFileTimes(run, Object.entries(files).map(([file, ms]) => ({ file: `src/${file}.test.ts`, ms })), tests);

  it("reads each file from whole runs alone, a release's among them, so a selected run leaves every file it didn't time as it stood", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    await times(b, await b.check(l, "suite", "passed", at(22), 60_000), { a: 1_000, b: 2_000, c: 3_000 });
    // A selected run after it times one file, slower: it moves no median and leaves b and c standing.
    const selected = await b.check(l, "suite", "passed", at(22, H), 60_000);
    await b.store.markCheckSelection(selected, { selected: 1, of: 3 });
    await times(b, selected, { a: 50_000 });
    // A release's whole run counts, as a landing's whole run does.
    await times(b, await apart(b, "release", "passed", { started: at(22, 2 * H), ms: 60_000 }), { a: 3_000, b: 2_000, c: 3_000 });
    // A listed run, the newest, counts nowhere: its file is never listed, and nothing it left out reads as gone.
    await times(b, await apart(b, "listed", "passed", { started: at(22, 3 * H), ms: 60_000 }), { c: 70_000, d: 70_000 });
    const [day] = await testFilesIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    expect(day![0].files).toEqual([
      { path: "src/c.test.ts", runs: 2, medianMs: 3_000, gone: false },
      { path: "src/a.test.ts", runs: 2, medianMs: 2_000, gone: false },
      { path: "src/b.test.ts", runs: 2, medianMs: 2_000, gone: false },
    ]);
  });

  it("names a test file changed from the newest whole run's report, never a selected one's", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    await b.conn.db.prepare(`UPDATE landings SET request = ? WHERE id = ?`).run(JSON.stringify({ confirm: { paths: ["src/a.test.ts", "src/b.test.ts", "src/b.ts"] } }), l);
    await times(b, await b.check(l, "suite", "passed", at(21), 60_000), { a: 1_000, b: 2_000 });
    const selected = await b.check(l, "suite", "passed", at(21, H), 60_000);
    await b.store.markCheckSelection(selected, { selected: 1, of: 2 });
    await times(b, selected, { a: 1_000 });
    const [read] = await b.store.changedFileWindows([{ from: (dayOf(22).from as Date).toISOString(), to: (dayOf(22).to as Date).toISOString() }], { productIds: [b.product.id] });
    expect(read).toMatchObject({ landings: 1, testFiles: 2, otherFiles: 1 });
  });

  it("times a check's runs as they ran, and each kind apart, and counts its test files and tests from whole runs alone", async () => {
    const b = await board();
    const t = await b.todo();
    const l = await b.landing("landed", at(22), { sessionId: t.sessionId });
    for (const k of [0, 1]) await times(b, await b.check(l, "suite", "passed", at(22, k * H), 300_000, "Test Files  1988 passed (1988)"), { a: 1_000 }, 12_000);
    for (const k of [2, 3, 4]) {
      const run = await b.check(l, "suite", "passed", at(22, k * H), 60_000, "Test Files  120 passed (120)");
      await b.store.markCheckSelection(run, { selected: 120, of: 1988 });
      await times(b, run, { a: 1_000 }, 700);
    }
    await apart(b, "release", "passed", { started: at(22, 5 * H), ms: 400_000 });
    await apart(b, "release", "failed", { started: at(22, 6 * H), ms: 100_000 });
    await apart(b, "listed", "passed", { started: at(22, 7 * H), ms: 10_000 });
    const [day] = await checksIn(b.store, [dayOf(22)], { productIds: [b.product.id] });
    const suite = day!.checks.find((c) => c.name === "suite")!;
    // Rule 1.2.11: the suite's figure reads landing runs as they ran, a release's and a listed run's apart.
    expect(suite).toMatchObject({ runs: 5, passed: 5, medianMs: 60_000, testFiles: 1988 });
    expect(suite.tests).toMatchObject({ runs: 2, medianTests: 12_000, medianMs: 300_000 });
    expect(suite.kinds).toEqual({ selected: { runs: 3, passed: 3, medianMs: 60_000 }, whole: { runs: 2, passed: 2, medianMs: 300_000 } });
    const read = await readLandingSpeed(b.store, b.product.id, [dayOf(22)]);
    expect(read.windows[0].checks[0].kinds).toEqual({
      selected: { runs: 3, passed: 3, medianMs: 60_000 },
      whole: { runs: 2, passed: 2, medianMs: 300_000 },
      release: { runs: 2, passed: 1, medianMs: 400_000 },
      listed: { runs: 1, passed: 1, medianMs: 10_000 },
    });
    expect(read.windows[0].checks[0]).toMatchObject({ runs: 5, medianMs: 60_000, testFiles: 1988 });
    // The cost a test (AFK-12401) reads whole runs alone too: a selected run's few tests never move it.
    expect(read.windows[0].checks[0].tests?.summed).toMatchObject({ runs: 2, msPerTest: 1_000 / 12_000 });
  });
});

describe("a window's statements", () => {
  it("stay flat at one, two and three times the products and todos", async () => {
    const b = await board();
    const products: string[] = [];
    const counts: number[] = [];
    for (let n = 1; n <= 3; n++) {
      for (let k = 0; k < 2; k++) {
        const p = await b.store.createProduct(`Grow ${randomUUID()}`);
        products.push(p.id);
        for (let j = 0; j < 3; j++) {
          const t = await b.todo({ productId: p.id, start: at(20), closed: at(22) });
          const l = await b.landing(j ? "landed" : "conflict", at(22), { sessionId: t.sessionId, productId: p.id, repo: `r${j}` });
          await b.check(l, "suite", "passed", at(22), 60_000, null, `r${j}`, p.id);
        }
      }
      const week: Window = { from: new Date(2026, 9, 19), to: new Date(2026, 9, 26) };
      const days = [19, 20, 21, 22, 23, 24, 25].map(dayOf);
      const counted = await countStatements(() => lineSpeed(b.store, [week, ...days], { productIds: products }));
      counts.push(counted.count);
      expect(counted.value[0].landings!.landed).toBe(4 * n);
      expect(counted.value[0].checks!.checks.reduce((a, c) => a + c.runs, 0)).toBe(6 * n);
    }
    expect(counts).toEqual([4, 4, 4]);
  });
});

describe("landings by product and repo (AFK-2359)", () => {
  it("gives each repo's counts by how they ended and its medians in one statement, leaving out a landing no session made", async () => {
    const b = await board();
    const t = await b.todo();
    const other = await b.store.createProduct(`Speed ${randomUUID()}`);
    // app: 6 and 10 minutes from land to landed, a 1 and 3 minute queue; one more that failed after a 5 minute queue.
    await b.landing("landed", at(23), { sessionId: t.sessionId, queuedMs: 1 * M, ranMs: 5 * M });
    await b.landing("landed", at(23, H), { sessionId: t.sessionId, queuedMs: 3 * M, ranMs: 7 * M });
    await b.landing("failed", at(23, 2 * H), { sessionId: t.sessionId, queuedMs: 5 * M, ranMs: 1 * M });
    await b.landing("landed", at(23, 3 * H), { sessionId: null, queuedMs: 50 * M, ranMs: 50 * M });
    await b.landing("landed", at(23), { sessionId: t.sessionId, repo: "web", queuedMs: 2 * M, ranMs: 2 * M });
    await b.landing("landed", at(23), { sessionId: t.sessionId, productId: other.id, queuedMs: 2 * M, ranMs: 2 * M });

    const counted = await countStatements(() => landingsByRepoIn(b.store, [dayOf(23), dayOf(22)], { productIds: [b.product.id, other.id] }));
    expect(counted.count).toBe(1);
    const [day, before] = counted.value;
    expect(before).toEqual([]);
    expect(day!.filter((r) => r.productId === b.product.id)).toEqual([
      { productId: b.product.id, repo: "app", landed: 2, conflict: 0, failed: 1, landToLandedMs: 8 * M, landToLandedP90Ms: 9.6 * M, queueMs: 3 * M, queueP90Ms: 4.6 * M, runMs: 6 * M, runP90Ms: 6.8 * M },
      { productId: b.product.id, repo: "web", landed: 1, conflict: 0, failed: 0, landToLandedMs: 4 * M, landToLandedP90Ms: 4 * M, queueMs: 2 * M, queueP90Ms: 2 * M, runMs: 2 * M, runP90Ms: 2 * M },
    ]);
    expect(day!.filter((r) => r.productId === other.id)).toHaveLength(1);
    // Before the record began there is no figure.
    expect(await landingsByRepoIn(b.store, [dayOf(1)], { productIds: [b.product.id] })).toEqual([null]);
  });

  it("times a landing through a pull request to its push to GitHub, not to its merge there (AFK-10415)", async () => {
    const b = await board();
    const t = await b.todo();
    // Asked at noon, started a minute later, pushed to GitHub 4 minutes after that; merged there a day on, which ended the row.
    const id = await b.landing("landed", at(22), { sessionId: t.sessionId, queuedMs: 1 * M, ranMs: 24 * H });
    // Written as jsonb's text, with the space Postgres leaves after each key, as a reply appended after the merge leaves it.
    await b.conn.db.prepare("UPDATE landings SET result = (?::jsonb)::text WHERE id = ?").run(JSON.stringify({ pullRequest: { number: 7, head: "h", base: "b", commits: [], pushedAt: at(22, 5 * M).toISOString() } }), id);
    // One on the lander, 6 minutes from land to landed, beside it.
    await b.landing("landed", at(23), { sessionId: t.sessionId, queuedMs: 1 * M, ranMs: 5 * M });
    const [day] = await landingsByRepoIn(b.store, [dayOf(23)], { productIds: [b.product.id] });
    expect(day).toEqual([expect.objectContaining({ repo: "app", landed: 2, landToLandedMs: 5.5 * M, runMs: 4.5 * M })]);
    const [both] = await landingsIn(b.store, [dayOf(23)], { productIds: [b.product.id] });
    expect(both!.landToLanded!.median).toBe(5.5 * M);
  });
});

describe("each repo's lane (AFK-2434)", () => {
  it("counts busy hours, those whose landings asked times the median hold pass an hour, and the peak, in one statement", async () => {
    const b = await board();
    const t = await b.todo();
    // Hour one asks 9 landings, each holding the lane 7 minutes at the median: 63 minutes, over. Hour two asks 2: not.
    for (let i = 0; i < 9; i++) await b.landing("landed", at(23, i * M), { sessionId: t.sessionId, queuedMs: M, ranMs: 7 * M });
    await b.landing("failed", at(23, H + 5 * M), { sessionId: t.sessionId, queuedMs: M, ranMs: 7 * M });
    await b.landing("landed", at(23, H + 10 * M), { sessionId: t.sessionId, queuedMs: M, ranMs: 7 * M });
    // The store's own landing, which no session made, counts nowhere.
    await b.landing("landed", at(23, 3 * H), { sessionId: null, queuedMs: M, ranMs: 7 * M });
    const counted = await countStatements(() => laneIn(b.store, dayOf(23), [b.product.id]));
    expect(counted.count).toBe(1);
    expect(counted.value).toEqual([{ productId: b.product.id, repo: "app", busyHours: 2, over: 1, peak: 9, holdMs: 7 * M }]);
    expect(await laneIn(b.store, dayOf(1), [b.product.id])).toEqual([]);
  });
});

describe("each repo's lander, as the Roadmap's schedule reads it (AFK-2471)", () => {
  it("gives landings per todo, a landing's mean time over the last 100 and the median restart, in one statement", async () => {
    const b = await board();
    const sql = (text: string, ...args: unknown[]) => b.conn.db.prepare(text).run(...args);
    const to = at(25);
    // Two todos done in the 14 days with a Do, and one done with none, which isn't counted.
    const t = await b.todo({ start: at(20), closed: at(22) });
    await b.todo({ start: at(20), closed: at(23) });
    const bare = await b.store.createTodo(b.product.id, "No Do", BY_HUMAN);
    await b.store.setTodoState(BY_PLATFORM, bare.id, "closed", "done");
    await sql("UPDATE todos SET closed_at = ? WHERE id = ?", at(23).toISOString(), bare.id);
    // app: three landings that started after 10 minutes queued, running 4, 6 and 11 minutes, one restarting 2 minutes after it landed.
    await b.landing("landed", at(22), { sessionId: t.sessionId, ranMs: 4 * M });
    const restarted = await b.landing("landed", at(22, H), { sessionId: t.sessionId, ranMs: 6 * M });
    await b.landing("failed", at(22, 2 * H), { sessionId: t.sessionId, ranMs: 11 * M });
    await sql("UPDATE landings SET result = ? WHERE id = ?", JSON.stringify({ restart: { state: "restarted", endedAt: new Date(at(22, H + 18 * M)).toISOString() } }), restarted);
    // web: one that never started, and one the store made, neither counted.
    await b.landing("conflict", at(22), { sessionId: t.sessionId, repo: "web", queuedMs: null });
    await b.landing("landed", at(22), { sessionId: null, repo: "web" });

    const counted = await countStatements(() => landersOf(b.store, [b.product.id], to.toISOString()));
    expect(counted.count).toBe(1);
    expect(counted.value.get(b.product.id)).toEqual([{ productId: b.product.id, repo: "app", perTodo: 1.5, landingMs: 7 * M, restartMs: 2 * M }]);
    // Before any of it, nothing lands.
    expect((await landersOf(b.store, [b.product.id], at(21).toISOString())).get(b.product.id)).toBeUndefined();
  });
});
