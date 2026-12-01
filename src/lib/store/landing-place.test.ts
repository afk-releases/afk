import { BY_PLATFORM } from "../domain/todos";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";
import { MIGRATIONS_DIR } from "./migration-files";

/*
 * AFK-5118: a landing asked again on the same branch after it ended in a
 * conflict keeps the place of the ask it follows, wherever the queue is read,
 * across repeated conflicts; a new branch, or a re-ask after any other end,
 * joins the back; an incident's landing still goes first. The landing
 * figures count a run of asks once (Verification standard rule 2.39).
 */

async function world(name: string) {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const product = await store.createProduct(`${name} ${Math.random().toString(36).slice(2)}`);
  await store.createProductRepo(product.id, "app");
  const ask = (ref: string, branch = "b", request: Record<string, unknown> | null = null) =>
    store.createLanding({ productId: product.id, repoName: "app", sessionId: "s", ref, branch, headSha: "a", request });
  const board = async () => (await store.landingsForBoard([])).filter((l) => l.productId === product.id && l.state === "queued").map((l) => l.ref);
  const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
  return { conn, store, product, ask, board, sql };
}

describe("a re-ask's place in its repo's queue", () => {
  it("takes the place of the ask that conflicted, behind those asked before it and ahead of those asked after, across repeated conflicts", async () => {
    const { store, ask, board } = await world("re-ask place");
    const running = await ask("T-0");
    await store.updateLanding(running.id, { state: "running", step: "rebasing" });
    const one = await ask("T-1");
    const two = await ask("T-2");
    const three = await ask("T-3");
    expect(await board()).toEqual(["T-1", "T-2", "T-3"]);

    // The second conflicts while queued, and is asked again after the third.
    await store.updateLanding(two.id, { state: "conflict" });
    const again = await ask("T-2");
    expect(again.askedAt).toBe(two.askedAt);
    expect(again.createdAt > three.createdAt || again.createdAt === three.createdAt).toBe(true);
    expect(await board()).toEqual(["T-1", "T-2", "T-3"]);
    expect(await Promise.all([one, again, three].map((l) => store.landingsAhead(l)))).toEqual([1, 2, 3]);
    expect((await store.repoQueue(one.productId, "app")).map((l) => l.id)).toEqual([running.id, one.id, again.id, three.id]);

    // It conflicts again, and keeps the place a second time.
    await store.updateLanding(again.id, { state: "conflict" });
    const thrice = await ask("T-2");
    expect(thrice.askedAt).toBe(two.askedAt);
    expect(await board()).toEqual(["T-1", "T-2", "T-3"]);
    expect(await store.landingsAhead(thrice)).toBe(2);
  });

  it("puts a new branch, a re-ask after a failed check, and one after a failure between two conflicts at the back", async () => {
    const { store, ask, board } = await world("re-ask back");
    const first = await ask("T-1");
    await ask("T-2");
    // A new branch of the same todo is a new change.
    await store.updateLanding(first.id, { state: "conflict" });
    const other = await ask("T-1", "other");
    expect(other.askedAt).toBe(other.createdAt);
    expect(await board()).toEqual(["T-2", "T-1"]);

    // A re-ask after its change failed a check starts afresh.
    await store.updateLanding(other.id, { state: "failed" });
    const afterFail = await ask("T-1", "other");
    expect(afterFail.askedAt).toBe(afterFail.createdAt);
    expect(await board()).toEqual(["T-2", "T-1"]);

    // The newest earlier row decides: a failure after a conflict gives the place back.
    const c = await ask("T-3", "c");
    await store.updateLanding(c.id, { state: "conflict" });
    const f = await ask("T-3", "c");
    expect(f.askedAt).toBe(c.askedAt);
    await store.updateLanding(f.id, { state: "failed" });
    const fresh = await ask("T-3", "c");
    expect(fresh.askedAt).toBe(fresh.createdAt);
    expect(await board()).toEqual(["T-2", "T-1", "T-3"]);
  });

  it("still takes an incident's landing first, by its mark, ahead of a re-ask's kept place", async () => {
    const { store, product, ask, board, sql } = await world("re-ask incident");
    const todo = await store.createTodo(product.id, "The fix", { creator: "human" });
    const early = await ask("T-1");
    await ask("T-2");
    const fix = await ask(todo.ref);
    await store.updateLanding(early.id, { state: "conflict" });
    const again = await ask("T-1");
    await store.setTodoIncident(BY_PLATFORM, todo.id, "prd is down");
    await sql("UPDATE todos SET incident_at = ? WHERE id = ?", "2026-11-04T22:45:00.000Z", todo.id);
    expect(await board()).toEqual([todo.ref, "T-1", "T-2"]);
    expect(await store.landingsAhead(fix)).toBe(0);
    expect(await store.landingsAhead(again)).toBe(1);
  });
});

/*
 * AFK-8433: the tech lead's fix for a check red on main, marked by `land`'s
 * `fixes` and kept in its request, is taken ahead of every queued landing,
 * an incident's included, wherever the queue is read; landings that fix
 * nothing keep their order behind it, and one already running stays first.
 */
describe("a red check's fix in its repo's queue", () => {
  it("is taken before the landings asked ahead of it, and an incident's behind it counts one", async () => {
    const { store, product, ask, board, sql } = await world("red fix");
    const running = await ask("T-0");
    await store.updateLanding(running.id, { state: "running", step: "checking" });
    const incident = await store.createTodo(product.id, "Prod is down", { creator: "human" });
    const one = await ask("T-1");
    const two = await ask("T-2");
    const urgent = await ask(incident.ref);
    await store.setTodoIncident(BY_PLATFORM, incident.id, "prd is down");
    await sql("UPDATE todos SET incident_at = ? WHERE id = ?", "2026-11-19T03:00:00.000Z", incident.id);
    const fix = await ask("AFK-8426", "charts-root", { todoRef: null, fixes: "charts" });

    expect(await board()).toEqual(["AFK-8426", incident.ref, "T-1", "T-2"]);
    expect((await store.repoQueue(product.id, "app")).map((l) => l.id)).toEqual([running.id, fix.id, urgent.id, one.id, two.id]);
    // The running landing is never passed: it alone is ahead of the fix.
    expect(await store.landingsAhead(fix)).toBe(1);
    expect(await Promise.all([urgent, one, two].map((l) => store.landingsAhead(l)))).toEqual([2, 3, 4]);
  });

  it("leaves landings that fix nothing in their order, and two fixes by first ask", async () => {
    const { store, ask, board } = await world("red fix order");
    const one = await ask("T-1");
    const two = await ask("T-2");
    const three = await ask("T-3", "b", { todoRef: "T-3" });
    expect(await board()).toEqual(["T-1", "T-2", "T-3"]);
    expect(await Promise.all([one, two, three].map((l) => store.landingsAhead(l)))).toEqual([0, 1, 2]);

    const first = await ask("AFK-8426", "types", { fixes: "types" });
    const second = await ask("AFK-8426", "charts", { fixes: "charts" });
    expect(await board()).toEqual(["AFK-8426", "AFK-8426", "T-1", "T-2", "T-3"]);
    expect((await store.repoQueue(one.productId, "app")).map((l) => l.id)).toEqual([first.id, second.id, one.id, two.id, three.id]);
    expect(await Promise.all([first, second, one, two, three].map((l) => store.landingsAhead(l)))).toEqual([0, 1, 2, 3, 4]);
  });
});

describe("whether a check is red on a repo's landings", () => {
  it("reads the newest landing's runs that passed or failed, any shard failed, and ignores the rest", async () => {
    const { store, product, ask, sql } = await world("red check");
    let minute = 0;
    const ran = async (landingId: string, name: string, state: "passed" | "failed" | "stopped" | "error" | "skipped" | "interrupted" | "timed_out", shard?: number) => {
      const r = await store.startCheckRun({ productId: product.id, repoName: "app", landingId, name, trigger: "land", sha: "a", ...(shard ? { shard: { index: shard, count: 2 } } : {}) });
      await sql("UPDATE check_runs SET started_at = ? WHERE id = ?", `2026-11-19T03:${String(minute++).padStart(2, "0")}:00.000Z`, r.id);
      await store.finishCheckRun(r.id, state, null);
    };
    expect(await store.checkRedOnLandings(product.id, "app", "charts")).toBeNull();

    const a = await ask("T-1");
    await ran(a.id, "charts", "passed");
    expect(await store.checkRedOnLandings(product.id, "app", "charts")).toBe(false);

    const b = await ask("T-2");
    await ran(b.id, "charts", "failed");
    expect(await store.checkRedOnLandings(product.id, "app", "charts")).toBe(true);

    // Stopped, skipped, interrupted, in error or timed out: no word on main, so still red.
    for (const state of ["stopped", "skipped", "interrupted", "error", "timed_out"] as const) await ran((await ask(`T-${state}`)).id, "charts", state);
    expect(await store.checkRedOnLandings(product.id, "app", "charts")).toBe(true);
    // Another check's runs say nothing of this one.
    await ran((await ask("T-3")).id, "types", "passed");
    expect(await store.checkRedOnLandings(product.id, "app", "charts")).toBe(true);

    // A sharded run with one shard failed is red, and a whole pass is green.
    const c = await ask("T-4");
    await ran(c.id, "charts", "failed", 1);
    await ran(c.id, "charts", "passed", 2);
    expect(await store.checkRedOnLandings(product.id, "app", "charts")).toBe(true);
    await ran((await ask("T-5")).id, "charts", "passed");
    expect(await store.checkRedOnLandings(product.id, "app", "charts")).toBe(false);
  });
});

/** A step's backfill, as the migration runs it over rows the release before wrote. */
function backfill(step = "20261104235107_landings-asked.sql"): string {
  const file = readFileSync(path.join(MIGRATIONS_DIR, step), "utf8");
  const from = file.indexOf("WITH o AS");
  return file.slice(from, file.indexOf(";", from));
}

describe("the landing figures over a run of asks (rule 2.39)", () => {
  const T = (hhmm: string) => `2026-11-04T${hhmm}:00.000Z`;
  const MIN = 60_000;

  it("count land to landed from the first ask and the queue as each wait once, on rows written before the change as on new ones", async () => {
    const { store, product, sql } = await world("re-ask figures");
    // Rows as the release before wrote them: no asked_at, no asked_seq.
    const row = async (id: string, branch: string, state: string, created: string, started: string | null, ended: string) =>
      sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
         VALUES (?, ?, 'app', 's', 'T-1', ?, 'a', ?, ?, ?, ?)`,
        `${product.id}-${id}`, product.id, branch, state, created, started, ended,
      );
    // A change that conflicted after an hour's wait, was asked again an hour on, and landed.
    await row("c1", "b", "conflict", T("10:00"), T("11:00"), T("11:00"));
    await row("c2", "b", "landed", T("12:00"), T("12:30"), T("12:50"));
    // One that failed its check and was asked again: a new run, counted from the re-ask.
    await row("f1", "f", "failed", T("10:00"), T("10:10"), T("10:20"));
    await row("f2", "f", "landed", T("13:00"), T("13:05"), T("13:15"));
    await sql(backfill());
    await sql(backfill());

    const asked = async (id: string) => (await store.getLanding(`${product.id}-${id}`))!.askedAt;
    expect(await asked("c2")).toBe(T("10:00"));
    expect(await asked("f2")).toBe(T("13:00"));

    const figures = async () => {
      const rows = await store.landingRepoWindows([{ from: T("00:00"), to: T("23:00") }], { productIds: [product.id], repo: "app" });
      const whole = rows.find((r) => r.state === null)!;
      const n = (state: string) => rows.find((r) => r.state === state)?.n ?? 0;
      return { land: [whole.landP50, whole.landP90], queue: [whole.queueP50, whole.queueP90], landed: n("landed"), conflict: n("conflict"), failed: n("failed") };
    };
    // Land to landed: 170 min (10:00 to 12:50) and 15 min (13:00 to 13:15).
    // The queue, one sample a run: 60 + 30 = 90 min, and 5 min; the failed run's own 10 min.
    const old = await figures();
    expect(old.land.map((v) => Math.round(v! / MIN))).toEqual([93, 155]);
    expect(old.queue[0]! / MIN).toBeCloseTo(10, 5);
    expect({ landed: old.landed, conflict: old.conflict, failed: old.failed }).toEqual({ landed: 2, conflict: 1, failed: 1 });

    const week = await store.landingWindows([{ from: T("00:00"), to: T("23:00") }], { productIds: [product.id], repo: "app" });
    const all = week.find((r) => r.state === null)!;
    expect(Math.round(all.landP50! / MIN)).toBe(93);
  });

  it("gives a run made by createLanding the same figures as the backfill gives the release before's rows", async () => {
    const { store, product, sql } = await world("re-ask figures new");
    const set = (id: string, created: string, started: string, ended: string) =>
      sql("UPDATE landings SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?", created, started, ended, id);
    const one = await store.createLanding({ productId: product.id, repoName: "app", sessionId: "s", ref: "T-1", branch: "b", headSha: "a" });
    await store.updateLanding(one.id, { state: "conflict" });
    await set(one.id, T("10:00"), T("11:00"), T("11:00"));
    // The re-ask copied the first ask's time as it was then; keep it to the case's clock.
    const two = await store.createLanding({ productId: product.id, repoName: "app", sessionId: "s", ref: "T-1", branch: "b", headSha: "a" });
    await sql("UPDATE landings SET asked_at = ? WHERE id = ?", T("10:00"), two.id);
    await store.updateLanding(two.id, { state: "landed" });
    await set(two.id, T("12:00"), T("12:30"), T("12:50"));

    const rows = await store.landingRepoWindows([{ from: T("00:00"), to: T("23:00") }], { productIds: [product.id], repo: "app" });
    const whole = rows.find((r) => r.state === null)!;
    expect(whole.landP50! / MIN).toBeCloseTo(170, 5);
    expect(whole.queueP50! / MIN).toBeCloseTo(90, 5);
    expect(rows.find((r) => r.state === "conflict")?.n).toBe(1);
    expect(rows.find((r) => r.state === "landed")?.n).toBe(1);
  });
});

describe("a held change's run of asks (AFK-4588)", () => {
  const T = (hhmm: string) => `2026-11-04T${hhmm}:00.000Z`;
  const MIN = 60_000;

  it("keeps the first ask's place for a re-ask after a held end, as after a conflict", async () => {
    const { store, ask, board } = await world("held re-ask place");
    const held = await ask("T-1");
    await ask("T-2");
    await store.updateLanding(held.id, { state: "held" });
    const again = await ask("T-1");
    expect(again.askedAt).toBe(held.askedAt);
    expect(await board()).toEqual(["T-1", "T-2"]);
    // A declined end starts afresh: that change never lands.
    await store.updateLanding(again.id, { state: "declined" });
    const fresh = await ask("T-1");
    expect(fresh.askedAt).toBe(fresh.createdAt);
    expect(await board()).toEqual(["T-2", "T-1"]);
  });

  it("counts a held change from its first ask on rows written before the change, once backfilled", async () => {
    const { store, product, sql } = await world("held re-ask figures");
    const row = async (id: string, branch: string, state: string, created: string, started: string | null, ended: string, asked: string | null) =>
      sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at, asked_at)
         VALUES (?, ?, 'app', 's', 'T-1', ?, 'a', ?, ?, ?, ?, ?)`,
        `${product.id}-${id}`, product.id, branch, state, created, started, ended, asked,
      );
    // As AFK-5118's backfill and the release before left them: the re-ask after the hold is its own first ask.
    await row("h1", "b", "held", T("10:00"), T("11:40"), T("11:40"), T("10:00"));
    await row("h2", "b", "landed", T("12:00"), T("13:00"), T("13:20"), T("12:00"));
    const asked = async (id: string) => (await store.getLanding(`${product.id}-${id}`))!.askedAt;
    expect(await asked("h2")).toBe(T("12:00"));
    await sql(backfill("20261106124508_landings-asked-held.sql"));
    await sql(backfill("20261106124508_landings-asked-held.sql"));
    expect(await asked("h2")).toBe(T("10:00"));
    const rows = await store.landingRepoWindows([{ from: T("00:00"), to: T("23:00") }], { productIds: [product.id], repo: "app" });
    const whole = rows.find((r) => r.state === null)!;
    // Land to landed, 10:00 to 13:20: one change, counted from its first ask.
    expect(whole.landP50! / MIN).toBeCloseTo(200, 5);
  });
});
