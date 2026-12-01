import { format } from "date-fns/format";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { openConnection, openStore, storeOver } from "./index";
import { CADENCE_LABELS, CADENCE_TITLES } from "../domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { DO_EVENT_TYPES } from "./measures";
import { RESTARTED_MID_TURN } from "./sessions";
import { TEST_DB } from "./test-store";

type Store = Awaited<ReturnType<typeof board>>["store"];

/**
 * A manager's turn woken by `refs`' routed questions, charged by the live
 * write, which stamps it with what it served (AFK-1945). `cum` is the
 * session's running total, as the CLI reports it.
 */
async function answeredTurn(store: Store, sessionId: string, refs: string[], cum: number, at?: string) {
  for (const ref of refs) await store.appendSessionEvent(sessionId, "questions_routed", { todo: ref, questions: ["Which?"] });
  const result = await store.appendSessionEvent(sessionId, "sdk", { type: "result", total_cost_usd: cum });
  return await store.recordTurnSpend({ accountId: "default", sessionId, eventSeq: result.seq, cumUsd: cum, cliProcess: "p", at });
}

async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("shop");
  const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
  return { store, product, todo };
}

describe("doEndsSince", () => {
  const PAST = "2000-01-01T00:00:00.000Z";

  it("reads a Do session's last end off its status, and skips one live now", async () => {
    const { store, product, todo } = await board();
    const done = await store.createSession("todo", todo.id, "Do", "do");
    await store.appendSessionEvent(done.id, "status", { status: "ended" });
    await store.setSessionStatus(done.id, "ended");
    const live = await store.createSession("todo", todo.id, "Do", "do");
    await store.appendSessionEvent(live.id, "status", { status: "ended" });
    await store.setSessionStatus(live.id, "running");
    // Not a Do: an exploration's end is the user working, not the platform.
    const explore = await store.createSession("product", product.id, "Explore");
    await store.appendSessionEvent(explore.id, "status", { status: "ended" });
    await store.setSessionStatus(explore.id, "ended");

    const ends = await store.doEndsSince(PAST);
    expect(ends.map((e) => [e.sessionId, e.todoId, e.productId, e.status])).toEqual([
      [done.id, todo.id, product.id, "ended"],
    ]);
  });

  it("leaves out exactly the Do sessions liveDoSessionIds names, whatever their status (AFK-8511)", async () => {
    const { store, todo } = await board();
    const ids = new Map<string, string>();
    for (const status of ["ended", "error", "running", "idle"] as const) {
      const s = await store.createSession("todo", todo.id, "Do", "do");
      await store.appendSessionEvent(s.id, "status", { status: "ended" });
      await store.setSessionStatus(s.id, status);
      ids.set(s.id, status);
    }
    const ended = new Set((await store.doEndsSince(PAST)).map((e) => e.sessionId));
    const live = new Set(await store.liveDoSessionIds());
    for (const [id, status] of ids) expect([status, ended.has(id) !== live.has(id)]).toEqual([status, true]);
    expect([...ended].sort()).toEqual([...ids].filter(([, s]) => s === "ended" || s === "error").map(([id]) => id).sort());
  });

  it("counts the boot sweep's ends, which write no status, and keeps the last end's kind", async () => {
    const { store, todo } = await board();
    const idle = await store.createSession("todo", todo.id, "Do", "do");
    await store.setSessionStatus(idle.id, "idle");
    const midTurn = await store.createSession("todo", todo.id, "Do", "do");
    await store.setSessionStatus(midTurn.id, "running");
    await store.reconcileDeadSessions();
    // An error that ended nothing is not an end.
    const erred = await store.createSession("todo", todo.id, "Do", "do");
    await store.appendSessionEvent(erred.id, "error", { message: "something else" });
    await store.setSessionStatus(erred.id, "ended");

    const byId = new Map((await store.doEndsSince(PAST)).map((e) => [e.sessionId, e.status]));
    expect(byId.get(idle.id)).toBe("ended");
    expect(byId.get(midTurn.id)).toBe("error");
    expect(byId.has(erred.id)).toBe(false);
  });

  it("is empty when nothing ended since `from`", async () => {
    const { store, todo } = await board();
    const done = await store.createSession("todo", todo.id, "Do", "do");
    await store.appendSessionEvent(done.id, "status", { status: "ended" });
    await store.setSessionStatus(done.id, "ended");
    expect(await store.doEndsSince("9999-12-31T00:00:00.000Z")).toEqual([]);
  });
});

describe("doEventsBetween", () => {
  it("reads each type's fields off its payload, on Do sessions only, oldest first", async () => {
    const { store, product, todo } = await board();
    const d = await store.createSession("todo", todo.id, "Do", "do");
    await store.appendSessionEvent(d.id, "user_input", { text: "Use the afk:do-todo skill" });
    await store.appendSessionEvent(d.id, "permission_request", {
      requestId: "r1",
      toolName: "mcp__harness__ask_questions",
      input: { questions: [{ question: "Which way?" }, { question: "And then?" }] },
    });
    await store.appendSessionEvent(d.id, "permission_resolved", { requestId: "r1", allow: true });
    await store.appendSessionEvent(d.id, "rest", { state: "needs_you", said: "waiting", realTasks: 0, line: "Waiting on CI" });
    await store.appendSessionEvent(d.id, "origin_forwarded", { origin: "AFK-1", questions: ["a", "b", "c"] });
    await store.appendSessionEvent(d.id, "sdk", { type: "assistant" });
    const explore = await store.createSession("product", product.id, "Explore");
    await store.appendSessionEvent(explore.id, "user_input", { text: "not a Do" });

    const events = await store.doEventsBetween(DO_EVENT_TYPES, "2000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z");
    expect(events.map((e) => e.type)).toEqual([
      "user_input",
      "permission_request",
      "permission_resolved",
      "rest",
    ]);
    const [, card, resolved, rest] = events;
    expect(card).toMatchObject({
      requestId: "r1",
      toolName: "mcp__harness__ask_questions",
      question: "Which way?",
      questions: 2,
    });
    expect(card).toMatchObject({ sessionId: d.id, todoId: todo.id, productId: product.id });
    expect(resolved.requestId).toBe("r1");
    expect(rest).toMatchObject({ state: "needs_you", said: "waiting", realTasks: 0, line: "Waiting on CI" });
  });

  it("reads every kind of end as a status, beside a live session's other moves", async () => {
    const { store, todo } = await board();
    const d = await store.createSession("todo", todo.id, "Do", "do");
    await store.appendSessionEvent(d.id, "status", { status: "running" });
    await store.appendSessionEvent(d.id, "session_ended", { by: "afk" });
    await store.appendSessionEvent(d.id, "error", { message: RESTARTED_MID_TURN });
    expect((await store.doEventsBetween(["status"], "2000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z")).map((e) => e.status).sort()).toEqual([
      "ended",
      "error",
      "running",
    ]);
  });

  it("keeps to the window it is given", async () => {
    const { store, todo } = await board();
    const d = await store.createSession("todo", todo.id, "Do", "do");
    await store.appendSessionEvent(d.id, "user_input", { text: "hi" });
    expect(await store.doEventsBetween(DO_EVENT_TYPES, "9000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z")).toEqual([]);
    expect(await store.doEventsBetween(DO_EVENT_TYPES, "2000-01-01T00:00:00.000Z", "2001-01-01T00:00:00.000Z")).toEqual([]);
  });
});

/* The Metrics screen's done todos (AFK-502), shared by *Flow* and *Unit cost*. */
describe("doneTodosBetween", () => {
  it("reads the todos closed done in the window, and not those won't do or open", async () => {
    const { store, product, todo } = await board();
    await store.setTodoReading(todo.id, { kind: "defect", size: "M", landsCode: true, reason: null, model: "Sonnet" });
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    const dropped = await store.createTodo(product.id, "Dropped", BY_HUMAN);
    await store.setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
    await store.createTodo(product.id, "Still open", BY_HUMAN);

    const rows = await store.doneTodosBetween("2000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z");
    expect(rows.map((r) => [r.id, r.productId, r.kind])).toEqual([[todo.id, product.id, "defect"]]);
    expect(rows[0].closedAt).toBeTruthy();
    expect(await store.doneTodosBetween("9998-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z")).toEqual([]);
  });
});

/* The Metrics screen's other *Flow* reads (AFK-501). */
describe("flow reads", () => {
  it("reads the todos filed in a window, and those closed won't do", async () => {
    const { store, product, todo } = await board();
    const dropped = await store.createTodo(product.id, "Dropped", BY_HUMAN);
    await store.setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");

    expect(await store.filedTodosBetween("2000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z")).toHaveLength(2);
    expect(await store.filedTodosBetween("9998-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z")).toEqual([]);
    const wontDo = await store.wontDoTodosBetween("2000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z");
    expect(wontDo.map((r) => r.productId)).toEqual([product.id]);
    expect(wontDo[0].closedAt).toBeTruthy();
  });

  it("finds each todo's first Do session, and skips a todo that had none", async () => {
    const { store, product, todo } = await board();
    const other = await store.createTodo(product.id, "Never started", BY_HUMAN);
    const chatted = await store.createTodo(product.id, "Only chatted", BY_HUMAN);
    const first = await store.createSession("todo", todo.id, "Do", "do");
    await store.createSession("todo", todo.id, "Do again", "do");
    await store.createSession("todo", chatted.id, "Chat", "chat");

    const firsts = await store.firstDoAtFor([todo.id, other.id, chatted.id]);
    expect([...firsts.keys()]).toEqual([todo.id]);
    expect(firsts.get(todo.id)).toBe(first.createdAt);
    expect((await store.firstDoAtFor([])).size).toBe(0);
  });

  it("counts the todos open now, on one product or all of them", async () => {
    const { store, product, todo } = await board();
    const other = await store.createProduct("other product");
    await store.createTodo(other.id, "Theirs", BY_HUMAN);
    await store.createTodo(product.id, "Ours", BY_HUMAN);
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    expect(await store.openTodoCount()).toBe(2);
    expect(await store.openTodoCount(product.id)).toBe(1);
  });
});

describe("projectionRecords", () => {
  it("reads one product's done todos, Inbox waits, filers' answers and its client's asks", async () => {
    const { store, product, todo } = await board();
    const other = await store.createProduct("elsewhere");
    const epic = await store.createEpic({ productId: product.id, title: "A group" });
    await store.setTodoEpic(BY_PLATFORM, todo.id, epic.id);
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();

    const filer = await store.createSession("product", product.id, "Explore");
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    await store.recordSpend({ source: "session", costUsd: 7, sessionId: doSession.id, at: iso(1_000) });
    await store.appendSessionEvent(filer.id, "sdk", { type: "assistant" });
    // Stamped after the events, however long writing them took.
    const answered = Date.now() - t0 + 1_000;
    // The turn its questions woke is the todo's (AFK-1945)…
    await answeredTurn(store, filer.id, [todo.ref], 2, iso(answered));
    // …and a turn nothing named a todo in is not, however soon after.
    await answeredTurn(store, filer.id, [], 52, iso(answered + 60_000));
    await store.recordInboxArrival(`questions:${doSession.id}`, null, iso(-3_000), null, JSON.stringify({ kind: "question", ref: todo.ref }));
    await store.recordInboxGone(`questions:${doSession.id}`, iso(-1_000));
    const ask = await store.createTodo(other.id, "An ask", BY_HUMAN);
    await store.recordInboxArrival(`ask:${ask.id}`, null, iso(-5_000), null, JSON.stringify({ kind: "ask", ref: ask.ref }));
    await store.recordInboxGone(`ask:${ask.id}`, iso(-2_000));
    await store.setTodoReading(todo.id, { kind: "feature", size: "L", landsCode: true, reason: "a test", model: "Sonnet" });
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    // Another product's done todo is not this product's record.
    const theirs = await store.createTodo(other.id, "Not ours", BY_HUMAN);
    await store.setTodoState(BY_PLATFORM, theirs.id, "closed", "done");

    const r = await store.projectionRecords([product.id], iso(answered + 60 * 60_000)).then((m) => m.get(product.id)!);
    expect(r.done).toHaveLength(1);
    // With its size, which the schedule classes it by (AFK-3407).
    expect(r.done[0]).toMatchObject({ ref: todo.ref, inEpic: true, size: "L", doUsd: 7 });
    expect(r.done[0].startedAt).not.toBeNull();
    expect(r.inboxWaits).toEqual([{ ref: todo.ref, kind: "question", arrivedAt: iso(-3_000), goneAt: iso(-1_000) }]);
    expect(r.filerAnswers).toEqual([{ ref: todo.ref, usd: 2 }]);
    // The ask is on another of the client's products: an ask's stay is the client's people's.
    expect(r.askStays).toEqual([{ arrivedAt: iso(-5_000), goneAt: iso(-2_000) }]);

    // Both products in one read (AFK-2801): each its own, the client's asks in both.
    const both = await store.projectionRecords([product.id, other.id], iso(answered + 60 * 60_000));
    expect(both.get(product.id)).toEqual(r);
    expect(both.get(other.id)!.done.map((d) => d.ref)).toEqual([theirs.ref]);
    expect(both.get(other.id)!.inboxWaits).toEqual([]);
    expect(both.get(other.id)!.askStays).toEqual(r.askStays);

    // Read as it stood before any of it happened, there is nothing.
    const before = await store.projectionRecords([product.id], iso(-60 * 60_000)).then((m) => m.get(product.id)!);
    expect(before.done).toEqual([]);
    expect(before.askStays).toEqual([]);
  });
});

describe("projectionRecords' running time and rests (AFK-1445)", () => {
  it("reads a Do's live hours before its todo closed, and each rest that ended in a wake", async () => {
    const { store, product, todo } = await board();
    const pause = () => new Promise((r) => setTimeout(r, 20));
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const status = (s: string) => store.appendSessionEvent(doSession.id, "status", { status: s });
    await status("starting");
    await pause();
    await status("running");
    await pause();
    await status("idle");
    await pause();
    await status("ended");
    await pause();
    // Woken: a rest that ended in a wake.
    await status("starting");
    await pause();
    await status("ended");
    await pause();
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await pause();
    // Woken after its todo closed, to answer a peer: neither running time nor a wake.
    await status("starting");
    await pause();
    await status("ended");

    const r = await store.projectionRecords([product.id], new Date(Date.now() + 60_000).toISOString()).then((m) => m.get(product.id)!);
    expect(r.done).toHaveLength(1);
    const runMs = r.done[0].runH * 3_600_000;
    expect(runMs).toBeGreaterThanOrEqual(80);
    expect(runMs).toBeLessThan(5_000);
    expect(r.wakes).toHaveLength(1);
    expect(r.wakes[0] * 3_600_000).toBeGreaterThanOrEqual(15);
  });
});

describe("projectionRecords' slot time, wake and rests around landing (AFK-2471)", () => {
  const M = 60_000;
  /** A board whose Do's status moves, landings and verifications are written at the minutes each test names. */
  async function timed() {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
    const product = await store.createProduct(`Slots ${randomUUID()}`);
    const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
    const t0 = Date.now() - 24 * 60 * M;
    const iso = (min: number) => new Date(t0 + min * M).toISOString();
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const status = async (s: string, min: number) => {
      const e = await store.appendSessionEvent(doSession.id, "status", { status: s });
      await sql("UPDATE session_events SET created_at = ? WHERE session_id = ? AND seq = ?", iso(min), doSession.id, e.seq);
      // Its move too, as the trigger would have written it at that time (AFK-5795).
      await sql("UPDATE session_moves SET at = ? WHERE session_id = ? AND seq = ?", iso(min), doSession.id, e.seq);
    };
    const landing = async (state: "landed" | "conflict", from: number, to: number) =>
      sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
         VALUES (?, ?, 'app', ?, ?, 'b', 'abc', ?, ?, ?, ?)`,
        randomUUID(), product.id, doSession.id, todo.ref, state, iso(from), iso(from), iso(to),
      );
    const verification = async (from: number, to: number | null) =>
      sql(
        `INSERT INTO verifications (id, product_id, todo_id, do_session_id, repo_name, branch, head_sha, patch_id, round, state, proof, created_at, ended_at)
         VALUES (?, ?, ?, ?, 'app', 'b', 'abc', 'p', 1, ?, 'ran it', ?, ?)`,
        randomUUID(), product.id, todo.id, doSession.id, to === null ? "running" : "passed", iso(from), to === null ? null : iso(to),
      );
    const close = async (min: number) => {
      await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
      await sql("UPDATE todos SET closed_at = ? WHERE id = ?", iso(min), todo.id);
    };
    const record = () => store.projectionRecords([product.id], iso(60 * 20)).then((m) => m.get(product.id)!);
    return { sql, iso, product, todo, status, landing, verification, close, record };
  }

  it("counts a Do live through its landings only outside them, its verifications, and its wake after the last that landed", async () => {
    const b = await timed();
    // Live 0 to 100. Landings from 20 to 50 and, overlapping it, 40 to 60, which conflicted; one more from 70 to 80 landed.
    await b.status("running", 0);
    await b.status("ended", 100);
    await b.landing("landed", 20, 50);
    await b.landing("conflict", 40, 60);
    await b.landing("landed", 70, 80);
    // A verification from 10 to 15, and one that never ended, from 90 to the close at 110.
    await b.verification(10, 15);
    await b.verification(90, null);
    await b.close(110);
    const [d] = (await b.record()).done;
    // 100 live, less 40 in flight (20 to 60) and 10 (70 to 80), plus 5 and 20 of verifying.
    expect(d.runH * 60).toBeCloseTo(100 - 40 - 10 + 5 + 20);
    // Live from the last landing that landed, at 80, to 100.
    expect(d.wakeH! * 60).toBeCloseTo(20);
  });

  it("has no wake for a todo none of whose landings landed", async () => {
    const b = await timed();
    await b.status("running", 0);
    await b.status("ended", 30);
    await b.landing("conflict", 10, 20);
    await b.close(40);
    const [d] = (await b.record()).done;
    expect(d.runH * 60).toBeCloseTo(20);
    expect(d.wakeH).toBeNull();
  });

  it("leaves a rest that overlaps the Do's own landing out of the median rest", async () => {
    const b = await timed();
    // It sleeps from 10 to 40 through a landing from 5 to 30, then from 50 to 55 on something else.
    await b.status("running", 0);
    await b.status("ended", 10);
    await b.landing("landed", 5, 30);
    await b.status("running", 40);
    await b.status("ended", 50);
    await b.status("running", 55);
    await b.status("ended", 60);
    await b.close(70);
    const r = await b.record();
    expect(r.wakes.map((h) => h * 60)).toEqual([expect.closeTo(5)]);
  });
});

describe("projectionRecords' rests per todo and arrivals (AFK-3145)", () => {
  const M = 60_000;
  async function timed() {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
    const product = await store.createProduct(`Rests ${randomUUID()}`);
    const t0 = Date.now() - 24 * 60 * M;
    const iso = (min: number) => new Date(t0 + min * M).toISOString();
    const record = () => store.projectionRecords([product.id], iso(60 * 20)).then((m) => m.get(product.id)!);
    return { store, sql, iso, product, record };
  }

  it("sums a todo's rests that ended in a wake, leaving out those on its landing, its Verify, its Inbox item or an error", async () => {
    const b = await timed();
    const todo = await b.store.createTodo(b.product.id, "A thing", BY_HUMAN);
    const quiet = await b.store.createTodo(b.product.id, "Never rested", BY_HUMAN);
    const doOf = async (todoId: string) => {
      const d = await b.store.createSession("todo", todoId, "Do", "do");
      const move = async (s: string, min: number) => {
        const e = await b.store.appendSessionEvent(d.id, "status", { status: s });
        await b.sql("UPDATE session_events SET created_at = ? WHERE session_id = ? AND seq = ?", b.iso(min), d.id, e.seq);
        await b.sql("UPDATE session_moves SET at = ? WHERE session_id = ? AND seq = ?", b.iso(min), d.id, e.seq);
      };
      return { id: d.id, move };
    };
    const { id: doId, move: at } = await doOf(todo.id);
    // Rests: 10–20 counts; 30–40 overlaps its landing; 50–60 its Verify; 70–80 its question card; 90–100 an error began; 110–130 counts.
    for (const [from, to, end] of [[0, 10, "ended"], [20, 30, "ended"], [40, 50, "ended"], [60, 70, "ended"], [80, 90, "error"], [100, 110, "ended"], [130, 140, "ended"]] as const) {
      await at("running", from);
      await at(end, to);
    }
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, ?, 'b', 'abc', 'landed', ?, ?, ?)`,
      randomUUID(), b.product.id, doId, todo.ref, b.iso(31), b.iso(31), b.iso(35),
    );
    await b.sql(
      `INSERT INTO verifications (id, product_id, todo_id, do_session_id, repo_name, branch, head_sha, patch_id, round, state, proof, created_at, ended_at)
       VALUES (?, ?, ?, ?, 'app', 'b', 'abc', 'p', 1, 'passed', 'ran it', ?, ?)`,
      randomUUID(), b.product.id, todo.id, doId, b.iso(52), b.iso(55),
    );
    await b.sql(
      `INSERT INTO inbox_stays (id, key, arrived_at, gone_at, row) VALUES (?, ?, ?, ?, ?)`,
      randomUUID(), `questions:${randomUUID()}`, b.iso(71), b.iso(75), JSON.stringify({ ref: todo.ref, kind: "question" }),
    );
    const { move: quietAt } = await doOf(quiet.id);
    await quietAt("running", 0);
    await quietAt("ended", 10);
    // Landed at 8 and never rested after it (AFK-11673).
    const landedQuiet = await b.store.createTodo(b.product.id, "Landed, never rested", BY_HUMAN);
    const { id: landedQuietDo, move: landedQuietAt } = await doOf(landedQuiet.id);
    await landedQuietAt("running", 0);
    await landedQuietAt("ended", 10);
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, ?, 'b', 'abc', 'landed', ?, ?, ?)`,
      randomUUID(), b.product.id, landedQuietDo, landedQuiet.ref, b.iso(5), b.iso(5), b.iso(8),
    );
    for (const [t, min] of [[todo, 150], [quiet, 20], [landedQuiet, 20]] as const) {
      await b.store.setTodoState(BY_PLATFORM, t.id, "closed", "done");
      await b.sql("UPDATE todos SET closed_at = ? WHERE id = ?", b.iso(min), t.id);
    }
    const r = await b.record();
    const byRef = new Map(r.done.map((x) => [x.ref, x.restH]));
    expect(byRef.get(todo.ref)! * 60).toBeCloseTo(10 + 20);
    expect(byRef.get(quiet.ref)).toBe(0);
    // After its last landing, which ended at 35: only the 110–130 rest, not the 10–20 one before it.
    const afterOf = new Map(r.done.map((x) => [x.ref, x.restAfterH]));
    expect(afterOf.get(todo.ref)! * 60).toBeCloseTo(20);
    expect(afterOf.get(quiet.ref)).toBeNull();
    expect(afterOf.get(landedQuiet.ref)).toBe(0);
  });

  it("reads each landing's hours to the first install or delivery carrying it, from that place's first arrival on", async () => {
    const b = await timed();
    const sha = () => randomUUID().replace(/-/g, "").padEnd(40, "0").slice(0, 40);
    const [s1, s2, s3, s4] = [sha(), sha(), sha(), sha()];
    const land = (commit: string, min: number) =>
      b.sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, landed_sha, created_at, started_at, ended_at)
         VALUES (?, ?, 'app', NULL, 'X-1', 'b', 'abc', 'landed', ?, ?, ?, ?)`,
        randomUUID(), b.product.id, commit, b.iso(min - 1), b.iso(min - 1), b.iso(min),
      );
    // s1 lands before anything ever arrived; s2, s3 and s4 after the first install.
    await land(s1, 0);
    await land(s2, 100);
    await land(s3, 160);
    await land(s4, 400);
    const install = (commit: string, min: number) => b.sql("INSERT INTO installs (version, first_booted_at) VALUES (?, ?)", commit.slice(0, 8), b.iso(min));
    await install(s1, 60);
    // An install of s3 carries s2 and s3; s4 never arrives.
    await install(s3, 220);
    const deliver = (commit: string, min: number) =>
      b.sql(
        `INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, created_at, finished_at)
         VALUES (?, ?, 'hub', ?, 'delivered', '', '', ?, ?)`,
        randomUUID(), b.product.id, commit, b.iso(min - 5), b.iso(min),
      );
    // The hub's first delivery, of s2, comes after s2 landed, so neither s1 nor s2 counts there; s4's carries s3 and s4.
    await deliver(s2, 130);
    await deliver(s4, 430);
    const r = await b.record();
    const of = (target: string) => (r.arrivals ?? []).filter((a) => a.target === target).map((a) => Math.round(a.h * 60)).sort((x, y) => x - y);
    expect(of("install")).toEqual([60, 120]);
    expect(of("hub")).toEqual([30, 270]);
  });
});

describe("projectionRecords' events (AFK-3166)", () => {
  it("reads each standing role's sessions, each Do's start and each deck assembled with when it was due, inside the 14 days", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
    const product = await store.createProduct(`Events ${randomUUID()}`);
    const to = Date.now();
    const iso = (h: number) => new Date(to + h * 3_600_000).toISOString();
    const session = async (altitude: "product" | "todo", attach: string, mode: string, h: number) => {
      const s = await store.createSession(altitude, attach, mode, mode as Parameters<typeof store.createSession>[3]);
      await sql("UPDATE sessions SET created_at = ? WHERE id = ?", iso(h), s.id);
    };
    await session("product", product.id, "tech_lead", -30);
    await session("product", product.id, "tech_lead", -3);
    await session("product", product.id, "verify", -2);
    // Outside the 14 days.
    await session("product", product.id, "ux_manager", -15 * 24);
    const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
    await session("todo", todo.id, "do", -5);
    await sql(
      "INSERT INTO demo_decks (id, product_id, created_at, due_at, assembled_at) VALUES (?, ?, ?, ?, ?)",
      randomUUID(), product.id, iso(-50), iso(-48), iso(-47),
    );
    const r = (await store.projectionRecords([product.id], iso(0))).get(product.id)!;
    expect(r.events).toEqual([
      { event: "deck", at: iso(-47), dueAt: iso(-48) },
      { event: "tech-lead", at: iso(-30), dueAt: null },
      { event: "do", at: iso(-5), dueAt: null },
      { event: "tech-lead", at: iso(-3), dueAt: null },
    ]);
  });
});

describe("liveStretches (AFK-1474)", () => {
  it("reads each Do's live stretches across the products named, cut at its todo's close, with when the todo was filed", async () => {
    const { store, product, todo } = await board();
    const other = await store.createProduct("bar");
    const elsewhere = await store.createTodo(other.id, "Another thing", BY_HUMAN);
    const pause = () => new Promise((r) => setTimeout(r, 20));
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const status = (s: string) => store.appendSessionEvent(doSession.id, "status", { status: s });
    await status("running");
    await pause();
    await status("ended");
    await pause();
    await status("running");
    await pause();
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await pause();
    await status("ended");
    const theirs = await store.createSession("todo", elsewhere.id, "Do", "do");
    await store.appendSessionEvent(theirs.id, "status", { status: "running" });

    const to = new Date(Date.now() + 60_000).toISOString();
    const mine = await store.liveStretches([product.id], to);
    expect(mine).toHaveLength(2);
    const closed = (await store.getTodo(todo.id))!.closedAt!;
    expect(mine.every((x) => x.filedAt === todo.createdAt && x.from < x.to && x.to <= closed)).toBe(true);
    // Both products: the other's Do is still live, so its stretch runs to `to`.
    const both = await store.liveStretches([product.id, other.id], to);
    expect(both).toHaveLength(3);
    expect(both.find((x) => x.filedAt === elsewhere.createdAt)?.to).toBe(to);
    expect(await store.liveStretches([], to)).toEqual([]);
  });
});

describe("doWaitStretches (AFK-2627)", () => {
  it("reads each of a Do's waits for room or a node as one stretch, to its session's next event that is neither a wait nor its size", async () => {
    const { store, product, todo } = await board();
    const pause = () => new Promise((r) => setTimeout(r, 20));
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const line = (l: string) => store.appendSessionEvent(doSession.id, "cell_waiting", { line: l });
    // A toolchain's line is no wait for room.
    await line("waiting for shop's toolchain to build in Local cell");
    await pause();
    const waited = await line("waiting for room in Local cell");
    await pause();
    // The node line after it is the same wait.
    await line("waiting for a node in Local cell");
    await store.appendSessionEvent(doSession.id, "cell_sized", { memoryBytes: 1 });
    await pause();
    const ran = await store.appendSessionEvent(doSession.id, "status", { status: "running" });
    await pause();
    // A second wait, after it ran, is a stretch of its own.
    const again = await line("waiting for room in Local cell");
    await pause();
    await store.appendSessionEvent(doSession.id, "status", { status: "running" });
    // A conversation's wait is not a Do's.
    const explore = await store.createSession("product", product.id, "Explore");
    await store.appendSessionEvent(explore.id, "cell_waiting", { line: "waiting for room in Local cell" });

    const to = new Date(Date.now() + 60_000).toISOString();
    const waits = (await store.doWaitStretches([product.id], to)).sort((a, b) => a.from.localeCompare(b.from));
    const iso = (x: string) => new Date(x).toISOString();
    expect(waits.map((w) => w.from)).toEqual([iso(waited.createdAt), iso(again.createdAt)]);
    expect(waits[0].to).toBe(iso(ran.createdAt));
    expect(waits.every((w) => w.from < w.to && w.to < to)).toBe(true);
    expect(await store.doWaitStretches([], to)).toEqual([]);
  });

  /* The cases its seek-per-neighbour shape could move (AFK-4084): each
     neighbour is judged against the window after its seek. */
  it("counts a previous event before the window as none, and runs a wait with no later event to its end", async () => {
    const { store, todo } = await board();
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const room = await store.appendSessionEvent(doSession.id, "cell_waiting", { line: "waiting for room in Local cell" });
    await new Promise((r) => setTimeout(r, 20));
    const node = await store.appendSessionEvent(doSession.id, "cell_waiting", { line: "waiting for a node in Local cell" });
    // The window starts 16 days before `to`: between the two lines.
    const to = new Date(Date.parse(room.createdAt) + 16 * 86_400_000 + 10).toISOString();
    const waits = await store.doWaitStretches([todo.productId], to);
    const iso = (x: string) => new Date(x).toISOString();
    expect(waits).toEqual([{ from: iso(node.createdAt), to }]);
  });

  it("reads two Dos' interleaved lines as a wait each, each to its own session's next event", async () => {
    const { store, todo } = await board();
    const pause = () => new Promise((r) => setTimeout(r, 20));
    const a = await store.createSession("todo", todo.id, "Do", "do");
    const b = await store.createSession("todo", todo.id, "Do", "do");
    const aWaits = await store.appendSessionEvent(a.id, "cell_waiting", { line: "waiting for room in Local cell" });
    await pause();
    const bWaits = await store.appendSessionEvent(b.id, "cell_waiting", { line: "waiting for room in Local cell" });
    await pause();
    const aRuns = await store.appendSessionEvent(a.id, "status", { status: "running" });
    await pause();
    // b's node line follows its own room line, with a's event between them: still one wait.
    await store.appendSessionEvent(b.id, "cell_waiting", { line: "waiting for a node in Local cell" });
    await pause();
    const bRuns = await store.appendSessionEvent(b.id, "status", { status: "running" });

    const to = new Date(Date.now() + 60_000).toISOString();
    const iso = (x: string) => new Date(x).toISOString();
    const waits = (await store.doWaitStretches([todo.productId], to)).sort((x, y) => x.from.localeCompare(y.from));
    expect(waits).toEqual([
      { from: iso(aWaits.createdAt), to: iso(aRuns.createdAt) },
      { from: iso(bWaits.createdAt), to: iso(bRuns.createdAt) },
    ]);
  });

  /* afk records events on a session whose pod still waits (AFK-8208): a
     relayed peer message above all. Only what shows the pod ran or the
     start ended ends the wait. */
  it("runs a wait past a relayed peer message to the first event that shows the pod ran, and keeps a node line after it in the same wait", async () => {
    const { store, todo } = await board();
    const pause = () => new Promise((r) => setTimeout(r, 20));
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const waited = await store.appendSessionEvent(doSession.id, "cell_waiting", { line: "waiting for room in Local cell" });
    await pause();
    await store.appendSessionEvent(doSession.id, "peer_message_relayed", { from: "afk/do/X-1" });
    await pause();
    await store.appendSessionEvent(doSession.id, "cell_waiting", { line: "waiting for a node in Local cell" });
    await pause();
    await store.appendSessionEvent(doSession.id, "people_known", {});
    await pause();
    const ran = await store.appendSessionEvent(doSession.id, "sdk", { type: "system", subtype: "init" });

    const to = new Date(Date.now() + 60_000).toISOString();
    const iso = (x: string) => new Date(x).toISOString();
    expect(await store.doWaitStretches([todo.productId], to)).toEqual([{ from: iso(waited.createdAt), to: iso(ran.createdAt) }]);
  });

  it.each(["error", "pod_ended", "cell_start"])("ends a wait at %s", async (type) => {
    const { store, todo } = await board();
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const waited = await store.appendSessionEvent(doSession.id, "cell_waiting", { line: "waiting for room in Local cell" });
    await new Promise((r) => setTimeout(r, 20));
    const ended = await store.appendSessionEvent(doSession.id, type, {});
    await new Promise((r) => setTimeout(r, 20));
    await store.appendSessionEvent(doSession.id, "sdk", { type: "system", subtype: "init" });

    const to = new Date(Date.now() + 60_000).toISOString();
    const iso = (x: string) => new Date(x).toISOString();
    expect(await store.doWaitStretches([todo.productId], to)).toEqual([{ from: iso(waited.createdAt), to: iso(ended.createdAt) }]);
  });
});

describe("paceSpend (AFK-1187)", () => {
  it("reads each todo's own and its managers' turns' spend this week and today, with what its lane is read from", async () => {
    const { store, product, todo } = await board();
    const other = await store.createProduct("elsewhere");
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const week = iso(-3 * 86_400_000);
    const day = iso(-3_600_000);

    const filer = await store.createSession("product", product.id, "Explore");
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    await store.recordSpend({ source: "session", costUsd: 4, sessionId: doSession.id, at: iso(-2 * 86_400_000) });
    await store.recordSpend({ source: "session", costUsd: 3, sessionId: doSession.id, at: iso(-60_000) });
    // Before the week: not counted.
    await store.recordSpend({ source: "session", costUsd: 100, sessionId: doSession.id, at: iso(-5 * 86_400_000) });
    await answeredTurn(store, filer.id, [todo.ref], 2, iso(1_000));
    // Closed todos count: what they spent is spent.
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    const theirs = await store.createTodo(other.id, "Not ours", BY_HUMAN);
    const theirDo = await store.createSession("todo", theirs.id, "Do", "do");
    await store.recordSpend({ source: "session", costUsd: 9, sessionId: theirDo.id, at: iso(-60_000) });

    const rows = await store.paceSpend([product.id], week, day, iso(-4 * 86_400_000));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ todoId: todo.id, productId: product.id, creator: "human", incidentAt: null, todayUsd: 5, weekUsd: 9, sevenDaysUsd: 9 });
    // The last 24 hours by the hour each fell in (AFK-1946).
    expect(Object.values(rows[0].hours!).reduce((a, b) => a + b, 0)).toBe(5);
    // The seven days by the hour too, the pace's window (AFK-3595): the 4 two days ago is in them, the week's 100 isn't.
    expect(Object.values(rows[0].weekHours!).reduce((a, b) => a + b, 0)).toBe(9);
    expect(await store.paceSpend([], week, day, week)).toEqual([]);
  });

  it("reads only the products asked for, each at what it spent (AFK-3008)", async () => {
    const { store, product, todo } = await board();
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const second = await store.createProduct("second");
    const third = await store.createProduct("third");
    const secondTodo = await store.createTodo(second.id, "Second's", BY_HUMAN);
    const thirdTodo = await store.createTodo(third.id, "Third's", BY_HUMAN);
    for (const [t, usd] of [[todo, 2], [todo, 3], [secondTodo, 7], [thirdTodo, 11]] as const) {
      const s = await store.createSession("todo", t.id, "Do", "do");
      await store.recordSpend({ source: "session", costUsd: usd, sessionId: s.id, at: iso(-60_000) });
    }

    const rows = await store.paceSpend([product.id, second.id], iso(-86_400_000), iso(-3_600_000), iso(-86_400_000));
    expect(rows.map((r) => [r.productId, r.todoId, r.weekUsd]).sort()).toEqual(
      [[product.id, todo.id, 5], [second.id, secondTodo.id, 7]].sort(),
    );
    const totals = await store.paceTotals([product.id, second.id], iso(-86_400_000), iso(-3_600_000));
    expect(totals.map((p) => [p.productId, p.weekUsd]).sort()).toEqual([[product.id, 5], [second.id, 7]].sort());
    const starts = await store.doStarts([product.id, second.id], iso(-86_400_000));
    expect(starts.map((s) => s.todoId).sort()).toEqual([todo.id, todo.id, secondTodo.id].sort());
  });

  it("reads the lane a Do's start recorded, on its starts and on everything spent on it (AFK-2245, AFK-1945)", async () => {
    const { store, product, todo } = await board();
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const filer = await store.createSession("product", product.id, "Explore");
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    await store.recordStartLane(doSession.id, "roadmap");
    await store.recordSpend({ source: "session", costUsd: 3, sessionId: doSession.id, at: iso(-60_000) });
    await answeredTurn(store, filer.id, [todo.ref], 2, iso(1_000));

    const rows = await store.paceSpend([product.id], iso(-86_400_000), iso(-3_600_000), iso(-86_400_000));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ todoId: todo.id, lane: "roadmap", todayUsd: 5 });
    const starts = await store.doStarts([product.id], iso(-86_400_000));
    expect(starts.map((s) => s.lane)).toEqual(["roadmap"]);
  });
});

describe("a product's whole spend, for the pace (AFK-1946)", () => {
  it("counts every session whose product it is, by the hour over the last 24, and each scheduled kind's runs", async () => {
    const { store, product, todo } = await board();
    const other = await store.createProduct("other");
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const H = 3_600_000;
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const explore = await store.createSession("product", product.id, "Explore");
    const pass = await store.createSession("product", product.id, "UX pass · 20 Oct", "ux_manager");
    const pass2 = await store.createSession("product", product.id, "UX pass · 24 Oct", "ux_manager");
    const theirs = await store.createSession("product", other.id, "Explore");
    await store.recordSpend({ source: "session", costUsd: 4, sessionId: doSession.id, at: iso(-2 * H) });
    await store.recordSpend({ source: "session", costUsd: 6, sessionId: explore.id, at: iso(-30 * H) });
    await store.recordSpend({ source: "session", costUsd: 5, sessionId: explore.id, at: iso(-H) });
    await store.recordSpend({ source: "session", costUsd: 8, sessionId: pass.id, at: iso(-4 * 24 * H) });
    await store.recordSpend({ source: "session", costUsd: 2, sessionId: pass2.id, at: iso(-3 * H) });
    await store.recordSpend({ source: "classifier", costUsd: 1, productId: product.id, at: iso(-H) });
    // Another product's isn't this one's, and eight days ago is out of the week.
    await store.recordSpend({ source: "session", costUsd: 70, sessionId: theirs.id, at: iso(-H) });
    await store.recordSpend({ source: "session", costUsd: 90, sessionId: explore.id, at: iso(-8 * 24 * H) });

    const [total] = await store.paceTotals([product.id], iso(-7 * 24 * H), iso(-24 * H));
    expect(total.weekUsd).toBe(26);
    expect(Object.values(total.hours).reduce((a, b) => a + b, 0)).toBe(12);
    // And by the hour over the seven days (AFK-3595).
    expect(Object.values(total.weekHours).reduce((a, b) => a + b, 0)).toBe(26);
    expect(total.cadenceWeekUsd).toEqual({ "UX pass": 10, Explorations: 11 });
    const runs = await store.cadenceRuns([product.id]);
    expect(runs.map((r) => [r.label, r.usd])).toEqual([
      ["UX pass", 2],
      ["UX pass", 8],
    ]);
    expect(await store.paceTotals([], iso(-H), iso(-H))).toEqual([]);
  });

  it("puts a turn shared over two products' todos on each at its share, so neither's overhead moves (AFK-1947)", async () => {
    const { store, product, todo } = await board();
    const other = await store.createProduct("other");
    expect(other.clientId).toBe(product.clientId);
    const theirs = await store.createTodo(other.id, "Their thing", BY_HUMAN);
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const H = 3_600_000;
    const since = iso(-7 * 24 * H);
    const day = iso(-24 * H);
    const explore = await store.createSession("product", product.id, "Explore");
    await store.recordSpend({ source: "session", costUsd: 3, sessionId: explore.id, at: iso(-2 * H) });
    const overheadOf = async () => {
      const totals = await store.paceTotals([product.id, other.id], since, day);
      const rows = await store.paceSpend([product.id, other.id], since, day, since);
      return Object.fromEntries(
        [product.id, other.id].map((id) => [
          id,
          (totals.find((t) => t.productId === id)?.weekUsd ?? 0) -
            rows.filter((r) => r.productId === id).reduce((n, r) => n + (r.sevenDaysUsd ?? 0), 0),
        ]),
      );
    };
    const before = await overheadOf();
    expect(before).toEqual({ [product.id]: 3, [other.id]: 0 });

    // The product's tech lead answers both todos in one turn: $10, $5 on each.
    const lead = await store.createSession("product", product.id, "Tech lead", "tech_lead");
    await answeredTurn(store, lead.id, [todo.ref, theirs.ref], 10, iso(-H));
    const totals = await store.paceTotals([product.id, other.id], since, day);
    expect(totals.map((t) => [t.productId, t.weekUsd]).sort()).toEqual([[product.id, 8], [other.id, 5]].sort());
    expect(await overheadOf()).toEqual(before);
  });

  it("counts a scheduled kind's turn on a todo as the todo's, not the kind's (AFK-1947)", async () => {
    const { store, product, todo } = await board();
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const H = 3_600_000;
    const pass = await store.createSession("product", product.id, "UX pass · 24 Oct", "ux_manager");
    await store.recordSpend({ source: "session", costUsd: 2, sessionId: pass.id, at: iso(-3 * H) });
    // A turn answering the todo's question: $6, on the todo.
    await answeredTurn(store, pass.id, [todo.ref], 6, iso(-2 * H));
    const [total] = await store.paceTotals([product.id], iso(-7 * 24 * H), iso(-24 * H));
    expect(total.weekUsd).toBe(8);
    expect(total.cadenceWeekUsd).toEqual({ "UX pass": 2 });
  });
});

/** A past demo's titles, as AFK-455 gave them until AFK-1955 retired the recurring deck: its sessions keep them. */
const demoHour = (d: { dueAt: string | null; createdAt: string }) => format(new Date(d.dueAt ?? d.createdAt), "d MMM HH:mm");
const preparingDemoTitle = (d: { dueAt: string | null; createdAt: string }) => `Preparing the ${demoHour(d)} demo`;
const startedDemoTitle = (d: { dueAt: string | null; createdAt: string; assemblySessionId: string | null }) =>
  d.assemblySessionId ? `The ${demoHour(d)} demo` : "A demo without a deck";

describe("the scheduled kinds' titles (AFK-1947)", () => {
  it("match the titles each scheduled wake gives its session, so a renamed wake fails here rather than moving its cost into the rest", async () => {
    const { PASS_LABEL, architecturePassTitle } = await import("../domain/sessions");
    const { wakeTitle } = await import("../wakes");
    const at = new Date("2026-10-25T09:00:00.000Z");
    const deck = { dueAt: at.toISOString(), createdAt: at.toISOString() };
    const like = (title: string, pattern: string) => new RegExp(`^${pattern.split("%").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(title);
    const kindOf = (title: string) => CADENCE_TITLES.filter((c) => like(title, c.pattern)).map((c) => [c.label, c.part]);
    expect(kindOf(architecturePassTitle(at))).toEqual([["Codebase pass", "Codebase pass"]]);
    expect(kindOf(wakeTitle(PASS_LABEL.ux, at))).toEqual([["UX pass", "UX pass"]]);
    expect(kindOf(wakeTitle(PASS_LABEL.security, at))).toEqual([["Security pass", "Security pass"]]);
    expect(kindOf(preparingDemoTitle(deck))).toEqual([["Demo", "preparation"]]);
    expect(kindOf(startedDemoTitle({ ...deck, assemblySessionId: "s" }))).toEqual([["Demo", "demo"]]);
    expect(kindOf(startedDemoTitle({ ...deck, assemblySessionId: null }))).toEqual([["Demo", "demo"]]);
    expect([...new Set(CADENCE_TITLES.map((c) => c.label))]).toEqual([...CADENCE_LABELS]);
  });

  it("price a demo by its preparation and the demo, and never an exploration that names itself like one", async () => {
    const { store, product } = await board();
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const H = 3_600_000;
    const { overheadRate } = await import("../pace");
    const deck = (day: number) => ({ dueAt: iso(-day * 24 * H), createdAt: iso(-day * 24 * H), assemblySessionId: "s" });
    const prep = await store.createSession("product", product.id, preparingDemoTitle(deck(0)), "product_manager");
    const demo = await store.createSession("product", product.id, startedDemoTitle(deck(0)), "product_manager");
    const bare = await store.createSession("product", product.id, startedDemoTitle({ ...deck(2), assemblySessionId: null }), "product_manager");
    const named = await store.createSession("product", product.id, "The pace demo");
    await store.recordSpend({ source: "session", costUsd: 20, sessionId: prep.id, at: iso(-3 * H) });
    await store.recordSpend({ source: "session", costUsd: 6, sessionId: demo.id, at: iso(-2 * H) });
    await store.recordSpend({ source: "session", costUsd: 4, sessionId: named.id, at: iso(-H) });
    await store.recordSpend({ source: "session", costUsd: 10, sessionId: bare.id, at: iso(-48 * H) });
    const [total] = await store.paceTotals([product.id], iso(-7 * 24 * H), iso(-24 * H));
    expect(total.cadenceWeekUsd).toEqual({ Demo: 36, Explorations: 4 });
    const runs = await store.cadenceRuns([product.id]);
    expect(runs.map((r) => [r.label, r.part, r.usd]).sort()).toEqual([["Demo", "demo", 10], ["Demo", "demo", 6], ["Demo", "preparation", 20]]);
    // A cycle every 2 days: the preparation's $20 and the demos' median, $8, together.
    const rate = overheadRate({ intervals: { Demo: 2 }, runs, overheadWeekUsd: 40, cadenceWeekUsd: total.cadenceWeekUsd });
    expect(rate.byKind).toEqual({ Demo: 14, Explorations: 4 / 7, rest: 0 });
  });
});

describe("a Do's Verify spends on its todo (AFK-1748)", () => {
  async function verified() {
    const { store, product, todo } = await board();
    const t0 = Date.now();
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const verify = await store.createSession("product", product.id, "Verify", "verify");
    const v = await store.createVerification({
      productId: product.id, todoId: todo.id, doSessionId: doSession.id, repoName: "shop", branch: "b",
      headSha: "a".repeat(40), patchId: "p1", messagesId: "m".repeat(64), round: 1, proof: "ran it", disputes: [], rulings: [],
    });
    await store.startVerification(v.id, verify.id);
    // A release or plan Verify names no round: it stays on its product.
    const release = await store.createSession("product", product.id, "Verify", "verify");
    const rr = await store.createRangeReview({
      productId: product.id, chain: "hub", target: "hub", ranges: [{ repo: "shop", from: "a", to: "b", commits: 1 }], askedBy: null,
    });
    await store.startRangeReviewRow(rr.id, release.id);
    await store.recordSpend({ source: "session", costUsd: 4, sessionId: doSession.id, at: iso(-60_000) });
    await store.recordSpend({ source: "session", costUsd: 3, sessionId: verify.id, at: iso(-30_000) });
    await store.recordSpend({ source: "session", costUsd: 20, sessionId: release.id, at: iso(-30_000) });
    return { store, product, todo, v, iso, verify };
  }

  it("counts in pace and the projection's record", async () => {
    const { store, product, todo, iso } = await verified();
    const rows = await store.paceSpend([product.id], iso(-86_400_000), iso(-3_600_000), iso(-86_400_000));
    expect(rows).toEqual([expect.objectContaining({ todoId: todo.id, todayUsd: 7, weekUsd: 7 })]);
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    const record = await store.projectionRecords([product.id], iso(60_000)).then((m) => m.get(product.id)!);
    expect(record.done[0]).toMatchObject({ ref: todo.ref, doUsd: 7 });
  });

  it("is on its todo on Spend, as kind todos and job verify", async () => {
    const { store, product, todo } = await verified();
    expect((await store.spendTotal({ todoId: todo.id })).costUsd).toBe(7);
    const byJob = await store.rollupSpend({ by: ["todo", "kind", "job"], productId: product.id });
    expect(byJob).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ todoId: todo.id, kind: "todos", job: "verify", costUsd: 3 }),
        expect.objectContaining({ todoId: todo.id, kind: "todos", job: null, costUsd: 4 }),
        expect.objectContaining({ todoId: null, kind: "explorations", job: "verify_range", costUsd: 20 }),
      ]),
    );
  });

  it("reads every round with a verdict of a change that reached one in the window", async () => {
    const { store, product, todo, v, iso } = await verified();
    await store.endVerification(v.id, "sent_back", [], null);
    const doSession = (await store.verificationsOf(todo.id))[0].doSessionId;
    const again = await store.createVerification({
      productId: product.id, todoId: todo.id, doSessionId: doSession, repoName: "shop", branch: "b",
      headSha: "b".repeat(40), patchId: "p2", messagesId: "m".repeat(64), round: 2, proof: "fixed", disputes: [], rulings: [],
    });
    await store.endVerification(again.id, "passed", [], null);
    const lapsed = await store.createVerification({
      productId: product.id, todoId: todo.id, doSessionId: doSession, repoName: "shop", branch: "b",
      headSha: "c".repeat(40), patchId: "p3", messagesId: "m".repeat(64), round: 3, proof: "", disputes: [], rulings: [],
    });
    await store.endVerification(lapsed.id, "lapsed", [], null);
    const rounds = await store.verdictRoundsFor(iso(-60_000), iso(60_000));
    expect(rounds.map((r) => r.state)).toEqual(["sent_back", "passed"]);
    expect(await store.verdictRoundsFor(iso(30_000), iso(60_000))).toEqual([]);
  });
});
