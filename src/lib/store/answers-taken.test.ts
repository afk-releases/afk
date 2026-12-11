import { describe, expect, it, vi } from "vitest";
import { BY_HUMAN } from "../domain/todos";
import { openPgDb } from "./connection";
import { makeDeferredQuestions } from "./deferred-questions";
import { makeDoMessages } from "./do-messages";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";
import { makeSessions } from "./sessions";

// These open PGlite whatever the suite runs on, and a store's DDL there
// takes longer than a test is otherwise given under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A tell that names the message or call it went in (AFK-10649): heard at
 * the runner's frame for that message, or the CLI's result of that call,
 * whichever path stores it, and never by a `requesting` stored after it;
 * a tell that names none keeps the time rule. An adopting server puts back
 * what was told in a message its runner never received.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";
const HASH = "a runner's hash";
const REQUESTING = { type: "system", subtype: "status", status: "requesting" };
const IN = "6f1d2c1e-8f0a-4d7e-9b51-0c2f6a8e1d37";
const OTHER = "0b9e7a2d-3c44-4f5a-8a61-7d2e9c0f4b18";
const taken = (uuid: string) => ({ type: "system", subtype: "afk_taken", uuid });
const result = (toolUseId: string, isError = false) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Columns", ...(isError ? { is_error: true } : {}) }] },
});

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), {
    migrate: runPgMigrations,
    guard: scanGuard,
  });
  const identity = makeIdentity(db);
  return {
    db,
    products: makeProducts(db, identity, () => false),
    sessions: makeSessions(db, identity),
    questions: makeDeferredQuestions(db),
    messages: makeDoMessages(db),
  };
}

type Store = ReturnType<typeof open>;

/** A todo with a Do on it, and a sitting answer to the Do's own question, untold. */
async function aDo(store: Store) {
  const product = await store.products.createProduct(`Taken ${Math.random()}`);
  const todo = await store.products.createTodo(product.id, "Asked", BY_HUMAN);
  const doRow = await store.sessions.createSession("todo", todo.id, "Do", "do");
  await store.sessions.setSessionRunner(doRow.id, HASH);
  const q = await store.questions.deferQuestion({ productId: product.id, todoId: todo.id, sessionId: doRow.id, question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] });
  await store.questions.answerDeferredQuestion(q.id, ["Yes"], null);
  return { product, todo, doRow, q };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const heardAt = async (store: Store, id: string) => (await store.questions.getDeferredQuestion(id))?.heardAt ?? null;
const savedHeard = async (store: Store, id: string) =>
  ((await store.db.prepare("SELECT heard_at FROM do_messages WHERE id = ?").get(id)) as { heard_at: unknown } | undefined)?.heard_at ?? null;

describe("a tell heard at the engine's own word (AFK-10649)", () => {
  it("is not heard by a request stored after it, only by its message's frame, on the runner's path", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    expect(await store.questions.markDeferredTold(q.id, doRow.id, IN)).toBe(true);
    const words = await store.messages.saveDoMessage(todo.id, null, "Plan: files a and b.", { type: "peer_message_revived", payload: {} });
    expect(await store.messages.markDoMessageTold(words.id, doRow.id, IN)).toBe(true);
    await tick();
    // Store lag: a request begun before the tell, stored after it.
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 1, message: REQUESTING }]);
    expect(await heardAt(store, q.id)).toBeNull();
    expect(await savedHeard(store, words.id)).toBeNull();
    // Another message's frame marks nothing of this one.
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 2, message: taken(OTHER) }]);
    expect(await heardAt(store, q.id)).toBeNull();
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 3, message: taken(IN) }]);
    expect(await heardAt(store, q.id)).not.toBeNull();
    expect(await savedHeard(store, words.id)).not.toBeNull();
    // Heard, nothing goes back at a loss.
    expect(await store.questions.untellUnheardTodoAnswers(todo.id, doRow.id, null)).toBe(0);
  });

  it("is heard at its frame on the in-process path, and only for the session it was told to", async () => {
    const store = open();
    const one = await aDo(store);
    const two = await aDo(store);
    await store.questions.markDeferredTold(one.q.id, one.doRow.id, IN);
    await store.questions.markDeferredTold(two.q.id, two.doRow.id, IN);
    await store.sessions.appendSessionEvent(one.doRow.id, "sdk", taken(IN));
    expect(await heardAt(store, one.q.id)).not.toBeNull();
    expect(await heardAt(store, two.q.id)).toBeNull();
  });

  it("keeps the time rule for a tell that names no message (rule 2.4)", async () => {
    const store = open();
    const { doRow, q } = await aDo(store);
    await store.questions.markDeferredTold(q.id, doRow.id);
    await tick();
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 1, message: REQUESTING }]);
    expect(await heardAt(store, q.id)).not.toBeNull();
  });

  it("puts back told_in with the rest of the tell when it is untold", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    await store.questions.markDeferredTold(q.id, doRow.id, IN);
    expect(await store.questions.untellUnheardTodoAnswers(todo.id, doRow.id, null)).toBe(1);
    const row = (await store.db.prepare("SELECT told_at, told_to, told_in FROM deferred_questions WHERE id = ?").get(q.id)) as Record<string, unknown>;
    expect(row).toEqual({ told_at: null, told_to: null, told_in: null });
  });
});

describe("what was told into a call, heard at that call's result (AFK-10649)", () => {
  it("marks a tell named by its call heard at a result for it, not an error's, and not at a request", async () => {
    const store = open();
    const { doRow } = await aDo(store);
    await store.sessions.tellCall(doRow.id, 10, 2, "toolu_01");
    await tick();
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 1, message: REQUESTING }]);
    const heard = async () =>
      ((await store.db.prepare("SELECT heard_at IS NOT NULL AS heard FROM call_tells WHERE session_id = ? ORDER BY place").all(doRow.id)) as { heard: boolean }[]).map((r) => r.heard);
    expect(await heard()).toEqual([false, false]);
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 2, message: result("toolu_01", true) }]);
    expect(await heard()).toEqual([false, false]);
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 3, message: result("toolu_01") }]);
    expect(await heard()).toEqual([true, true]);
  });

  it("names the next call for an answer told while none was parked, and only one not named yet", async () => {
    const store = open();
    const { doRow } = await aDo(store);
    await store.sessions.tellCall(doRow.id, 11, 1);
    await store.sessions.stampCallTells(doRow.id, [{ eventSeq: 11, place: 0 }], "toolu_02");
    await store.sessions.stampCallTells(doRow.id, [{ eventSeq: 11, place: 0 }], "toolu_03");
    const row = (await store.db.prepare("SELECT tool_use_id FROM call_tells WHERE session_id = ?").get(doRow.id)) as { tool_use_id: string };
    expect(row.tool_use_id).toBe("toolu_02");
  });

  it("reads a tell into the call asked again under its own id as lost until its result is stored", async () => {
    const store = open();
    const { doRow } = await aDo(store);
    // An `origin_answered` on the asker's log, told into call toolu_04.
    const told = await store.sessions.appendSessionEvent(doRow.id, "origin_answered", {
      origin: "AFK-1",
      originSessionId: "holder",
      question: { question: "Ship it?" },
      answer: "Yes",
      labels: ["Yes"],
      why: "ready",
    });
    await store.sessions.tellCall(doRow.id, told.seq, 1, "toolu_04");
    expect(await store.sessions.lostAnswersFor(doRow.id, ["Ship it?"])).toEqual([]);
    expect(await store.sessions.lostAnswersFor(doRow.id, ["Ship it?"], "toolu_05")).toEqual([]);
    expect((await store.sessions.lostAnswersFor(doRow.id, ["Ship it?"], "toolu_04")).map((u) => u.items[0].question)).toEqual(["Ship it?"]);
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 1, message: result("toolu_04") }]);
    expect(await store.sessions.lostAnswersFor(doRow.id, ["Ship it?"], "toolu_04")).toEqual([]);
  });
});

describe("what an adopted runner never received (AFK-10649)", () => {
  it("is put back untold: a message not in the hello's list or held here, told before the read", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    const kept = await store.messages.saveDoMessage(todo.id, null, "Still queued in the runner.", { type: "peer_message_revived", payload: {} });
    const call = await store.messages.saveDoMessage(todo.id, null, "Told the time rule's way.", { type: "peer_message_revived", payload: {} });
    await store.questions.markDeferredTold(q.id, doRow.id, IN);
    await store.messages.markDoMessageTold(kept.id, doRow.id, OTHER);
    await store.messages.markDoMessageTold(call.id, doRow.id);
    await tick();
    const before = new Date().toISOString();
    expect(await store.sessions.untellUnreceived(doRow.id, [OTHER], before)).toEqual({ answers: [q.id], saved: [], held: [] });
    expect((await store.questions.getDeferredQuestion(q.id))?.toldAt).toBeNull();
    // Once is enough: nothing is left to put back.
    expect(await store.sessions.untellUnreceived(doRow.id, [OTHER], before)).toEqual({ answers: [], saved: [], held: [] });
  });

  it("leaves a tell made after the read, and one heard", async () => {
    const store = open();
    const { doRow, q } = await aDo(store);
    const before = new Date(Date.now() - 60_000).toISOString();
    await store.questions.markDeferredTold(q.id, doRow.id, IN);
    expect(await store.sessions.untellUnreceived(doRow.id, [], before)).toEqual({ answers: [], saved: [], held: [] });
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 1, message: taken(IN) }]);
    expect(await store.sessions.untellUnreceived(doRow.id, [], new Date(Date.now() + 60_000).toISOString())).toEqual({ answers: [], saved: [], held: [] });
  });
});
