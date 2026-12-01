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
 * Whether a Do heard what it was told is recorded once, beside what it was
 * told (AFK-9860): `told_to` and `heard_at` on a held, sitting or saved row,
 * and `call_tells` for what a holder told into a call. A request the told
 * session's runner begins after the tell (`requesting`) marks it heard,
 * through either path that stores `sdk` messages; a loss before it puts it
 * back. A row the release before told names no session, and is read as that
 * release read it, by when the Do last began a turn.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";
const HASH = "a runner's hash";
const REQUESTING = { type: "system", subtype: "status", status: "requesting" };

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
  const product = await store.products.createProduct(`Heard ${Math.random()}`);
  const todo = await store.products.createTodo(product.id, "Asked", BY_HUMAN);
  const doRow = await store.sessions.createSession("todo", todo.id, "Do", "do");
  await store.sessions.setSessionRunner(doRow.id, HASH);
  const q = await store.questions.deferQuestion({ productId: product.id, todoId: todo.id, sessionId: doRow.id, question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] });
  await store.questions.answerDeferredQuestion(q.id, ["Yes"], null);
  return { product, todo, doRow, q };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const heardAt = async (store: Store, id: string) => (await store.questions.getDeferredQuestion(id))?.heardAt ?? null;

describe("the heard record (AFK-9860)", () => {
  it("marks a told answer heard once its session's runner begins a request after the tell, by either path", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    expect(await store.questions.markDeferredTold(q.id, doRow.id)).toBe(true);
    const words = await store.messages.saveDoMessage(todo.id, null, "Plan: files a and b.", { type: "peer_message_revived", payload: {} });
    expect(await store.messages.markDoMessageTold(words.id, doRow.id)).toBe(true);
    await tick();
    // Some other message is no request.
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 1, message: { type: "assistant", message: { content: [] } } }]);
    expect(await heardAt(store, q.id)).toBeNull();
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 2, message: REQUESTING }]);
    expect(await heardAt(store, q.id)).not.toBeNull();
    // Heard, saved words aren't put back at a loss.
    expect(await store.messages.untellUnheardDoMessages(todo.id, doRow.id, null)).toBe(0);

    // The in-process path, an event stored on its own.
    const other = await aDo(store);
    await store.questions.markDeferredTold(other.q.id, other.doRow.id);
    await tick();
    await store.sessions.appendSessionEvent(other.doRow.id, "sdk", REQUESTING);
    expect(await heardAt(store, other.q.id)).not.toBeNull();
  });

  it("leaves unheard what was told after the request began, and what was told in its millisecond", async () => {
    const store = open();
    const { doRow, q } = await aDo(store);
    // A request stored before the tell: the words were not in it.
    await store.sessions.appendSessionEvent(doRow.id, "sdk", REQUESTING);
    await store.questions.markDeferredTold(q.id, doRow.id);
    expect(await heardAt(store, q.id)).toBeNull();
    // A tie at the millisecond reads as unheard.
    const told = (await store.questions.getDeferredQuestion(q.id))!.toldAt!;
    expect(await store.sessions.markHeard(doRow.id, new Date(told).toISOString())).toBe(0);
    expect(await store.sessions.markHeard(doRow.id, new Date(Date.parse(told) + 1).toISOString())).toBe(1);
    expect(await heardAt(store, q.id)).not.toBeNull();
  });

  it("marks only what was told to the session whose runner began the request", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    // A newer Do on the same todo was told it; the older one's runner, adopted, begins a request.
    const newer = await store.sessions.createSession("todo", todo.id, "Do", "do");
    await store.questions.markDeferredTold(q.id, newer.id);
    await tick();
    await store.sessions.appendRunnerDelivery(doRow.id, HASH, [{ seq: 1, message: REQUESTING }]);
    expect(await heardAt(store, q.id)).toBeNull();
    await store.sessions.appendSessionEvent(newer.id, "sdk", REQUESTING);
    expect(await heardAt(store, q.id)).not.toBeNull();
  });

  it("puts back at a loss what the lost Do was told and never heard, and nothing it heard", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    await store.questions.markDeferredTold(q.id, doRow.id);
    expect(await store.questions.untellUnheardTodoAnswers(todo.id, doRow.id, null)).toBe(1);
    expect((await store.questions.getDeferredQuestion(q.id))!.toldAt).toBeNull();
    expect((await store.questions.untoldDeferredAnswersFor(todo.id)).map((r) => r.id)).toEqual([q.id]);
    await store.questions.markDeferredTold(q.id, doRow.id);
    await tick();
    await store.sessions.appendSessionEvent(doRow.id, "sdk", REQUESTING);
    expect(await store.questions.untellUnheardTodoAnswers(todo.id, doRow.id, null)).toBe(0);
  });

  it("reads a row the release before told, naming no session, by when the Do last began a turn", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    const words = await store.messages.saveDoMessage(todo.id, null, "Plan: files a and b.", { type: "peer_message_revived", payload: {} });
    // As the release before wrote them: told, with no told_to.
    await store.db.prepare("UPDATE deferred_questions SET told_at = statement_timestamp() WHERE id = ?").run(q.id);
    await store.db.prepare("UPDATE do_messages SET told_at = statement_timestamp() WHERE id = ?").run(words.id);
    // No request marks it: it names no session.
    await tick();
    await store.sessions.appendSessionEvent(doRow.id, "sdk", REQUESTING);
    expect(await heardAt(store, q.id)).toBeNull();
    // Told before the Do last began a turn: heard, as the release before read it.
    const last = await store.sessions.lastTurnBegun(doRow.id);
    expect(await store.questions.untellUnheardTodoAnswers(todo.id, doRow.id, last)).toBe(0);
    expect(await store.messages.untellUnheardDoMessages(todo.id, doRow.id, last)).toBe(0);
    // Told after it: put back.
    const before = new Date(Date.now() - 60_000).toISOString();
    expect(await store.questions.untellUnheardTodoAnswers(todo.id, doRow.id, before)).toBe(1);
    expect(await store.messages.untellUnheardDoMessages(todo.id, doRow.id, before)).toBe(1);
  });

  it("records a tell into a call by its event and place, heard by a request after it or lost with the runner", async () => {
    const store = open();
    const { doRow } = await aDo(store);
    const forward = await store.sessions.appendSessionEvent(doRow.id, "origin_forwarded", { originSessionId: "h", questions: ["A?", "B?"] });
    await store.sessions.tellCall(doRow.id, forward.seq, 2);
    const rows = async () =>
      (await store.db.prepare("SELECT place, heard_at IS NOT NULL AS heard, lost_at IS NOT NULL AS lost FROM call_tells WHERE session_id = ? ORDER BY place").all(doRow.id)) as {
        place: number;
        heard: boolean;
        lost: boolean;
      }[];
    expect(await rows()).toEqual([{ place: 0, heard: false, lost: false }, { place: 1, heard: false, lost: false }]);
    expect(await store.sessions.loseUnheardCalls(doRow.id)).toBe(2);
    expect(await rows()).toEqual([{ place: 0, heard: false, lost: true }, { place: 1, heard: false, lost: true }]);
    // A lost tell is never heard after.
    await tick();
    await store.sessions.appendSessionEvent(doRow.id, "sdk", REQUESTING);
    expect((await rows()).map((r) => r.heard)).toEqual([false, false]);

    const answer = await store.sessions.appendSessionEvent(doRow.id, "origin_answered", { originSessionId: "h", question: { question: "C?" }, labels: ["x"] });
    await store.sessions.tellCall(doRow.id, answer.seq, 1);
    await tick();
    await store.sessions.appendSessionEvent(doRow.id, "sdk", REQUESTING);
    expect(await store.sessions.loseUnheardCalls(doRow.id)).toBe(0);
    // Once per event.
    await store.sessions.tellCall(doRow.id, answer.seq, 1);
    expect(await rows()).toHaveLength(3);
  });
});

/**
 * The heard write and the untell are each one conditional UPDATE (rule 2.6),
 * so whichever commits second rechecks the row the first changed. PGlite
 * runs one statement at a time, so the interleaving is forced only on a
 * real Postgres: the test holds the row in a transaction of its own, waits
 * until the other side's statement is waiting on that row's lock, and
 * commits (rule 1.2.16).
 */
describe.runIf(realPostgres)("the heard write and the untell of one row at once, on a real Postgres", () => {
  // Read from a connection of its own: the store's waits behind the transaction the test holds.
  async function waitingOnLock(text: string) {
    const driver = await postgresDriver((process.env.AFK_TEST_PG_URL ?? "").replace(/\?.*$/, ""));
    try {
      for (let i = 0; i < 200; i++) {
        const rows = (await driver.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1", [`%${text}%`])).rows;
        if (rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`nothing waited on a lock running ${text}`);
    } finally {
      await driver.close();
    }
  }

  it("leaves a row heard where the heard write commits first, and the untell then puts back nothing", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    await store.questions.markDeferredTold(q.id, doRow.id);
    await tick();
    const driver = await store.db.driver;
    let untold: Promise<number> | null = null;
    await driver.begin(async (tx) => {
      // The heard write, not yet committed, as the untell starts.
      await tx.query("UPDATE deferred_questions SET heard_at = statement_timestamp() WHERE told_to = $1 AND heard_at IS NULL AND told_at < statement_timestamp()", [doRow.id]);
      untold = store.questions.untellUnheardTodoAnswers(todo.id, doRow.id, null);
      await waitingOnLock("UPDATE deferred_questions SET told_at = NULL, told_to = NULL");
    });
    expect(await untold!).toBe(0);
    const row = (await store.questions.getDeferredQuestion(q.id))!;
    expect(row.toldAt).not.toBeNull();
    expect(row.heardAt).not.toBeNull();
  });

  it("leaves a row untold where the untell commits first, and the heard write then marks nothing", async () => {
    const store = open();
    const { todo, doRow, q } = await aDo(store);
    await store.questions.markDeferredTold(q.id, doRow.id);
    await tick();
    const driver = await store.db.driver;
    let heard: Promise<number> | null = null;
    await driver.begin(async (tx) => {
      // The untell, not yet committed, as the request's write starts.
      await tx.query("UPDATE deferred_questions SET told_at = NULL, told_to = NULL WHERE todo_id = $1 AND told_at IS NOT NULL AND heard_at IS NULL AND told_to = $2", [todo.id, doRow.id]);
      heard = store.sessions.markHeard(doRow.id, new Date(Date.now() + 1000).toISOString());
      await waitingOnLock("UPDATE deferred_questions SET heard_at");
    });
    expect(await heard!).toBe(0);
    const row = (await store.questions.getDeferredQuestion(q.id))!;
    expect(row.toldAt).toBeNull();
    expect(row.heardAt).toBeNull();
  });
});
