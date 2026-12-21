import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { addWeeks, midnightOn, weekStart } from "./board-calendar";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";
import { countStatements } from "./store/connection";
import { SPEED_PARTS } from "./domain/chrome-status";
import { type CheckRunState } from "./domain/check-runs";
import { BY_HUMAN, type LandingState, BY_PLATFORM } from "./domain/todos";
import { lineSpeed, partsIn, startToCloseMs, type Window } from "./line-speed";
import { buildMetricsScreen, median } from "./metrics-screen";
import { forgetMetricsKept, hourAfter } from "./metrics-kept";
import { buildSpeed } from "./metrics-speed";
import type { SpeedReads } from "./metrics-screen-types";

// Each test builds a store of its own, whose DDL takes a while under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Metrics' Speed (AFK-2373) over a fixture board. "Now" is Thursday 22 Oct
 * 2026 at 15:00 London, so the week shown runs from Monday 19 Oct, Monday to
 * Wednesday are finished days, Thursday is today, and Friday to Sunday are
 * still to come. Days are the board's, London's (AFK-2761), whatever zone
 * the suite runs in.
 */
const M = 60_000;
const at = (day: number, hour = 12) => new Date(midnightOn(2026, 10, day, "Europe/London").getTime() + hour * 60 * M);
const NOW = at(22, 15).getTime();
const MONDAY = at(19, 0);
const MONDAYS = Array.from({ length: 6 }, (_, i) => addWeeks(MONDAY, i - 5));

afterEach(() => forgetMetricsKept());

async function board() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
  const product = await store.createProduct(`Speed ${randomUUID()}`);

  /** A todo whose Do started `workedMs` before `closed`, closed done then, with one landing that landed. */
  const done = async (closed: Date, workedMs: number, landing: LandingState = "landed") => {
    const t = await store.createTodo(product.id, `Todo ${randomUUID().slice(0, 6)}`, BY_HUMAN);
    const session = await store.createSession("todo", t.id, "a Do", "do");
    await sql("UPDATE sessions SET created_at = ? WHERE id = ?", new Date(closed.getTime() - workedMs).toISOString(), session.id);
    await store.setTodoState(BY_PLATFORM, t.id, "closed", "done");
    await sql("UPDATE todos SET closed_at = ? WHERE id = ?", closed.toISOString(), t.id);
    const landingId = randomUUID();
    const created = new Date(closed.getTime() - 30 * M);
    await sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, ?, 'b', 'abc', ?, ?, ?, ?)`,
      landingId,
      product.id,
      session.id,
      t.ref,
      landing,
      created.toISOString(),
      new Date(created.getTime() + 10 * M).toISOString(),
      new Date(created.getTime() + 20 * M).toISOString(),
    );
    return { todo: t, landingId, started: new Date(created.getTime() + 10 * M) };
  };

  const check = (landingId: string, name: string, state: CheckRunState, started: Date, ms: number, output = "") =>
    sql(
      `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at)
       VALUES (?, ?, 'app', ?, ?, 'land', 'abc', ?, ?, ?, ?)`,
      randomUUID(),
      product.id,
      landingId,
      name,
      state,
      output,
      started.toISOString(),
      new Date(started.getTime() + ms).toISOString(),
    );

  /** The store's reads, each window a line-speed read is asked logged. */
  const asked: { read: string; windows: string[]; recent?: boolean }[] = [];
  /** The todos each `doEventsOfTodos` read was asked for. */
  const todosAsked: string[][] = [];
  const logged = <K extends keyof SpeedReads>(read: K): SpeedReads[K] =>
    (async (...args: unknown[]) => {
      const first = args[0];
      if (read.endsWith("Windows") && Array.isArray(first)) {
        const recent = (args[2] as { recent?: boolean } | undefined)?.recent;
        asked.push({ read, windows: (first as { from: string; to: string }[]).map((w) => `${w.from}/${w.to}`), ...(recent ? { recent } : {}) });
      } else if (Array.isArray(first)) asked.push({ read, windows: [] });
      if (read === "doEventsOfTodos") todosAsked.push((first as { id: string }[]).map((t) => t.id));
      return await (store[read] as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as SpeedReads[K];
  const reads: SpeedReads = {
    landingWindows: logged("landingWindows"),
    firstTimeWindows: logged("firstTimeWindows"),
    checkRunWindows: logged("checkRunWindows"),
    startToCloseWindows: logged("startToCloseWindows"),
    landedWindow: logged("landedWindow"),
    partTodoWindows: logged("partTodoWindows"),
    doEventsOfTodos: logged("doEventsOfTodos"),
    partVerifications: logged("partVerifications"),
    partLandings: logged("partLandings"),
    installWindows: logged("installWindows"),
    productsByIds: logged("productsByIds"),
    landingRunsFrom: logged("landingRunsFrom"),
  };
  return { store, sql, product, done, check, reads, asked, todosAsked };
}

const speedOf = (b: Awaited<ReturnType<typeof board>>, now = NOW) =>
  buildSpeed(b.reads, { mondays: MONDAYS, current: MONDAY, productIds: [b.product.id], productName: "Widget", now });

const iso = (d: Date) => d.toISOString();
const span = (w: Window) => `${iso(w.from as Date)}/${iso(w.to as Date)}`;
const TODAY = span({ from: at(22, 0), to: at(23, 0) });
const RUNNING_WEEK = span({ from: MONDAY, to: addWeeks(MONDAY, 1) });

describe("a sharded check on Speed (AFK-4129)", () => {
  it("counts a landing's shards as one run, at the slowest shard: the Slowest check tile, the Slowest check column and Checks by day", async () => {
    const b = await board();
    const a = await b.done(at(20, 11), 2 * 60 * M);
    // Three shards of one run, of 4, 7 and 6 min: one run of 7 min, never three of a 6-min median.
    for (const [n, ms] of [[1, 4 * M], [2, 7 * M], [3, 6 * M]] as const) {
      await b.check(a.landingId, "suite", "passed", a.started, ms, "Test Files  180 passed (180)");
      await b.sql("UPDATE check_runs SET shard = ?, shards = 3 WHERE landing_id = ? AND shard IS NULL", n, a.landingId);
    }
    const speed = await speedOf(b);
    expect(speed.weeks[5].slowestCheck).toMatchObject({ name: "suite", medianMs: 7 * M, passed: 1 });
    expect(speed.days[1].slowestCheck).toMatchObject({ name: "suite", medianMs: 7 * M });
    expect(speed.checks).toHaveLength(1);
    expect(speed.checks[0]).toMatchObject({ name: "suite", runs: 1, lost: 0 });
    expect(speed.checks[0].days).toEqual([null, 7 * M, null, null, null, null, null]);
    expect(speed.checks[0].testFiles).toEqual([null, 540, null, null, null, null, null]);
  });
});

describe("selected runs on Speed (AFK-11880)", () => {
  it("counts the files line from whole runs alone, and times the suite, its tile and its column as its landings ran", async () => {
    const b = await board();
    const a = await b.done(at(20, 11), 2 * 60 * M);
    await b.check(a.landingId, "suite", "passed", a.started, 8 * M, "Test Files  1988 passed (1988)");
    // Two later runs said they ran only what their change reaches: their count is no shrinking suite.
    for (const k of [1, 2]) {
      await b.check(a.landingId, "suite", "passed", new Date(a.started.getTime() + k * 60 * M), 2 * M, "Test Files  120 passed (120)");
      await b.sql("UPDATE check_runs SET selected_files = 120, all_files = 1988 WHERE landing_id = ? AND ended_at = ?", a.landingId, new Date(a.started.getTime() + k * 60 * M + 2 * M).toISOString());
    }
    const speed = await speedOf(b);
    expect(speed.checks[0]).toMatchObject({ testFiles: [null, 1988, null, null, null, null, null], days: [null, 2 * M, null, null, null, null, null], weekMs: 2 * M });
    expect(speed.weeks[5].slowestCheck).toMatchObject({ name: "suite", medianMs: 2 * M, passed: 3 });
  });
});

describe("Speed's figures, by week and by day", () => {
  it("lays out the module's figures for six weeks and the week's days, with today so far and the days to come empty", async () => {
    const b = await speedBoard();
    const speed = await speedOf(b);
    expect(speed.weeks.map((w) => w.monday)).toEqual(["2026-09-14", "2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19"]);
    // Before 11 Oct the lander kept no record: a stub, never a zero.
    expect(speed.weeks[0]).toMatchObject({ recorded: false, landToLandedMs: null, slowestCheck: null });
    expect(speed.weeks[5]).toMatchObject({ current: true, recorded: true, done: 3, landed: 2, failed: 1, landToLandedMs: 20 * M });
    expect(speed.weeks[5].firstTime).toEqual({ todos: 3, first: 2 });
    expect(speed.weeks[5].startToCloseMs).toBe(2 * 60 * M);
    expect(speed.days.map((d) => [d.date, d.today, d.future, d.done])).toEqual([
      ["2026-10-19", false, false, 0],
      ["2026-10-20", false, false, 2],
      ["2026-10-21", false, false, 0],
      ["2026-10-22", true, false, 1],
      ["2026-10-23", false, true, 0],
      ["2026-10-24", false, true, 0],
      ["2026-10-25", false, true, 0],
    ]);
    expect(speed.days[1]).toMatchObject({ landed: 2, slowestCheck: { name: "suite", repo: "app", medianMs: 8 * M } });
    expect(speed.days[3]).toMatchObject({ failed: 1, landed: 0 });
    // The parts, in the screen's order, over the week's three todos.
    expect(speed.parts.todos).toBe(3);
    expect(speed.parts.rows.map((r) => r.part)).toEqual([...SPEED_PARTS]);
    expect(speed.parts.rows.find((r) => r.part === "landing")).toMatchObject({ todos: 3, medianMs: 10 * M });
    // The suite day by day, with its test files and its lost run.
    expect(speed.checks).toHaveLength(1);
    expect(speed.checks[0]).toMatchObject({ product: "Widget", repo: "app", name: "suite", runs: 3, lost: 1 });
    expect(speed.checks[0].days).toEqual([null, 8 * M, null, null, null, null, null]);
    expect(speed.checks[0].testFiles).toEqual([null, 553, null, null, null, null, null]);
  });
});

describe("keeping Speed's finished weeks and days (AFK-2373)", () => {
  it("doesn't read a finished week or day again, reads the running week and today afresh, and matches an uncached read", async () => {
    const b = await speedBoard();
    const first = await speedOf(b);
    expect(b.asked.some((a) => a.read === "landingWindows" && a.windows.includes(span({ from: MONDAYS[4], to: MONDAY })))).toBe(true);

    b.asked.length = 0;
    const second = await speedOf(b);
    expect(second).toEqual(first);
    // Only the running week and today, never a finished week, a finished day or a day to come.
    const windows = new Set(b.asked.filter((a) => a.read !== "checkRunWindows").flatMap((a) => a.windows));
    expect([...windows].sort()).toEqual([RUNNING_WEEK, TODAY].sort());
    // The checks judge only the runs of the hour now running, once for both windows: today's finished hours are kept (AFK-8511, AFK-12250).
    expect(b.asked.filter((a) => a.read === "checkRunWindows").map((a) => a.windows)).toEqual([[`${hourAfter(iso(at(22, 0)), NOW)}/infinity`]]);
    // Where the time went lists only today's todos, and reads no todo's events again.
    expect(b.asked.filter((a) => a.read === "partTodoWindows").map((a) => a.windows)).toEqual([[TODAY]]);
    expect(b.asked.filter((a) => a.read === "doEventsOfTodos")).toEqual([]);

    // Today and the running week are read afresh: a todo closed since shows.
    await b.done(at(22, 14), 30 * M);
    const third = await speedOf(b);
    expect(third.days[3].done).toBe(2);
    expect(third.weeks[5].done).toBe(4);
    expect(third.parts.todos).toBe(4);

    // And the kept figures are what an uncached read works out.
    forgetMetricsKept();
    expect(await speedOf(b)).toEqual(third);
    const [week] = await partsIn(b.store, [{ from: MONDAY, to: addWeeks(MONDAY, 1) }], { productIds: [b.product.id] });
    expect(third.parts.todos).toBe(week.todos);
    for (const r of third.parts.rows) expect(r.medianMs).toBe(week.parts[r.part].spread?.median ?? null);
  });

  it("keeps a past week whole: a second read asks the store nothing", async () => {
    const b = await speedBoard();
    const past = (now: number) =>
      buildSpeed(b.reads, { mondays: MONDAYS.map((m) => addWeeks(m, -1)), current: MONDAY, productIds: [b.product.id], productName: "Widget", now });
    const first = await past(NOW);
    b.asked.length = 0;
    expect(await past(NOW)).toEqual(first);
    expect(b.asked).toEqual([]);
  });
});

describe("Speed reads only today live (AFK-8511)", () => {
  const plain = (b: Awaited<ReturnType<typeof board>>, now: number) =>
    lineSpeed(b.store, [{ from: MONDAY, to: addWeeks(MONDAY, 1) }, ...Array.from({ length: 7 }, (_, i) => ({ from: at(19 + i, 0), to: at(20 + i, 0) }))], { productIds: [b.product.id] }).then((ws) =>
      ws.map((w, i) => (i > 0 && at(19 + i - 1, 0).getTime() > now ? null : w.checks)),
    );
  const checksOfSpeed = (speed: Awaited<ReturnType<typeof speedOf>>) => [speed.weeks[5].slowestCheck, ...speed.days.map((d) => d.slowestCheck)];

  it("works the running week's check figures out of the finished days' kept runs and today's, as an unsplit read does, across a day's turn", async () => {
    const b = await speedBoard();
    const today = await b.done(at(22, 14), 30 * M);
    await b.check(today.landingId, "suite", "passed", today.started, 11 * M, "Test Files  553 passed (553)");
    const thursday = await speedOf(b);
    const unsplit = await plain(b, NOW);
    expect(thursday.weeks[5].slowestCheck).toEqual({ productId: b.product.id, repo: "app", name: "suite", medianMs: unsplit[0]!.slowest!.medianMs, passed: unsplit[0]!.slowest!.passed });
    expect(thursday.checks[0].days).toEqual([null, 8 * M, null, 11 * M, null, null, null]);
    // Friday: Thursday is finished, and a run ended today is judged live.
    const friday = at(23, 15).getTime();
    const fri = await b.done(at(23, 13), 30 * M);
    await b.check(fri.landingId, "suite", "passed", fri.started, 5 * M, "Test Files  560 passed (560)");
    b.asked.length = 0;
    const split = await speedOf(b, friday);
    forgetMetricsKept();
    const fresh = await speedOf(b, friday);
    expect(split).toEqual(fresh);
    expect(checksOfSpeed(split).filter(Boolean).length).toBeGreaterThan(0);
    expect(split.checks[0].testFiles).toEqual([null, 553, null, 553, 560, null, null]);
  });

  it("judges a run that ended in one of today's finished hours once, and only the hour now running on each look (AFK-12250)", async () => {
    const b = await speedBoard();
    // At 15:00 the hour before is still read live for a minute (`HOUR_GRACE_MS`): every hour from midnight to 14:00 is kept.
    await speedOf(b);
    // A run ends at 15:29, and the look comes at 16:06.
    const later = await b.done(at(22, 15.75), 30 * M);
    await b.check(later.landingId, "suite", "passed", later.started, 4 * M, "Test Files  554 passed (554)");
    const now = at(22, 16.1).getTime();
    b.asked.length = 0;
    const split = await speedOf(b, now);
    // The hours that finished since are read once each, and the hour now running live.
    const runs = () => b.asked.filter((a) => a.read === "checkRunWindows").map((a) => a.windows);
    expect(runs()).toEqual([[`${iso(at(22, 14))}/${iso(at(22, 15))}`], [`${iso(at(22, 15))}/${iso(at(22, 16))}`], [`${iso(at(22, 16))}/infinity`]]);
    // Today's hours, kept and live, are read through the index on a run's end (AFK-8894).
    expect(b.asked.filter((a) => a.read === "checkRunWindows").every((a) => a.recent)).toBe(true);
    expect(split.checks[0].days[3]).toBe(4 * M);
    b.asked.length = 0;
    expect(await speedOf(b, now)).toEqual(split);
    expect(runs()).toEqual([[`${iso(at(22, 16))}/infinity`]]);
    // And what the kept hours work out is what an uncached read works out.
    forgetMetricsKept();
    expect(await speedOf(b, now)).toEqual(split);
  });

  it("keeps an hour only once a run stamped inside it can no longer commit late into it (AFK-12250)", async () => {
    const b = await speedBoard();
    // At 16:00:30 the hour 15:00 to 16:00 is still read live (`HOUR_GRACE_MS`), never kept.
    const early = at(22, 16).getTime() + 30_000;
    await speedOf(b, early);
    // A run stamped 15:59:59 commits after that look.
    const late = await b.done(at(22, 16.3), 30 * M);
    await b.check(late.landingId, "suite", "passed", new Date(at(22, 16).getTime() - 3 * M - 1_000), 3 * M, "Test Files  555 passed (555)");
    const now = at(22, 16).getTime() + 2 * M;
    b.asked.length = 0;
    const split = await speedOf(b, now);
    expect(b.asked.filter((a) => a.read === "checkRunWindows").map((a) => a.windows)).toEqual([[`${iso(at(22, 15))}/${iso(at(22, 16))}`], [`${iso(at(22, 16))}/infinity`]]);
    expect(split.checks[0].days[3]).toBe(3 * M);
    forgetMetricsKept();
    expect(await speedOf(b, now)).toEqual(split);
  });

  it("keeps no hour a running landing's run can still be written into, as a shared pod's member is once the pod ends (AFK-12250)", async () => {
    const b = await speedBoard();
    // A landing's pod starts at 15:50; its first member ends at 15:56:59, and its row is written only once the pod ends, at 16:04.
    const pod = await b.done(at(22, 16.5), 30 * M, "running");
    const run = randomUUID();
    await b.sql(
      `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at)
       VALUES (?, ?, 'app', ?, 'suite', 'land', 'abc', 'running', '', ?)`,
      run, b.product.id, pod.landingId, iso(at(22, 15 + 50 / 60)),
    );
    await speedOf(b, at(22, 15).getTime());
    // A look at 16:02 keeps no hour from 15:00, where the run started, and reads from there live.
    b.asked.length = 0;
    await speedOf(b, at(22, 16).getTime() + 2 * M);
    expect(b.asked.filter((a) => a.read === "checkRunWindows").map((a) => a.windows)).toEqual([[`${iso(at(22, 14))}/${iso(at(22, 15))}`], [`${iso(at(22, 15))}/infinity`]]);
    await b.sql("UPDATE check_runs SET state = 'passed', output = 'Test Files  556 passed (556)', ended_at = ? WHERE id = ?", new Date(at(22, 16).getTime() - 3 * M - 1_000).toISOString(), run);
    await b.sql("UPDATE landings SET state = 'landed' WHERE id = ?", pod.landingId);
    // Once the landing has ended, a look at 16:10 counts the run, as an uncached read does.
    const now = at(22, 16).getTime() + 10 * M;
    const split = await speedOf(b, now);
    expect(split.checks[0].days[3]).toBe(6 * M + 59_000);
    forgetMetricsKept();
    expect(await speedOf(b, now)).toEqual(split);
  });

  it("reads the part before today afresh while a run a landing still runs started before midnight (AFK-12250)", async () => {
    const b = await speedBoard();
    await speedOf(b, at(22, 0).getTime() + 2 * M);
    const pod = await b.done(at(22, 1), 30 * M, "running");
    const run = randomUUID();
    await b.sql(
      `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at)
       VALUES (?, ?, 'app', ?, 'suite', 'land', 'abc', 'passed', 'Test Files  556 passed (556)', ?, ?)`,
      run, b.product.id, pod.landingId, iso(new Date(at(22, 0).getTime() - 10 * M)), iso(new Date(at(22, 0).getTime() - 2 * M)),
    );
    // Written at 00:05 with an end at 23:58, after a look at 00:02 that would have kept the day before.
    const now = at(22, 0).getTime() + 6 * M;
    b.asked.length = 0;
    const split = await speedOf(b, now);
    // The part before today is read by the scan, and only today's through the index on a run's end (AFK-8894).
    const runs = b.asked.filter((a) => a.read === "checkRunWindows");
    expect(runs.filter((a) => a.windows[0] < iso(at(22, 0))).map((a) => a.recent)).toEqual([undefined, undefined, undefined]);
    expect(runs.filter((a) => a.windows[0] >= iso(at(22, 0))).map((a) => a.recent)).toEqual([true]);
    forgetMetricsKept();
    expect(await speedOf(b, now)).toEqual(split);
    await b.sql("UPDATE landings SET state = 'landed' WHERE id = ?", pod.landingId);
  });

  it("keeps today's todos' parts by todo, reading only a todo closed since the last look", async () => {
    const b = await speedBoard();
    await speedOf(b);
    const later = await b.done(at(22, 14), 30 * M);
    b.asked.length = 0;
    const next = await speedOf(b, at(22, 15).getTime() + 30 * M);
    expect(next.parts.todos).toBe(4);
    const events = b.asked.filter((a) => a.read === "doEventsOfTodos");
    expect(events).toHaveLength(1);
    expect(b.todosAsked.at(-1)).toEqual([later.todo.id]);
    forgetMetricsKept();
    expect((await speedOf(b, at(22, 15).getTime() + 30 * M)).parts).toEqual(next.parts);
  });
});

describe("Metrics' payload with Speed in it (2.5)", () => {
  it("still answers flow.weeks[].workingMs, now by the module's Start to close, beside speed", async () => {
    const b = await speedBoard();
    const screen = await buildMetricsScreen(
      { ...b.store, hrefs: { todo: (productId, ref) => `/p/${productId}/t/${ref}` } },
      { now: new Date(NOW).toISOString(), scope: { kind: "product", name: "Widget", productIds: [b.product.id] } },
    );
    const week = screen.flow.weeks[5];
    expect(Object.keys(week)).toEqual(expect.arrayContaining(["leadMs", "waitingMs", "workingMs"]));
    // Two hours, three hours and one hour of work: the median is two hours, as Speed's Start to close says.
    expect(week.workingMs).toBe(median([1, 2, 3].map((h) => startToCloseMs(iso(new Date(0)), iso(new Date(h * 60 * M))))));
    expect(week.workingMs).toBe(screen.speed.weeks[5].startToCloseMs);
    expect(screen.speed.days).toHaveLength(7);
  });
});

/**
 * Three todos done in the running week: two on Tuesday that landed at
 * their first try, after two and three hours, and one today whose landing
 * failed, after an hour. The suite passed twice on Tuesday and was lost
 * once, to a killed worker.
 */
async function speedBoard() {
  const b = await board();
  const a = await b.done(at(20, 11), 2 * 60 * M);
  const c = await b.done(at(20, 13), 3 * 60 * M);
  await b.done(at(22, 13), 60 * M, "failed");
  await b.check(a.landingId, "suite", "passed", a.started, 7 * M, "Test Files  553 passed (553)");
  await b.check(c.landingId, "suite", "passed", c.started, 9 * M, "Test Files  553 passed (553)");
  await b.check(c.landingId, "suite", "failed", new Date(c.started.getTime() - M), 30 * 1000, "Worker exited unexpectedly");
  return b;
}

describe("the recent read of check runs (AFK-8894)", () => {
  it("answers the scan's rows for the same windows, through the index on a run's end", async () => {
    const b = await speedBoard();
    const late = await b.done(at(22, 16.3), 30 * M);
    await b.check(late.landingId, "suite", "passed", new Date(at(22, 16).getTime() - 3 * M), 3 * M, "Test Files  555 passed (555)");
    const scope = { productIds: [b.product.id] };
    const windows = [
      { from: iso(at(20, 0)), to: iso(at(21, 0)) },
      { from: iso(at(22, 15)), to: "infinity" },
      { from: iso(at(20, 11)), to: iso(at(22, 16)) },
      { from: iso(at(22, 16)), to: "infinity" },
    ];
    const scanned = await b.store.checkRunWindows(windows, scope);
    expect(new Set(scanned.map((r) => r.i))).toEqual(new Set([0, 1, 2, 3]));
    expect(await b.store.checkRunWindows(windows, scope, { recent: true })).toEqual(scanned);
    for (const [i, w] of windows.entries()) {
      expect(await b.store.checkRunWindows([w], scope, { recent: true })).toEqual(scanned.filter((r) => r.i === i).map((r) => ({ ...r, i: 0 })));
    }
  });
});

describe("a count tells the clock's parts of Speed apart (AFK-12786)", () => {
  type Board = Awaited<ReturnType<typeof board>>;
  /** Speed for the week `now` is in, as Metrics reads it at `now`. */
  const speedAt = (b: Board, now: number, reads = b.reads) => {
    const monday = weekStart(new Date(now));
    return buildSpeed(reads, { mondays: Array.from({ length: 6 }, (_, i) => addWeeks(monday, i - 5)), current: monday, productIds: [b.product.id], productName: "Widget", now });
  };
  /** What a counted look at `now` makes less what the clock set, after an uncounted one, as a budget's warm call comes before its measure. */
  const unclocked = async (b: Board, now: Date, reads = b.reads) => {
    await speedAt(b, now.getTime(), reads);
    const { count, clocked } = await countStatements(() => speedAt(b, now.getTime(), reads));
    return count - clocked;
  };

  it("counts a look before midnight, its todos all today's, as one after it, with todos either side or only before today", async () => {
    const b = await board();
    // Tuesday evening: the running week's todos are all today's.
    await b.done(at(20, 22), 60 * M);
    await b.done(at(20, 23), 60 * M);
    const tuesday = await unclocked(b, at(20, 23.5));
    // Just past midnight: Tuesday's todos are a finished day's, and none is today's yet.
    expect(await unclocked(b, at(21, 0.25))).toBe(tuesday);
    // Then one closes today: todos either side of midnight.
    await b.done(at(21, 0.5), 60 * M);
    expect(await unclocked(b, at(21, 0.75))).toBe(tuesday);
  });

  it("counts a Sunday's look as a Monday's, whose week holds no todo yet, and as one with Monday's todos", async () => {
    const b = await board();
    await b.done(at(25, 22), 60 * M);
    await b.done(at(25, 23), 60 * M);
    const sunday = await unclocked(b, at(25, 23.5));
    // Sunday's todos are the week before's now, so the running week holds none.
    expect(await unclocked(b, at(26, 0.25))).toBe(sunday);
    await b.done(at(26, 0.5), 60 * M);
    expect(await unclocked(b, at(26, 0.75))).toBe(sunday);
    // And Tuesday's look, with a part before today again.
    await b.done(at(27, 9), 60 * M);
    expect(await unclocked(b, at(27, 10))).toBe(sunday);
  });

  it("counts a look on the last of a month as one on the first of the next, which splits nothing more than a midnight", async () => {
    const b = await board();
    await b.done(at(31, 22), 60 * M);
    const saturday = await unclocked(b, at(31, 23.5));
    await b.done(at(32, 0.25), 60 * M);
    expect(await unclocked(b, at(32, 0.5))).toBe(saturday);
  });

  it("still counts a statement a todo made inside partsOfTodos, on either side of midnight", async () => {
    const b = await board();
    // A read of each todo's events one by one, as a loop over the board would.
    const looped: SpeedReads = {
      ...b.reads,
      doEventsOfTodos: async (todos) => {
        for (const t of todos) await b.store.doEventsOfTodos([t]);
        return await b.store.doEventsOfTodos(todos);
      },
    };
    await b.done(at(20, 22), 60 * M);
    const one = await unclocked(b, at(20, 23.5), looped);
    await b.done(at(20, 23), 60 * M);
    expect(await unclocked(b, at(20, 23.75), looped)).toBe(one + 1);
    // Past midnight, Tuesday's two read in the part before today, and a todo of today's makes three.
    await b.done(at(21, 0.25), 60 * M);
    expect(await unclocked(b, at(21, 0.5), looped)).toBe(one + 2);
  });
});
