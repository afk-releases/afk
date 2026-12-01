import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { openPgDb } from "./connection";
import { pgliteDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { scanGuard } from "./scan-guard";
import { makeIdentity } from "./identity";
import { makeSessions } from "./sessions";
import { TEST_DB } from "./test-store";

/**
 * The product manager's *Since you last answered* (AFK-381, AFK-1955): when
 * the user last answered it (`lastUserAnswerAt`) and what the product manager did after it
 * (`productManagerActivity`), both read straight off rows.
 */
async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("shop");
  const pm = await store.createSession("product", product.id, "Sitting", "product_manager");
  return { store, product, pm };
}

describe("lastUserAnswerAt", () => {
  it("is null until the user answers a slide, and ignores the presenter's noted", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const note = await store.addSlide(deck.id, { kind: "note", title: "Opening", line: "What this covers." });
    expect(await store.lastUserAnswerAt(product.id)).toBeNull();
    await store.answerSlide(note.id, "noted", null);
    expect(await store.lastUserAnswerAt(product.id)).toBeNull();
    const journey = await store.addSlide(deck.id, { kind: "journey", title: "Book", line: "A guest books." });
    const answered = await store.answerSlide(journey.id, "redirected", "smaller");
    expect(await store.lastUserAnswerAt(product.id)).toBe(answered.answeredAt);
  });

  it("never crosses products", async () => {
    const { store, product } = await board();
    const other = await store.createProduct("other");
    const deck = await store.createDeck(other.id);
    const s = await store.addSlide(deck.id, { kind: "proposal", title: "P", line: "l" });
    await store.answerSlide(s.id, "accepted", null);
    expect(await store.lastUserAnswerAt(product.id)).toBeNull();
  });

  /* AFK-1955: with no recurring deck, the user answers the product manager
     in the Inbox, and each press there counts. */
  it("counts a proposal answered by a person, and a message from its box", async () => {
    const { store, product } = await board();
    const { design } = await store.publishDesign({
      owner: { productId: product.id },
      manifest: { title: "Account", boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] },
      files: [],
      note: "v1",
      sessionId: null,
    });
    const made = await store.createProposal({ productId: product.id, title: "Account", line: "l", points: [], designId: design.id, version: 1, sessionId: null });
    // The product manager's own reply is not the user answering.
    await store.addProposalMessage(made.id, "agent", "Drawn as asked", { sessionId: null });
    expect(await store.lastUserAnswerAt(product.id)).toBeNull();
    const asked = await store.addProposalMessage(made.id, "person", "Why two tiers?", { person: { id: "person-1", name: "Sam" } });
    expect(await store.lastUserAnswerAt(product.id)).toBe(asked!.at);
    const answered = (await store.answerProposal(made.id, "accepted", null, { id: "person-1", name: "Sam" }))!;
    expect(await store.lastUserAnswerAt(product.id)).toBe(answered.settledAt);
  });

  it("counts a What to place next redirected, and one placed", async () => {
    const { store, product } = await board();
    const asked = (await store.requestPlaceNext(product.id, null, null))!;
    const open = (await store.preparePlaceNext(asked.id, { rows: [], designId: null, designVersion: null, runOutAt: null, perDay: null, sessionId: null }))!;
    expect(await store.lastUserAnswerAt(product.id)).toBeNull();
    const redirected = (await store.redirectPlaceNext(open.id, "Bookings first", { id: "person-1", name: "Sam" }))!;
    expect(await store.lastUserAnswerAt(product.id)).toBe(new Date(redirected.redirects[0].at).toISOString());
    const placed = (await store.settlePlaceNext(open.id, "placed", { by: { id: "person-1", name: "Sam" } }))!;
    expect(await store.lastUserAnswerAt(product.id)).toBe(placed.settledAt);
  });
});

describe("productManagerActivity", () => {
  it("lists what it placed, filed, and did with loose ends routed to it", async () => {
    const { store, product, pm } = await board();
    const filed = await store.createTodo(product.id, "Ticketing", { creator: "agent", sessionId: pm.id });
    const byHand = await store.createTodo(product.id, "Bookings", { creator: "human" });
    const doSession = await store.createSession("todo", byHand.id, "Do", "do");
    await store.appendSessionEvent(pm.id, "todo_readied", { todoIds: [byHand.id] });
    await store.appendSessionEvent(doSession.id, "origin_answered", {
      originSessionId: pm.id,
      question: { question: "The picker shows one month.", loose_end: true },
      answer: "Other",
      why: "Bookings milestone.",
      mine: true,
    });
    // Not a loose end: a question about the work, counted by the route, not listed here.
    await store.appendSessionEvent(doSession.id, "origin_answered", {
      originSessionId: pm.id,
      question: { question: "Which column?" },
      answer: "The first",
    });
    // A loose end some other origin answered.
    await store.appendSessionEvent(doSession.id, "origin_answered", {
      originSessionId: "someone-else",
      question: { question: "Elsewhere", loose_end: true },
    });

    const got = await store.productManagerActivity(product.id, null);
    expect(got.placed.map((r) => r.todoId)).toEqual([byHand.id]);
    expect(got.filed.map((r) => r.todoId)).toEqual([filed.id]);
    expect(got.looseEnds).toEqual([
      expect.objectContaining({
        todoId: byHand.id,
        question: "The picker shows one month.",
        why: "Bookings milestone.",
        taken: true,
      }),
    ]);
  });

  it("reads only what came after the cutoff", async () => {
    const { store, product, pm } = await board();
    await store.createTodo(product.id, "Ticketing", { creator: "agent", sessionId: pm.id });
    await store.appendSessionEvent(pm.id, "todo_readied", { todoIds: ["x"] });
    const got = await store.productManagerActivity(product.id, "2999-01-01T00:00:00.000Z");
    expect(got).toEqual({ placed: [], movedBack: [], filed: [], looseEnds: [] });
  });

  it("reads across every Do and product manager session on the product, and none on another", async () => {
    const { store, product, pm } = await board();
    const pm2 = await store.createSession("product", product.id, "Second sitting", "product_manager");
    const a = await store.createTodo(product.id, "Bookings", { creator: "human" });
    const b = await store.createTodo(product.id, "Ticketing", { creator: "human" });
    const other = await store.createProduct("other");
    const elsewhere = await store.createTodo(other.id, "Elsewhere", { creator: "human" });
    const doA = await store.createSession("todo", a.id, "Do", "do");
    const doB = await store.createSession("todo", b.id, "Do", "do");
    const doElsewhere = await store.createSession("todo", elsewhere.id, "Do", "do");
    const finding = (originSessionId: string, question: string) => ({
      originSessionId,
      question: { question, loose_end: true },
      answer: "Homed",
    });
    await store.appendSessionEvent(pm.id, "todo_readied", { todoIds: [a.id] });
    await store.appendSessionEvent(doB.id, "origin_answered", finding(pm2.id, "First"));
    await store.appendSessionEvent(pm2.id, "todo_readied", { todoIds: [b.id, a.id] });
    await store.appendSessionEvent(doA.id, "origin_answered", finding(pm.id, "Second"));
    // A Do on another product, even answered by this product manager, is not this product's.
    await store.appendSessionEvent(doElsewhere.id, "origin_answered", finding(pm.id, "Other product"));
    // The product manager's own readied mark is on its session; one on a Do is not it.
    await store.appendSessionEvent(doA.id, "todo_readied", { todoIds: [elsewhere.id] });
    // Its placings on the Roadmap (AFK-1190), each saying where, and its moves back saying why.
    await store.appendSessionEvent(pm.id, "epic_placed", { epicId: "e1", at: "front", back: false });
    await store.appendSessionEvent(pm2.id, "epic_placed", { epicId: "e2", at: "out", back: true, why: "Not this cadence" });
    await store.appendSessionEvent(doA.id, "epic_placed", { epicId: "e3", at: "end", back: false });

    const got = await store.productManagerActivity(product.id, null);
    expect(got.placed.map((r) => [r.todoId ?? r.epicId, r.where])).toEqual([
      [a.id, null],
      [b.id, null],
      [a.id, null],
      ["e1", "front"],
    ]);
    expect(got.movedBack).toEqual([expect.objectContaining({ epicId: "e2", why: "Not this cadence", out: true })]);
    expect(got.looseEnds.map((l) => [l.todoId, l.question])).toEqual([
      [b.id, "First"],
      [a.id, "Second"],
    ]);
  });

  /* AFK-899: `created_at` is a clock read, and a clock can step back
     between two writes. Each list keeps the order the events were written. */
  it("lists in the order written, even where the clock stepped back between", async () => {
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
    const sessions = makeSessions(db, makeIdentity(db));
    const pm = await sessions.createSession("product", "p", "Sitting", "product_manager");
    await sessions.appendSessionEvent(pm.id, "todo_readied", { todoIds: ["a"] });
    await sessions.appendSessionEvent(pm.id, "todo_readied", { todoIds: ["b"] });
    await sessions.appendSessionEvent(pm.id, "epic_placed", { epicId: "a", at: "front", back: false });
    await sessions.appendSessionEvent(pm.id, "epic_placed", { epicId: "b", at: "end", back: false });
    await db
      .prepare(
        `UPDATE session_events SET created_at = CASE
           WHEN payload::text LIKE '%"a"%' THEN '2026-10-13T12:00:00.002Z'::timestamptz
           ELSE '2026-10-13T12:00:00.001Z'::timestamptz END
         WHERE session_id = ?`,
      )
      .run(pm.id);

    const got = await sessions.productManagerActivity("p", null);
    expect(got.placed.map((p) => [p.todoId ?? p.epicId, p.where])).toEqual([
      ["a", null],
      ["b", null],
      ["a", "front"],
      ["b", "end"],
    ]);
  });

  it("is empty on a product whose product manager never ran", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("quiet");
    expect(await store.productManagerActivity(product.id, null)).toEqual({
      placed: [],
      movedBack: [],
      filed: [],
      looseEnds: [],
    });
  });
});
