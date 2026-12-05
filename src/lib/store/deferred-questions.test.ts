import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

/**
 * The deferred questions' stamps are claims (AFK-654): on Postgres two
 * deliveries can read the same unstamped rows between their store calls, so
 * each stamp says whether this call made it, and the caller acts only on
 * what it claimed.
 */
async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("claims");
  const todo = await store.createTodo(product.id, "Bookings", { creator: "human" });
  const doSession = await store.createSession("todo", todo.id, "Do", "do");
  const role = await store.createSession("product", product.id, "Ops", "ops_manager");
  const question = {
    productId: product.id,
    todoId: todo.id,
    sessionId: doSession.id,
    question: "Which tier?",
    options: [{ label: "stg" }, { label: "prd" }],
  };
  return { store, product, todo, doSession, role, question };
}

describe("claims on deferred questions (AFK-654)", () => {
  it("tells an answer once, and again only once untold", async () => {
    const { store, question, doSession } = await board();
    const q = await store.deferQuestion(question);
    await store.answerDeferredQuestion(q.id, ["stg"], null);
    const claims = await Promise.all([store.markDeferredTold(q.id, doSession.id), store.markDeferredTold(q.id, doSession.id)]);
    expect(claims.sort()).toEqual([false, true]);
    await store.markDeferredUntold(q.id);
    expect(await store.markDeferredTold(q.id, doSession.id)).toBe(true);
  });

  it("delivers a held question to one role session, and to another only once re-held", async () => {
    const { store, question, role } = await board();
    const other = await store.createSession("product", question.productId, "Ops again", "ops_manager");
    const q = await store.holdQuestion({ ...question, heldFor: "ops_manager" });
    const claims = await Promise.all([store.markHeldDelivered(q.id, role.id), store.markHeldDelivered(q.id, other.id)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const to = claims[0] ? role.id : other.id;
    expect((await store.getDeferredQuestion(q.id))!.deliveredTo).toBe(to);
    expect(await store.undeliveredHeldQuestions()).toEqual([]);
    expect(await store.rehold(q.id, to)).toBe(true);
    expect(await store.markHeldDelivered(q.id, other.id)).toBe(true);
    expect((await store.getDeferredQuestion(q.id))!.deliveredTo).toBe(other.id);
  });

  /* AFK-12334: a settle of a dead holder racing another, or the next
     session's delivery, takes back or forwards only a row that holder
     still holds. */
  it("holds again and settles a row only for the holder that still holds it (AFK-12334)", async () => {
    const { store, question, role } = await board();
    const other = await store.createSession("product", question.productId, "Ops again", "ops_manager");
    const q = await store.holdQuestion({ ...question, heldFor: "ops_manager", deliveredTo: role.id });
    expect(await store.rehold(q.id, role.id)).toBe(true);
    expect(await store.markHeldDelivered(q.id, other.id)).toBe(true);
    // The dead holder's second settle comes too late for either write.
    expect(await store.rehold(q.id, role.id)).toBe(false);
    const forward = { labels: [], typed: null, by: "the ops manager", why: "it stopped without settling it", forwarded: true };
    expect(await store.settleHeldQuestion(q.id, forward, role.id)).toBeNull();
    expect((await store.getDeferredQuestion(q.id))!).toMatchObject({ deliveredTo: other.id, answeredAt: null });
    expect(await store.settleHeldQuestion(q.id, forward, other.id)).toMatchObject({ forwardedBy: "the ops manager" });
  });

  it("names each holder of an unsettled row whose session reads ended or error (AFK-12334)", async () => {
    const { store, question, role } = await board();
    const ended = await store.createSession("product", question.productId, "Ops ended", "ops_manager");
    const idle = await store.createSession("product", question.productId, "Ops idle", "ops_manager");
    await store.holdQuestion({ ...question, heldFor: "ops_manager", deliveredTo: role.id });
    await store.holdQuestion({ ...question, question: "Which day?", heldFor: "ops_manager", deliveredTo: ended.id });
    await store.holdQuestion({ ...question, question: "Which hour?", heldFor: "ops_manager", deliveredTo: idle.id });
    const settled = await store.holdQuestion({ ...question, question: "Which week?", heldFor: "ops_manager", deliveredTo: ended.id });
    await store.settleHeldQuestion(settled.id, { labels: ["stg"], typed: null, by: "the ops manager", why: null, forwarded: false });
    await store.setSessionStatus(role.id, "error");
    await store.setSessionStatus(ended.id, "ended");
    await store.setSessionStatus(idle.id, "idle");
    const gone = await store.goneHolders();
    expect(gone.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [{ id: role.id, status: "error" }, { id: ended.id, status: "ended" }].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });
});

/**
 * A question asked again while held keeps one copy (AFK-13163): a Do moved
 * to another pod asks what its last life held, and a second open row beside
 * the first left the role's answer by header applying to neither.
 */
describe("a held question asked again (AFK-13163)", () => {
  it("keeps the open copy, moving it to the holder the new hold names", async () => {
    const { store, question, role, todo } = await board();
    const next = await store.createSession("product", question.productId, "Ops again", "ops_manager");
    const first = await store.holdQuestion({ ...question, header: "Tier", heldFor: "ops_manager", deliveredTo: role.id });
    expect((await store.holdQuestion({ ...question, header: "Tier", heldFor: "ops_manager", deliveredTo: role.id })).id).toBe(first.id);
    // Waiting for the role, a hold names no holder, and the copy stays where it is.
    expect(await store.holdQuestion({ ...question, header: "Tier", heldFor: "ops_manager" })).toMatchObject({ id: first.id, deliveredTo: role.id });
    expect(await store.holdQuestion({ ...question, header: "Tier", heldFor: "ops_manager", deliveredTo: next.id })).toMatchObject({ id: first.id, deliveredTo: next.id });
    expect((await store.heldQuestionsFor(todo.id)).map((q) => q.id)).toEqual([first.id]);
  });

  it("holds anew a copy that differs in what its holder answers from, or one already settled", async () => {
    const { store, question, todo } = await board();
    const first = await store.holdQuestion({ ...question, heldFor: "ops_manager" });
    const reworded = await store.holdQuestion({ ...question, options: [{ label: "stg" }, { label: "prd" }, { label: "both" }], heldFor: "ops_manager" });
    const headed = await store.holdQuestion({ ...question, header: "Tier", heldFor: "ops_manager" });
    const elsewhere = await store.holdQuestion({ ...question, heldFor: "tech_lead" });
    const asFiler = await store.holdQuestion({ ...question, heldFor: "ops_manager", heldOrigin: true });
    const command = { title: "Which tier?", why: "w", command: "echo stg", productId: question.productId, ref: null };
    const asCommand = await store.holdQuestion({ ...question, heldFor: "ops_manager", command });
    const asCard = await store.holdQuestion({ ...question, heldFor: "ops_manager", card: { tool: "draft", proposal: {} } });
    const several = await store.holdQuestion({ ...question, heldFor: "ops_manager", multiSelect: true });
    const ids = [first.id, reworded.id, headed.id, elsewhere.id, asFiler.id, asCommand.id, asCard.id, several.id];
    expect(new Set(ids).size).toBe(ids.length);
    await store.settleHeldQuestion(first.id, { labels: ["stg"], typed: null, by: "the ops manager", why: null, forwarded: false });
    const again = await store.holdQuestion({ ...question, heldFor: "ops_manager" });
    expect(again.id).not.toBe(first.id);
    expect((await store.heldQuestionsFor(todo.id)).map((q) => q.id).sort()).toEqual([...ids.slice(1), again.id].sort());
  });
});

/**
 * A stored batch is a chain (AFK-761): its answers are told only once
 * nothing in it is still open, so the asker resumes once per batch, and a
 * row stored before batches is a batch of one.
 */
describe("a stored batch (AFK-761)", () => {
  it("holds a batch's answers until its last question is settled", async () => {
    const { store, todo, doSession, question } = await board();
    const batchId = crypto.randomUUID();
    const first = await store.deferQuestion({ ...question, batchId, position: 0 });
    const second = await store.deferQuestion({ ...question, question: "Which region?", batchId, position: 1 });
    const alone = await store.deferQuestion({ ...question, question: "Which owner?" });

    await store.answerDeferredQuestion(first.id, ["stg"], null);
    await store.answerDeferredQuestion(alone.id, ["prd"], null);
    expect((await store.untoldDeferredAnswersFor(todo.id)).map((q) => q.id)).toEqual([alone.id]);
    expect((await store.untoldDeferredAnswersOfSession(doSession.id)).map((q) => q.id)).toEqual([alone.id]);
    await store.markDeferredTold(alone.id, doSession.id);
    expect(await store.todosOwedAnswers([todo.id])).toEqual(new Set());

    await store.withdrawDeferredQuestion(second.id, "it assumed stg, and you answered prd");
    expect((await store.untoldDeferredAnswersFor(todo.id)).map((q) => q.id)).toEqual([first.id]);
    expect(await store.todosOwedAnswers([todo.id])).toEqual(new Set([todo.id]));
    expect((await store.deferredBatch(batchId)).map((q) => [q.id, q.position, q.withdrawnReason])).toEqual([
      [first.id, 0, null],
      [second.id, 1, "it assumed stg, and you answered prd"],
    ]);
  });
});

describe("a deferred question's design (AFK-848)", () => {
  it("keeps the pinned design, stored or held, and reads an old row's as none", async () => {
    const { store, question, role } = await board();
    const pin = { id: "0b5c7e2a-4b6f-4c1a-9a3e-2f1d8c7b6a50", version: 4, board: "boards/home.html" };
    expect((await store.deferQuestion({ ...question, design: pin })).design).toEqual(pin);
    expect(
      (await store.holdQuestion({ ...question, heldFor: "ops_manager", deliveredTo: role.id, design: pin })).design,
    ).toEqual(pin);
    const old = await store.deferQuestion({ ...question, canvasUrl: "https://claude.ai/design/p/1" });
    expect(old).toMatchObject({ design: null, canvasUrl: "https://claude.ai/design/p/1" });
  });
});

describe("a client session's question (AFK-8606)", () => {
  async function atClient() {
    const { store, product } = await board();
    const client = await store.createClient(`Client ${Math.random().toString(36).slice(2)}`);
    const session = await store.createSession("client", client.id, "Exploration");
    const question = { productId: null, clientId: client.id, todoId: null, sessionId: session.id, question: "Which product first?", options: [{ label: "The till" }, { label: "The bookings" }] };
    return { store, product, client, session, question };
  }

  it("stores a question naming its client and no product, and reads it back at the client alone", async () => {
    const { store, product, client, question } = await atClient();
    const q = await store.deferQuestion(question);
    expect(q).toMatchObject({ productId: null, clientId: client.id });
    expect((await store.listOpenClientQuestions(client.id)).map((r) => r.id)).toEqual([q.id]);
    expect((await store.clientQuestionsByText(client.id, "Which product first?")).map((r) => r.id)).toEqual([q.id]);
    expect(await store.listOpenDeferredQuestions(product.id)).toEqual([]);
    await store.answerDeferredQuestion(q.id, ["The till"], null);
    expect(await store.listOpenClientQuestions(client.id)).toEqual([]);
  });

  it("refuses a row naming both a product and a client, or neither", async () => {
    const { store, product, question } = await atClient();
    await expect(store.deferQuestion({ ...question, productId: product.id })).rejects.toThrow(/exactly one of a product and a client/);
    await expect(store.deferQuestion({ ...question, clientId: null })).rejects.toThrow(/exactly one of a product and a client/);
  });

  it("keeps a product's question as it was, naming no client", async () => {
    const { store, product, todo, doSession } = await board();
    const q = await store.deferQuestion({ productId: product.id, todoId: todo.id, sessionId: doSession.id, question: "Which tier?", options: [{ label: "stg" }] });
    expect(q).toMatchObject({ productId: product.id, clientId: null });
    expect((await store.listOpenDeferredQuestions(product.id)).map((r) => r.id)).toEqual([q.id]);
  });
});
