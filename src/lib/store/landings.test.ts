import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";

/*
 * AFK-2416: a landing's place in its repo's queue is read in the order the
 * landings were asked, even where two were asked in one millisecond and so
 * share a `created_at`.
 */
describe("a repo's landing queue", () => {
  it("counts and orders landings asked in the same millisecond by the order they were asked", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing tie ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    const landing = (ref: string) => store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch: "b", headSha: "a" });
    const made = [];
    for (const ref of ["T-1", "T-2", "T-3", "T-4"]) made.push(await landing(ref));
    // Every one in the same millisecond, as a fast server makes them.
    await conn.db.prepare("UPDATE landings SET created_at = ? WHERE product_id = ?").run("2026-10-25T09:00:00.000Z", product.id);
    await store.updateLanding(made[0]!.id, { state: "running", step: "rebasing" });

    for (let round = 0; round < 5; round++) {
      expect(await Promise.all(made.map((l) => store.landingsAhead(l)))).toEqual([0, 1, 2, 3]);
      const board = (await store.landingsForBoard([])).filter((l) => l.productId === product.id);
      expect(board.map((l) => l.ref)).toEqual(["T-1", "T-2", "T-3", "T-4"]);
    }
  });
});

/*
 * AFK-4073: an incident's landing is ahead of every queued landing that
 * isn't, oldest mark first, wherever the queue is read; the running one stays
 * first, and a mark cleared puts the landing back in its place.
 */
describe("an incident's landing in its repo's queue", () => {
  it("reads incidents' landings next, by their marks, behind the running one", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing incident ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    const todo = async (title: string) => store.createTodo(product.id, title, { creator: "human" });
    const [run, plain, later, first] = [await todo("Running"), await todo("Plain"), await todo("Later incident"), await todo("First incident")];
    const landing = (ref: string) => store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch: "b", headSha: "a" });
    const running = await landing(run.ref);
    await store.updateLanding(running.id, { state: "running", step: "rebasing" });
    const queued = [await landing(plain.ref), await landing(later.ref), await landing(first.ref)];
    await store.setTodoIncident(BY_PLATFORM, first.id, "prd is down");
    await store.setTodoIncident(BY_PLATFORM, later.id, "stg is down");
    // The first incident's mark is the older, though its landing was asked last.
    await conn.db.prepare("UPDATE todos SET incident_at = ? WHERE id = ?").run("2026-10-31T09:00:00.000Z", first.id);
    await conn.db.prepare("UPDATE todos SET incident_at = ? WHERE id = ?").run("2026-10-31T10:00:00.000Z", later.id);

    const board = async () => (await store.landingsForBoard([])).filter((l) => l.productId === product.id).map((l) => l.ref);
    expect(await board()).toEqual([run.ref, first.ref, later.ref, plain.ref]);
    expect(await Promise.all(queued.map((l) => store.landingsAhead(l)))).toEqual([3, 2, 1]);
    const marks = await store.incidentMarks([running.id, ...queued.map((l) => l.id)]);
    expect([...marks.keys()].sort()).toEqual([queued[1]!.id, queued[2]!.id].sort());
    expect(marks.get(queued[2]!.id)).toBe("2026-10-31T09:00:00.000Z");

    // A mark cleared, or its todo closed, puts the landing back where it was asked.
    await store.setTodoIncident(BY_PLATFORM, later.id, null);
    await store.setTodoState(BY_PLATFORM, first.id, "closed", "done");
    expect(await board()).toEqual([run.ref, plain.ref, later.ref, first.ref]);
    expect(await Promise.all(queued.map((l) => store.landingsAhead(l)))).toEqual([1, 2, 3]);
  });
});

/*
 * AFK-2471: the Roadmap's schedule reads every landing in flight in each
 * repo's queue order, and each landed on an open todo since its Do started.
 */
describe("landing now, as the schedule reads it", () => {
  it("reads landings in flight in queue order, and one landed on an open todo since its Do started, in one statement", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
    const product = await store.createProduct(`landing now ${Math.random().toString(36).slice(2)}`);
    const todo = (title: string) => store.createTodo(product.id, title, BY_HUMAN);
    const [a, b, c, d] = [await todo("A"), await todo("B"), await todo("C"), await todo("D")];
    const session = await store.createSession("todo", a.id, "Do", "do");
    const landing = (ref: string, sessionId: string | null = session.id) =>
      store.createLanding({ productId: product.id, repoName: "app", sessionId, ref, branch: "b", headSha: "a" });
    const running = await landing(a.ref);
    await landing(b.ref);
    // C's Do started at 09:00, and its landing landed at 10:00; D's landed at 08:00, before its Do this time.
    await sql("UPDATE todos SET on_activity_at = ? WHERE id IN (?, ?)", "2026-10-25T09:00:00.000Z", c.id, d.id);
    for (const [ref, at] of [[c.ref, "2026-10-25T10:00:00.000Z"], [d.ref, "2026-10-25T08:00:00.000Z"]] as const) {
      const l = await landing(ref);
      await store.updateLanding(l.id, { state: "landed", landedSha: "f" });
      await sql("UPDATE landings SET ended_at = ? WHERE id = ?", at, l.id);
    }
    // The store's own landing has no session.
    await landing("store", null);
    await store.updateLanding(running.id, { state: "running", step: "checks" });

    const mine = (await store.landingsNow()).filter((l) => l.productId === product.id);
    expect(mine).toEqual([
      { productId: product.id, repo: "app", ref: a.ref, state: "running", startedAt: expect.any(String), pushed: false },
      { productId: product.id, repo: "app", ref: b.ref, state: "queued", startedAt: null, pushed: false },
      { productId: product.id, repo: "app", ref: c.ref, state: "landed", startedAt: expect.any(String), pushed: true },
    ]);
  });
});

/*
 * AFK-3145: since when a resting Do's recorded install or delivery wait has
 * run, from the landing of the commit it waits on, else from the wait.
 */
describe("how long a recorded wait has run", () => {
  it("reads from the commit's landing, in the wait's repo for a delivery, else from when the wait was written", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
    const product = await store.createProduct(`waited ${Math.random().toString(36).slice(2)}`);
    const [a, b, c] = [await store.createTodo(product.id, "A", BY_HUMAN), await store.createTodo(product.id, "B", BY_HUMAN), await store.createTodo(product.id, "C", BY_HUMAN)];
    const commit = Math.random().toString(16).slice(2).padEnd(12, "0") + "0".repeat(28);
    await sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, landed_sha, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', NULL, 'X-1', 'b', 'abc', 'landed', ?, ?, ?, ?)`,
      `l-${commit}`, product.id, commit, "2026-10-25T09:00:00.000Z", "2026-10-25T09:00:00.000Z", "2026-10-25T09:05:00.000Z",
    );
    await sql(
      "UPDATE todos SET wait_set_at = ? WHERE id = ANY(ARRAY(SELECT json_array_elements_text(?::json)))",
      "2026-10-26T10:00:00.000Z",
      JSON.stringify([a.id, b.id, c.id]),
    );
    const since = await store.waitedSince([
      { todoId: a.id, productId: product.id, repo: null, commit: commit.slice(0, 8) },
      { todoId: b.id, productId: product.id, repo: "app", commit },
      { todoId: c.id, productId: product.id, repo: "deploy", commit },
    ]);
    expect(since.get(a.id)).toBe("2026-10-25T09:05:00.000Z");
    expect(since.get(b.id)).toBe("2026-10-25T09:05:00.000Z");
    // Not landed in the repo the delivery names: since the wait was written.
    expect(since.get(c.id)).toBe("2026-10-26T10:00:00.000Z");
    expect(await store.waitedSince([])).toEqual(new Map());
  });
});

/*
 * AFK-4041: a check its cell made wait for room has its clock started again
 * at the ask its cell admitted, so its time is its run alone; an ended run's
 * clock is never moved.
 */
describe("a check run's clock after a wait for room", () => {
  it("starts again at the admitted ask while it runs, and not once it has ended", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`room clock ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    const run = await store.startCheckRun({ productId: product.id, repoName: "app", landingId: null, name: "suite", trigger: "schedule", sha: "a" });
    const admitted = new Date(Date.now() + 60_000).toISOString();
    await store.restartCheckRunClock(run.id, admitted);
    await store.finishCheckRun(run.id, "passed", "ok");
    await store.restartCheckRunClock(run.id, new Date(Date.now() + 120_000).toISOString());
    const kept = (await conn.db.prepare("SELECT started_at FROM check_runs WHERE id = ?").get(run.id)) as { started_at: string | Date };
    expect(new Date(kept.started_at).toISOString()).toBe(admitted);
  });
});

/*
 * AFK-4127: a check waiting on its needs is a running row that says what it
 * waits for, until its clock starts again as they pass, which clears it.
 */
describe("a check run waiting on its needs", () => {
  it("says what it waits for until its clock starts again, and never once it has ended", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`needs wait ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    const run = await store.startCheckRun({ productId: product.id, repoName: "app", landingId: null, name: "test", trigger: "land", sha: "a" });
    await store.waitCheckRun(run.id, "[afk] waiting for build");
    const read = async () => (await conn.db.prepare("SELECT state, output, started_at FROM check_runs WHERE id = ?").get(run.id)) as { state: string; output: string | null; started_at: string | Date };
    expect(await read()).toMatchObject({ state: "running", output: "[afk] waiting for build" });
    const started = new Date(Date.now() + 60_000).toISOString();
    await store.restartCheckRunClock(run.id, started);
    const ran = await read();
    expect(ran.output).toBeNull();
    expect(new Date(ran.started_at).toISOString()).toBe(started);
    await store.finishCheckRun(run.id, "passed", "ok");
    await store.waitCheckRun(run.id, "[afk] waiting for build");
    expect((await read()).output).toBe("ok");
  });
});

/*
 * AFK-2273: a landing that has ended keeps how it ended. A run of it another
 * server ended, still going on this one, writes nothing over it; its result
 * alone is still written, as its restart's end is.
 */
describe("a landing that has ended", () => {
  it("keeps its state, step and landed commit, and takes only a result", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing ended ${Math.random().toString(36).slice(2)}`);
    const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "a" });
    expect(await store.updateLanding(l.id, { state: "running", step: "rebasing" })).toBe(true);
    expect(await store.updateLanding(l.id, { state: "conflict", result: { conflict: { files: ["x"] } } })).toBe(true);
    const ended = (await store.getLanding(l.id))!;

    expect(await store.updateLanding(l.id, { state: "running", step: "rebasing" })).toBe(false);
    expect(await store.updateLanding(l.id, { state: "landed", landedSha: "f".repeat(40), result: { pushed: "origin main" } })).toBe(false);
    expect(await store.updateLanding(l.id, { step: "checking" })).toBe(false);
    expect(await store.getLanding(l.id)).toEqual(ended);

    expect(await store.updateLanding(l.id, { result: { conflict: { files: ["x"] }, restart: { state: "failed" } } })).toBe(true);
    const after = (await store.getLanding(l.id))!;
    expect(after).toMatchObject({ state: "conflict", landedSha: null, endedAt: ended.endedAt, result: { restart: { state: "failed" } } });
  });

  it("writes the main a landing moved from only beside its landed commit, and keeps the pair through every write that leaves it out (AFK-11423)", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing moved from ${Math.random().toString(36).slice(2)}`);
    const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "a" });
    expect((await store.getLanding(l.id))?.movedFrom).toBeNull();
    await store.updateLanding(l.id, { state: "running", landedSha: "c".repeat(40), movedFrom: "b".repeat(40) });
    await store.updateLanding(l.id, { step: "pushing" });
    await store.updateLanding(l.id, { state: "queued", step: null, result: { tries: [] } });
    expect(await store.getLanding(l.id)).toMatchObject({ landedSha: "c".repeat(40), movedFrom: "b".repeat(40) });
    // A write of the commit without it, as the release before writes one, clears it.
    await store.updateLanding(l.id, { state: "running", landedSha: "d".repeat(40) });
    expect(await store.getLanding(l.id)).toMatchObject({ landedSha: "d".repeat(40), movedFrom: null });
    await store.updateLanding(l.id, { landedSha: "d".repeat(40), movedFrom: "b".repeat(40) });
    // Clearing the commit clears it, given or not.
    await store.updateLanding(l.id, { state: "failed", landedSha: null, movedFrom: "b".repeat(40) });
    expect(await store.getLanding(l.id)).toMatchObject({ state: "failed", landedSha: null, movedFrom: null });
  });
});

/**
 * A Do's reply on its pull request (AFK-10414) goes onto `result.replies`
 * in one statement, after the replies before it, on an ended row too, and
 * leaves the rest of the result as it was.
 */
describe("a reply added to a landing", () => {
  it("appends in order beside the result, on a row with no result and on one that has ended", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing reply ${Math.random().toString(36).slice(2)}`);
    const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "a" });
    expect(await store.addLandingReply(l.id, { id: 1, body: "first" })).toBe(true);
    expect((await store.getLanding(l.id))!.result).toEqual({ replies: [{ id: 1, body: "first" }] });

    expect(await store.updateLanding(l.id, { state: "failed", result: { ...(await store.getLanding(l.id))!.result, pullRequest: { number: 3 }, error: "woke" } })).toBe(true);
    expect(await store.addLandingReply(l.id, { id: 2, body: "second, with a \"quote\"" })).toBe(true);
    const after = (await store.getLanding(l.id))!;
    expect(after.state).toBe("failed");
    expect(after.result).toEqual({ pullRequest: { number: 3 }, error: "woke", replies: [{ id: 1, body: "first" }, { id: 2, body: "second, with a \"quote\"" }] });
    expect(await store.addLandingReply("no-such-landing", { id: 3 })).toBe(false);
  });
});

/*
 * AFK-10415: what the watch read on GitHub goes onto the pull request's
 * record, `result.pullRequest.seen`, in one statement, only while the row is
 * in review, leaving a reply added after the watch's read in place; and a
 * branch's rows, the rows of its pull request, come back newest first.
 */
describe("what the watch read of a pull request, kept on its landing", () => {
  it("writes the record's seen in place while in review, keeping the rest of the result, and refuses an ended row or one with no record", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing seen ${Math.random().toString(36).slice(2)}`);
    const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "a" });
    expect(await store.setLandingPullSeen(l.id, { head: "a" })).toBe(false);
    await store.updateLanding(l.id, { state: "in_review", result: { pullRequest: { number: 3, head: "a" } } });
    expect(await store.addLandingReply(l.id, { id: 1, body: "afk's" })).toBe(true);
    expect(await store.setLandingPullSeen(l.id, { head: "a", checks: [{ name: "ci" }] })).toBe(true);
    expect((await store.getLanding(l.id))!.result).toEqual({ pullRequest: { number: 3, head: "a", seen: { head: "a", checks: [{ name: "ci" }] } }, replies: [{ id: 1, body: "afk's" }] });
    await store.updateLanding(l.id, { state: "failed" });
    expect(await store.setLandingPullSeen(l.id, { head: "b" })).toBe(false);
    expect((await store.getLanding(l.id))!.result?.pullRequest).toMatchObject({ seen: { head: "a" } });
  });

  it("reads a branch's rows newest first, and none of another branch's or ref's", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing branch ${Math.random().toString(36).slice(2)}`);
    const make = (ref: string, branch: string) => store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch, headSha: "a" });
    const first = await make("T-1", "b");
    await make("T-1", "other");
    await make("T-2", "b");
    const second = await make("T-1", "b");
    expect((await store.branchLandings(product.id, "app", "T-1", "b")).map((l) => l.id)).toEqual([second.id, first.id]);
  });

  it("keeps what the watch read only on the newest row of each pull request, and never reads a row's request (Verify rounds 1 and 2, F2)", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing seen rows ${Math.random().toString(36).slice(2)}`);
    // Each row as production writes it: opened into review by the lander, then what the watch read kept through jsonb_set, which leaves Postgres's own spacing in the text.
    const make = async (number: number | null, seen: string) => {
      const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "a" });
      if (number === null) return l;
      await store.updateLanding(l.id, { state: "running" });
      await store.updateLanding(l.id, { state: "in_review", result: { pullRequest: { number, head: "h", base: "b", commits: [] } } });
      expect(await store.setLandingPullSeen(l.id, { head: seen })).toBe(true);
      return l;
    };
    const first = await make(1, "one");
    // A reply on the first row, appended in one statement as reply_on_pull_request does.
    expect(await store.addLandingReply(first.id, { id: 1 })).toBe(true);
    const later = await make(1, "two");
    const other = await make(2, "three");
    const queued = await make(null, "");
    const text = ((await conn.db.prepare("SELECT result FROM landings WHERE id = ?").get(first.id)) as { result: string }).result;
    expect(text).toContain('"pullRequest": {');
    await conn.db.prepare("UPDATE landings SET request = ? WHERE product_id = ?").run(JSON.stringify({ confirm: { diff: "d".repeat(100) } }), product.id);
    const rows = await store.branchLandings(product.id, "app", "T-1", "b");
    expect(rows.map((l) => [l.id, (l.result?.pullRequest as { seen?: { head: string } } | undefined)?.seen?.head ?? null])).toEqual([
      [queued.id, null],
      [other.id, "three"],
      [later.id, "two"],
      [first.id, null],
    ]);
    // An older row keeps the rest of its record and its replies.
    expect(rows[3].result).toEqual({ pullRequest: { number: 1, head: "h", base: "b", commits: [] }, replies: [{ id: 1 }] });
    expect(rows.every((l) => !("request" in l))).toBe(true);
  });
});

/*
 * AFK-11019: the ended landings whose pull request afk hasn't marked closed,
 * read through jsonb, so a row whose result jsonb_set wrote last, with
 * Postgres's own spacing in its text, is read as one JSON.stringify wrote.
 */
describe("the ended landings that carry a pull request afk hasn't closed", () => {
  it("finds an open pull request's ended row and leaves out one marked closed, whichever wrote its result last", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing ended pulls ${Math.random().toString(36).slice(2)}`);
    const text = async (id: string) => ((await conn.db.prepare("SELECT result FROM landings WHERE id = ?").get(id)) as { result: string }).result;
    // A row opened into review by the lander, then ended by a wake, as afk's own pull request rows end.
    const ended = async (number: number, closed?: string) => {
      const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: `b${number}`, headSha: "a" });
      await store.updateLanding(l.id, { state: "running" });
      await store.updateLanding(l.id, { state: "in_review", result: { pullRequest: { number, head: "h" } } });
      expect(await store.setLandingPullSeen(l.id, { head: "h" })).toBe(true);
      const pr = { number, head: "h", seen: { head: "h" }, ...(closed ? { closed } : {}) };
      await store.updateLanding(l.id, { state: "failed", result: { woke: true, pullRequest: pr } });
      return l;
    };
    const open = await ended(1);
    const openSpaced = await ended(2);
    const closed = await ended(3, "afk closed it once T-1 closed");
    const closedSpaced = await ended(4, "closed on GitHub");
    // A reply after the end, through jsonb_set, as reply_on_pull_request writes it.
    for (const l of [openSpaced, closedSpaced]) expect(await store.addLandingReply(l.id, { id: 1 })).toBe(true);
    expect(await text(openSpaced.id)).toContain('"pullRequest": {');
    expect(await text(closedSpaced.id)).toContain('"closed": "closed on GitHub"');
    expect(await text(open.id)).toContain('"pullRequest":{');
    // No pull request, or one recorded as anything but an object, is left out too.
    const none = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-2", branch: "b", headSha: "a" });
    await store.updateLanding(none.id, { state: "failed", result: { pullRequest: null } });

    expect((await store.endedPullLandings(product.id, "app")).map((l) => l.id).sort()).toEqual([open.id, openSpaced.id].sort());
  });
});

/*
 * AFK-13097: how fast a repo's queue moves, as the gate on compacting
 * before a wait on a landing reads it: the mean gap between one landing's
 * end and the next, counting a gap only where the next was already queued.
 */
describe("a repo's landing pace", () => {
  it("averages the gaps between ends while the queue was busy, leaving out an idle gap, another repo's and the week before", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`landing pace ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    await store.createProductRepo(product.id, "other");
    const since = "2026-12-01T00:00:00.000Z";
    expect(await store.landingPaceMs(product.id, "app", since)).toBeNull();
    const landing = async (repo: string, created: string, ended: string | null, state = "landed") => {
      const l = await store.createLanding({ productId: product.id, repoName: repo, sessionId: null, ref: "T-1", branch: `b-${created}`, headSha: "a" });
      await conn.db.prepare("UPDATE landings SET created_at = ?::timestamptz, ended_at = ?::timestamptz, state = ? WHERE id = ?").run(created, ended, ended ? state : "queued", l.id);
    };
    const at = (hm: string) => `2026-12-02T${hm}:00.000Z`;
    await landing("app", at("10:00"), at("10:30"));
    expect(await store.landingPaceMs(product.id, "app", since)).toBeNull();
    await landing("app", at("10:05"), at("11:00"), "conflict"); // queued behind it: 30 minutes
    await landing("app", at("10:10"), at("11:20"), "failed"); // 20
    await landing("app", at("13:00"), at("13:10")); // asked after the queue emptied: idle, not counted
    await landing("app", at("13:05"), at("13:40")); // 30
    await landing("app", at("13:06"), null); // still queued
    await landing("other", at("10:01"), at("10:02")); // another repo's
    await landing("app", "2026-11-30T23:00:00.000Z", at("10:31")); // asked before the week read
    expect(await store.landingPaceMs(product.id, "app", since)).toBeCloseTo(((30 + 20 + 30) / 3) * 60_000, 3);
    expect(await store.landingPaceMs(product.id, "other", since)).toBeNull();
  });
});
