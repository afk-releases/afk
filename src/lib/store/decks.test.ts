import { describe, expect, it } from "vitest";
import { makeDecks } from "./decks";
import { openStore } from "./index";
import { openPgDb } from "./connection";
import { pgliteDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { scanGuard } from "./scan-guard";
import { TEST_DB } from "./test-store";

/**
 * The deck a kick-off is prepared on and presented from (AFK-372, AFK-1955;
 * AFK-376). `createDeck` is insert-only — a deck is never replaced or
 * updated in place, unlike the document it replaced — so the tests below
 * lean on that: two decks for one product are two distinct rows, and the
 * measure and the tool surface both read the most recently inserted one.
 */
/** The deck module alone on its own connection, over products p, p1 and q, to set what no tool writes. */
async function rawDecks() {
  const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
  await db.exec("INSERT INTO products (id, name, slug) VALUES ('p', 'p', 'p'), ('p1', 'p1', 'p1'), ('q', 'q', 'q')");
  return { db, decks: makeDecks(db) };
}

async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("shop");
  return { store, product };
}

describe("createDeck / currentDeckForProduct", () => {
  it("inserts a fresh, empty deck", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    expect(deck.productId).toBe(product.id);
    expect(deck.assembledAt).toBeNull();
    expect(deck.currentSlideId).toBeNull();
    expect(deck.heldAt).toBeNull();
    expect(await store.listSlidesForDeck(deck.id)).toEqual([]);
  });

  it("never replaces an earlier deck — the current one is the most recently inserted", async () => {
    const { store, product } = await board();
    const first = await store.createDeck(product.id);
    const second = await store.createDeck(product.id);
    expect(second.id).not.toBe(first.id);
    expect(await store.getDeck(first.id)).not.toBeNull();
    expect((await store.currentDeckForProduct(product.id))!.id).toBe(second.id);
  });

  it("reads null for a product with no deck yet, and never crosses products", async () => {
    const { store, product } = await board();
    const other = await store.createProduct("other product");
    await store.createDeck(other.id);
    expect(await store.currentDeckForProduct(product.id)).toBeNull();
  });
});

describe("addSlide", () => {
  it("appends at the next position, 0-based", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const a = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "line a" });
    const b = await store.addSlide(deck.id, { kind: "by_eye", title: "B", line: "line b" });
    expect(a.position).toBe(0);
    expect(b.position).toBe(1);
    expect((await store.listSlidesForDeck(deck.id)).map((s) => s.id)).toEqual([a.id, b.id]);
  });

  it("starts a fresh position count on a second deck once the first has nothing left unanswered", async () => {
    const { store, product } = await board();
    const first = await store.createDeck(product.id);
    const a = await store.addSlide(first.id, { kind: "note", title: "x", line: "y" });
    const b = await store.addSlide(first.id, { kind: "note", title: "x2", line: "y2" });
    await store.answerSlide(a.id, "noted", null);
    await store.answerSlide(b.id, "noted", null);

    const second = await store.createDeck(product.id);
    const s = await store.addSlide(second.id, { kind: "note", title: "fresh", line: "z" });
    expect(s.position).toBe(0);
  });

  it("carries canvasUrl and steps through, and leaves them null when not given", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const proposal = await store.addSlide(deck.id, {
      kind: "proposal",
      title: "Bolt-on pricing",
      line: "A per-venue add-on",
      canvasUrl: "https://claude.ai/artifact/abc",
    });
    expect(proposal.canvasUrl).toBe("https://claude.ai/artifact/abc");
    expect(proposal.steps).toBeNull();

    const journey = await store.addSlide(deck.id, {
      kind: "journey",
      title: "Table service",
      line: "Two tills now share one tab",
      steps: ["Open a Tab at table 3", "Ring two lines", "Pay across two tills"],
    });
    expect(journey.steps).toEqual(["Open a Tab at table 3", "Ring two lines", "Pay across two tills"]);
    expect(journey.canvasUrl).toBeNull();
    expect(journey.points).toBeNull();
    expect(journey.design).toBeNull();
  });

  it("keeps a slide's pinned design through an edit (AFK-848)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const pin = { id: "0b5c7e2a-4b6f-4c1a-9a3e-2f1d8c7b6a50", version: 2, board: "boards/home.html" };
    const proposal = await store.addSlide(deck.id, { kind: "proposal", title: "Bolt-on pricing", line: "x", design: pin });
    expect(proposal.design).toEqual(pin);
    const edited = await store.editSlide(deck.id, proposal.id, { title: "Bolt-ons" });
    expect(edited.design).toEqual(pin);
    const redrawn = await store.editSlide(deck.id, proposal.id, { design: { ...pin, version: 3 } });
    expect(redrawn.design).toEqual({ ...pin, version: 3 });
  });

  it("carries points through, and stores an empty list as none (AFK-469)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, {
      kind: "journey",
      title: "Two tills, one tab",
      line: "A table's tab can now be paid from any till.",
      points: ["A tab is the running bill for one table.", "Before this, only the till that opened it could close it."],
    });
    expect(slide.points).toEqual([
      "A tab is the running bill for one table.",
      "Before this, only the till that opened it could close it.",
    ]);
    expect((await store.addSlide(deck.id, { kind: "note", title: "x", line: "y", points: [] })).points).toBeNull();
  });
});

/* AFK-521: the user's own place in the sitting, written by the stage. */
describe("placeInSitting", () => {
  it("sets the deck's current slide, and names no presenter", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "roadmap", title: "Next", line: "Bookings, then ticketing" });

    const { deck: placed, noted } = await store.placeInSitting(deck.id, slide.id);
    expect(placed.currentSlideId).toBe(slide.id);
    expect(placed.presentingSessionId).toBeNull();
    expect(noted).toBeNull();
  });

  it("moves forward past slides nobody has answered, and back again", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const a = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "l" });
    const b = await store.addSlide(deck.id, { kind: "journey", title: "B", line: "l" });
    const c = await store.addSlide(deck.id, { kind: "proposal", title: "C", line: "l" });
    await store.placeInSitting(deck.id, a.id);
    expect((await store.placeInSitting(deck.id, c.id)).deck.currentSlideId).toBe(c.id);
    expect((await store.placeInSitting(deck.id, b.id)).deck.currentSlideId).toBe(b.id);
    expect((await store.getSlide(a.id))!.outcome).toBeNull();
  });

  it("refuses a slide that belongs to a different deck", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const other = await store.createDeck(product.id);
    const foreignSlide = await store.addSlide(other.id, { kind: "hand", title: "Sign the lease", line: "Needs your hand" });
    await expect(async () => await store.placeInSitting(deck.id, foreignSlide.id)).rejects.toThrow(/no slide/);
  });

  /* AFK-379, AFK-371's correction on it: a note has nothing to accept or
   * reject, so moving past one is what answers it — otherwise it would
   * carry forward into every future deck, unanswered, forever. */
  it("answers a note slide 'noted' as the user moves off it, and says so", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const note = await store.addSlide(deck.id, { kind: "note", title: "Covers", line: "What today's demo covers" });
    const next = await store.addSlide(deck.id, { kind: "roadmap", title: "Next", line: "Bookings" });

    await store.placeInSitting(deck.id, note.id);
    expect((await store.getSlide(note.id))!.outcome).toBeNull();

    const { noted } = await store.placeInSitting(deck.id, next.id);
    expect(noted?.id).toBe(note.id);
    const answered = (await store.getSlide(note.id))!;
    expect(answered.outcome).toBe("noted");
    expect(answered.note).toBeNull();
    expect(answered.answeredAt).not.toBeNull();
  });

  it("leaves an already-answered note alone when moving off it", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const note = await store.addSlide(deck.id, { kind: "note", title: "Covers", line: "line" });
    const next = await store.addSlide(deck.id, { kind: "roadmap", title: "Next", line: "line" });
    await store.placeInSitting(deck.id, note.id);
    await store.answerSlide(note.id, "noted", null);
    const answeredAt = (await store.getSlide(note.id))!.answeredAt;

    expect((await store.placeInSitting(deck.id, next.id)).noted).toBeNull();
    expect((await store.getSlide(note.id))!.answeredAt).toBe(answeredAt);
  });

  it("does not auto-answer a non-note slide it moves off", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const journey = await store.addSlide(deck.id, { kind: "journey", title: "Table service", line: "line" });
    const next = await store.addSlide(deck.id, { kind: "roadmap", title: "Next", line: "line" });
    await store.placeInSitting(deck.id, journey.id);

    await store.placeInSitting(deck.id, next.id);
    expect((await store.getSlide(journey.id))!.outcome).toBeNull();
  });
});

/* AFK-521: the session told the sitting is on, and the end, reached once. */
describe("markSittingBriefed and reachSittingEnd", () => {
  it("names the briefed session, and stamps the end only the first time", async () => {
    const { store, product } = await board();
    const session = await store.createSession("product", product.id, "Sitting", "product_manager");
    const deck = await store.createDeck(product.id);
    await store.markSittingBriefed(deck.id, session.id);
    expect((await store.getDeck(deck.id))!.presentingSessionId).toBe(session.id);

    expect(await store.reachSittingEnd(deck.id)).toBe(true);
    const at = (await store.getDeck(deck.id))!.endReachedAt;
    expect(at).not.toBeNull();
    expect(await store.reachSittingEnd(deck.id)).toBe(false);
    expect((await store.getDeck(deck.id))!.endReachedAt).toBe(at);
  });
});

/* AFK-521: `ask_about_slide`'s mark, which holding the deck clears. */
describe("markSlideAsked", () => {
  it("marks and clears, and refuses a slide off the deck", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const other = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "l" });
    const foreign = await store.addSlide(other.id, { kind: "journey", title: "B", line: "l" });
    expect((await store.markSlideAsked(deck.id, slide.id, false)).askedAt).not.toBeNull();
    expect((await store.markSlideAsked(deck.id, slide.id, true)).askedAt).toBeNull();
    await expect(async () => await store.markSlideAsked(deck.id, foreign.id, false)).rejects.toThrow(/no slide/);
  });

  it("clears the marks standing when the deck is held, and takes a new one after", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const a = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "l" });
    const b = await store.addSlide(deck.id, { kind: "journey", title: "B", line: "l" });
    await store.answerSlide(a.id, "rejected", null);
    await store.markSlideAsked(deck.id, a.id, false);
    // A wordless Reject on the last open slide holds the deck at once.
    await store.answerSlide(b.id, "rejected", null);
    expect((await store.getDeck(deck.id))!.heldAt).not.toBeNull();
    expect((await store.getSlide(a.id))!.askedAt).toBeNull();
    expect((await store.markSlideAsked(deck.id, b.id, false)).askedAt).not.toBeNull();
  });
});

/* AFK-411: a slide is corrected in place, field by field, until it is
 * answered; `steps: []` clears them. */
describe("editSlide", () => {
  it("changes only the fields given, and clears steps on an empty list", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, {
      kind: "journey",
      title: "Table service",
      line: "Two tills share a tab.",
      canvasUrl: "https://example.com/old",
      steps: ["Till A: open", "Till B: pay"],
    });

    const edited = await store.editSlide(deck.id, slide.id, { canvasUrl: "https://example.com/new" });
    expect(edited).toMatchObject({
      title: "Table service",
      line: "Two tills share a tab.",
      canvasUrl: "https://example.com/new",
      steps: ["Till A: open", "Till B: pay"],
    });
    expect((await store.editSlide(deck.id, slide.id, { steps: [] })).steps).toBeNull();
  });

  it("writes points, keeps them when not given, and clears them on an empty list (AFK-469)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "by_eye", title: "Tap targets", line: "Can you hit every button?" });

    const withCode = await store.editSlide(deck.id, slide.id, { points: ["Enrolment code: 481 223"] });
    expect(withCode.points).toEqual(["Enrolment code: 481 223"]);
    expect((await store.editSlide(deck.id, slide.id, { line: "Can you hit every button one-handed?" })).points).toEqual([
      "Enrolment code: 481 223",
    ]);
    expect((await store.editSlide(deck.id, slide.id, { points: [] })).points).toBeNull();
  });

  it("refuses a slide on another deck, and one the user answered, but not a noted note", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "note", title: "Covers", line: "Five journeys." });
    const other = await store.createDeck((await store.createProduct("acme-platform")).id);
    await expect(async () => await store.editSlide(other.id, slide.id, { line: "Six journeys." })).rejects.toThrow(/on this deck/);

    await store.answerSlide(slide.id, "noted", null);
    expect((await store.editSlide(deck.id, slide.id, { line: "Six journeys." })).line).toBe("Six journeys.");

    const proposal = await store.addSlide(deck.id, { kind: "proposal", title: "Bolt-on", line: "Per venue." });
    await store.answerSlide(proposal.id, "redirected", "per till");
    await expect(async () => await store.editSlide(deck.id, proposal.id, { line: "Per till." })).rejects.toThrow(/already answered/);
    expect((await store.getSlide(proposal.id))!.line).toBe("Per venue.");
  });
});

describe("deck feedback (AFK-410)", () => {
  it("keeps every line on its deck, in the order given, and leaves the slides alone", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "note", title: "Opening", line: "Six journeys" });
    await store.addDeckFeedback(deck.id, "Slower on the journeys");
    await store.addDeckFeedback(deck.id, "Show the kitchen screen");
    expect((await store.listDeckFeedback(deck.id)).map((f) => f.line)).toEqual([
      "Slower on the journeys",
      "Show the kitchen screen",
    ]);
    expect(await store.listSlidesForDeck(deck.id)).toHaveLength(1);
    expect((await store.getSlide(slide.id))!.outcome).toBeNull();
  });

  it("never crosses decks", async () => {
    const { store, product } = await board();
    const first = await store.createDeck(product.id);
    await store.addDeckFeedback(first.id, "on the first");
    const second = await store.createDeck(product.id);
    expect(await store.listDeckFeedback(second.id)).toEqual([]);
  });
});

describe("answerOpenSlide (AFK-654)", () => {
  it("answers a slide nobody has answered, once: a second answer, or one at the same time, is null and writes nothing", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "proposal", title: "Pricing", line: "A per-venue add-on" });
    const [a, b] = await Promise.all([
      store.answerOpenSlide(slide.id, "accepted", null),
      store.answerOpenSlide(slide.id, "rejected", "not now"),
    ]);
    const won = a ?? b;
    expect([a, b].filter((x) => x === null)).toHaveLength(1);
    expect(await store.getSlide(slide.id)).toMatchObject({ outcome: won!.outcome, note: won!.note });
    // Already answered — by the product manager's overwriting `answerSlide` too.
    await store.answerSlide(slide.id, "redirected", "revisit");
    expect(await store.answerOpenSlide(slide.id, "accepted", null)).toBeNull();
    expect(await store.getSlide(slide.id)).toMatchObject({ outcome: "redirected", note: "revisit" });
  });

  it("holds the deck on its last open slide, as answerSlide does", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "note", title: "a", line: "line a" });
    expect(await store.answerOpenSlide(slide.id, "noted", null)).toMatchObject({ outcome: "noted" });
    expect((await store.getDeck(deck.id))!.heldAt).not.toBeNull();
  });
});

describe("answerSlide", () => {
  it("writes the outcome, the note, and stamps answeredAt", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "proposal", title: "Pricing", line: "A per-venue add-on" });
    expect(slide.outcome).toBeNull();
    expect(slide.answeredAt).toBeNull();

    const answered = await store.answerSlide(slide.id, "redirected", "revisit after bookings");
    expect(answered.outcome).toBe("redirected");
    expect(answered.note).toBe("revisit after bookings");
    expect(answered.answeredAt).not.toBeNull();
  });

  it("accepts 'noted' for a note slide, with no note required", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "note", title: "Return", line: "Up $40 this week" });
    const answered = await store.answerSlide(slide.id, "noted", null);
    expect(answered.outcome).toBe("noted");
    expect(answered.note).toBeNull();
  });

  it("stamps the deck held once its last unanswered slide is answered", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const a = await store.addSlide(deck.id, { kind: "note", title: "a", line: "line a" });
    const b = await store.addSlide(deck.id, { kind: "note", title: "b", line: "line b" });
    await store.answerSlide(a.id, "noted", null);
    expect((await store.getDeck(deck.id))!.heldAt).toBeNull();
    await store.answerSlide(b.id, "noted", null);
    expect((await store.getDeck(deck.id))!.heldAt).not.toBeNull();
  });

  it("never overwrites a deck's held_at once stamped", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "note", title: "a", line: "line a" });
    await store.answerSlide(slide.id, "noted", null);
    const heldAt = (await store.getDeck(deck.id))!.heldAt;
    await store.holdCurrentDeck(product.id);
    expect((await store.getDeck(deck.id))!.heldAt).toBe(heldAt);
  });
});

/*
 * AFK-1955: a deck is only a kick-off, and a kick-off starts empty. The
 * carry of unanswered slides (AFK-380) went with the recurring deck: what a
 * kick-off left unanswered stays on it, its proposals in the Inbox.
 */
describe("createDeck carries nothing (AFK-1955)", () => {
  it("starts empty, at position 0, whatever the deck before it left unanswered, held or not", async () => {
    const { store, product } = await board();
    const first = await store.createDeck(product.id);
    const left = await store.addSlide(first.id, { kind: "proposal", title: "Table service", line: "changed", points: ["p"] });
    await store.addSlide(first.id, { kind: "roadmap", title: "Next", line: "Bookings" });
    await store.addSlide(first.id, { kind: "note", title: "Opening", line: "l" });

    const second = await store.createDeck(product.id);
    expect(await store.listSlidesForDeck(second.id)).toEqual([]);
    const fresh = await store.addSlide(second.id, { kind: "note", title: "fresh", line: "z" });
    expect(fresh.position).toBe(0);
    // The unanswered slide stays where it was, unanswered.
    expect(await store.getSlide(left.id)).toMatchObject({ deckId: first.id, outcome: null, carriedFromSlideId: null });

    await store.addSlide(second.id, { kind: "proposal", title: "Bookings", line: "Take bookings online" });
    await store.holdCurrentDeck(product.id);
    const third = await store.createDeck(product.id);
    expect(await store.listSlidesForDeck(third.id)).toEqual([]);
  });
});

/*
 * `waiting` (AFK-458) was hold_over_slide's, which AFK-3480 took away with
 * the store's holdOverSlide. A past deck's held-over slide still reads.
 */
describe("a slide held over on a past deck (AFK-458)", () => {
  it("is off the sitting: the stage cannot move to it, and the demo cue does not count it", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const a = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "l" });
    await store.addSlide(deck.id, { kind: "journey", title: "B", line: "l" });
    await store.answerSlide(a.id, "waiting", "later");
    expect(await store.deckAttended(deck.id)).toBe(false);
    await expect(async () => await store.placeInSitting(deck.id, a.id)).rejects.toThrow(/held over/);
    expect(await store.demoCueForProduct(product.id)).toBeNull(); // not assembled yet
  });

  it("stays editable, so its record says what is true", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "journey", title: "J", line: "old" });
    await store.addSlide(deck.id, { kind: "note", title: "N", line: "l" });
    await store.answerSlide(slide.id, "waiting", "later");
    expect((await store.editSlide(deck.id, slide.id, { line: "new" })).line).toBe("new");
  });
});

describe("withdrawSlide (AFK-467)", () => {
  it("writes withdrawn with the reason as its note, and is not a rejection or attendance", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "hand", title: "Sign the lease", line: "l" });
    await store.addSlide(deck.id, { kind: "journey", title: "J", line: "l" });
    const withdrawn = await store.withdrawSlide(deck.id, slide.id, "Signed on Friday");
    expect(withdrawn.outcome).toBe("withdrawn");
    expect(withdrawn.note).toBe("Signed on Friday");
    expect(await store.deckAttended(deck.id)).toBe(false);
  });

  it("is refused on a settled slide and on one not on this deck", async () => {
    const { store, product } = await board();
    const first = await store.createDeck(product.id);
    const old = await store.addSlide(first.id, { kind: "journey", title: "Old", line: "l" });
    const deck = await store.createDeck(product.id);
    const answered = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "l" });
    const note = await store.addSlide(deck.id, { kind: "note", title: "N", line: "l" });
    await store.addSlide(deck.id, { kind: "journey", title: "Open", line: "l" });
    await store.answerSlide(answered.id, "accepted", null);
    await store.answerSlide(note.id, "noted", null);
    await expect(async () => await store.withdrawSlide(deck.id, answered.id, "x")).rejects.toThrow(/already settled \(accepted\)/);
    await expect(async () => await store.withdrawSlide(deck.id, note.id, "x")).rejects.toThrow(/already settled \(noted\)/);
    await expect(async () => await store.withdrawSlide(deck.id, old.id, "x")).rejects.toThrow(/no slide/);
    const twice = await store.addSlide(deck.id, { kind: "hand", title: "H", line: "l" });
    await store.withdrawSlide(deck.id, twice.id, "done");
    await expect(async () => await store.withdrawSlide(deck.id, twice.id, "again")).rejects.toThrow(/already settled \(withdrawn\)/);
    await expect(async () => await store.editSlide(deck.id, twice.id, { line: "Done…" })).rejects.toThrow(/withdrawn/);
  });

  it("counts as settled: answering the last other slide holds the deck", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const stale = await store.addSlide(deck.id, { kind: "hand", title: "Stale", line: "l" });
    const live = await store.addSlide(deck.id, { kind: "journey", title: "Live", line: "l" });
    await store.withdrawSlide(deck.id, stale.id, "Settled");
    expect((await store.getDeck(deck.id))!.heldAt).toBeNull();
    await store.answerSlide(live.id, "accepted", null);
    expect((await store.getDeck(deck.id))!.heldAt).not.toBeNull();
  });

  it("withdrawing the last unanswered slide holds an attended deck, never an unattended one", async () => {
    const { store, product } = await board();
    const attended = await store.createDeck(product.id);
    const a = await store.addSlide(attended.id, { kind: "journey", title: "A", line: "l" });
    const b = await store.addSlide(attended.id, { kind: "journey", title: "B", line: "l" });
    await store.answerSlide(a.id, "accepted", null);
    await store.withdrawSlide(attended.id, b.id, "Failed live");
    expect((await store.getDeck(attended.id))!.heldAt).not.toBeNull();

    const fresh = await store.createDeck(product.id);
    const c = await store.addSlide(fresh.id, { kind: "hand", title: "C", line: "l" });
    await store.withdrawSlide(fresh.id, c.id, "Settled");
    expect((await store.getDeck(fresh.id))!.heldAt).toBeNull();
  });
});

describe("orderDeck (AFK-467)", () => {
  it("rewrites every position in the order given", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const proposal = await store.addSlide(deck.id, { kind: "proposal", title: "Proposal", line: "l" });
    const opening = await store.addSlide(deck.id, { kind: "note", title: "Opening", line: "l" });
    const closing = await store.addSlide(deck.id, { kind: "note", title: "Closing", line: "l" });

    const ordered = await store.orderDeck(deck.id, [opening.id, proposal.id, closing.id]);
    expect(ordered.map((s) => [s.title, s.position])).toEqual([
      ["Opening", 0],
      ["Proposal", 1],
      ["Closing", 2],
    ]);
  });

  it("refuses a list missing, repeating or reaching past the deck's slides, naming which, and changes nothing", async () => {
    const { store, product } = await board();
    const other = await store.createDeck(product.id);
    const elsewhere = await store.addSlide(other.id, { kind: "note", title: "x", line: "l" });
    await store.answerSlide(elsewhere.id, "noted", null);
    const deck = await store.createDeck(product.id);
    const a = await store.addSlide(deck.id, { kind: "note", title: "A", line: "l" });
    const b = await store.addSlide(deck.id, { kind: "note", title: "B", line: "l" });
    await expect(async () => await store.orderDeck(deck.id, [b.id])).rejects.toThrow(new RegExp(`missing: ${a.id}`));
    await expect(async () => await store.orderDeck(deck.id, [b.id, a.id, a.id])).rejects.toThrow(new RegExp(`more than once: ${a.id}`));
    await expect(async () => await store.orderDeck(deck.id, [b.id, a.id, elsewhere.id])).rejects.toThrow(/not on this deck/);
    expect((await store.listSlidesForDeck(deck.id)).map((s) => s.id)).toEqual([a.id, b.id]);
  });

  it("is refused once the deck is held", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const a = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "l" });
    await store.holdCurrentDeck(product.id);
    await expect(async () => await store.orderDeck(deck.id, [a.id])).rejects.toThrow(/held/);
  });
});

describe("holdCurrentDeck / hasHeldDeck", () => {
  it("reads false for a product with no deck ever held", async () => {
    const { store, product } = await board();
    await store.createDeck(product.id);
    expect(await store.hasHeldDeck(product.id)).toBe(false);
  });

  it("stamps the current deck held, and reads true regardless of which deck is now current", async () => {
    const { store, product } = await board();
    await store.createDeck(product.id);
    await store.holdCurrentDeck(product.id);
    expect(await store.hasHeldDeck(product.id)).toBe(true);

    await store.createDeck(product.id);
    expect(await store.hasHeldDeck(product.id)).toBe(true);
  });

  it("is a no-op for a product with no deck at all", async () => {
    const { store, product } = await board();
    await store.holdCurrentDeck(product.id);
    expect(await store.hasHeldDeck(product.id)).toBe(false);
  });

  it("leaves a deck superseded while never held permanently unheld", async () => {
    const { store, product } = await board();
    await store.createDeck(product.id);
    await store.createDeck(product.id);
    expect(await store.hasHeldDeck(product.id)).toBe(false);
  });
});

/*
 * AFK-378: the previous *assembled* deck, never the last *held* sitting.
 */
describe("previousAssembledDeck", () => {
  it("reads null for a product's first assembly with anything to show", async () => {
    const { store, product } = await board();
    const only = await store.createDeck(product.id);
    expect(await store.previousAssembledDeck(product.id, only.id)).toBeNull();
  });

  it("finds the deck before the current one, once it has a slide", async () => {
    const { store, product } = await board();
    const first = await store.createDeck(product.id);
    await store.addSlide(first.id, { kind: "roadmap", title: "Next", line: "Bookings" });
    const second = await store.createDeck(product.id);
    expect((await store.previousAssembledDeck(product.id, second.id))!.id).toBe(first.id);
  });

  it("reaches past a deck an earlier assembly left empty", async () => {
    const { store, product } = await board();
    const withSlides = await store.createDeck(product.id);
    const slide = await store.addSlide(withSlides.id, { kind: "roadmap", title: "Next", line: "Bookings" });
    await store.answerSlide(slide.id, "accepted", null);
    const empty = await store.createDeck(product.id); // a session that died before adding anything
    const current = await store.createDeck(product.id);
    expect(await store.listSlidesForDeck(empty.id)).toEqual([]);
    expect((await store.previousAssembledDeck(product.id, current.id))!.id).toBe(withSlides.id);
  });

  it("never crosses products", async () => {
    const { store, product } = await board();
    const other = await store.createProduct("other product");
    const otherDeck = await store.createDeck(other.id);
    await store.addSlide(otherDeck.id, { kind: "roadmap", title: "Next", line: "Bookings" });
    const mine = await store.createDeck(product.id);
    expect(await store.previousAssembledDeck(product.id, mine.id)).toBeNull();
  });

});

describe("listDecksForProduct", () => {
  it("lists every deck for a product, newest first, and never crosses products", async () => {
    const { store, product } = await board();
    const other = await store.createProduct("other product");
    const first = await store.createDeck(product.id);
    const second = await store.createDeck(product.id);
    await store.createDeck(other.id);

    expect((await store.listDecksForProduct(product.id)).map((d) => d.id)).toEqual([second.id, first.id]);
  });

  it("reads empty for a product with no deck yet", async () => {
    const { store, product } = await board();
    expect(await store.listDecksForProduct(product.id)).toEqual([]);
  });
});

/*
 * AFK-382: the demo at the hour. A deck knows its hour and its assembling
 * session; that session's first rest settles it, the tick fails one whose
 * session is gone, the push is stamped once, and a replacement holds only an
 * attended deck.
 */
describe("the assembly (AFK-382)", () => {
  it("records the deck's hour and assembling session", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { dueAt: "2026-09-23T12:00:00.000Z", sessionId: "s1" });
    expect(deck.dueAt).toBe("2026-09-23T12:00:00.000Z");
    expect(deck.assemblySessionId).toBe("s1");
  });

  it("settles assembled on a finished rest with a slide, and only on the first rest", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    await store.addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    expect((await store.settleAssemblyOnRest("s1", "finished"))!.assembledAt).not.toBeNull();
    expect(await store.settleAssemblyOnRest("s1", "stalled")).toBeNull();
    expect((await store.getDeck(deck.id))!.assemblyFailedAt).toBeNull();
  });

  it("fails a finished rest with no slides, and a rest that is not finished, saying why", async () => {
    const { store, product } = await board();
    const empty = await store.createDeck(product.id, { sessionId: "s1" });
    expect((await store.settleAssemblyOnRest("s1", "finished"))!.assemblyFailedReason).toMatch(/without adding a slide/);
    expect((await store.getDeck(empty.id))!.assembledAt).toBeNull();

    const half = await store.createDeck(product.id, { sessionId: "s2" });
    await store.addSlide(half.id, { kind: "journey", title: "x", line: "y" });
    const settled = (await store.settleAssemblyOnRest("s2", "needs_you"))!;
    expect(settled.assembledAt).toBeNull();
    expect(settled.assemblyFailedReason).toMatch(/stopped to ask something/);
  });

  it("leaves the deck unsettled on a waiting rest, for the next rest to settle (AFK-391)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    expect(await store.settleAssemblyOnRest("s1", "waiting")).toBeNull();
    expect((await store.getDeck(deck.id))!.assemblyFailedAt).toBeNull();
    await store.addSlide(deck.id, { kind: "journey", title: "x", line: "y" });
    expect((await store.settleAssemblyOnRest("s1", "finished"))!.assembledAt).not.toBeNull();
  });

  it("settles assembled on the assembler's own word, so a needs_you rest after it settles nothing (AFK-482)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    await store.addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    await expect(async () => await store.finishAssembly("nobody")).rejects.toThrow(/assembling no deck/);
    expect((await store.finishAssembly("s1")).assembledAt).not.toBeNull();
    expect(await store.settleAssemblyOnRest("s1", "needs_you")).toBeNull();
    expect((await store.getDeck(deck.id))!.assemblyFailedAt).toBeNull();
    await expect(async () => await store.finishAssembly("s1")).rejects.toThrow(/assembling no deck/);
  });

  it("refuses to finish a deck with nothing to present, leaving it to the rest (AFK-482)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    await expect(async () => await store.finishAssembly("s1")).rejects.toThrow(/no slide/);
    expect((await store.getDeck(deck.id))!.assembledAt).toBeNull();
    expect((await store.settleAssemblyOnRest("s1", "finished"))!.assemblyFailedReason).toMatch(/without adding a slide/);
  });

  it("finishes a deck whose journey has no clip, or whose still has no picture, since a deck records neither (AFK-1853)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    await store.addSlide(deck.id, { kind: "journey", title: "Never recorded", line: "y" });
    await store.addSlide(deck.id, { kind: "still", title: "Never taken", line: "y" });
    expect((await store.finishAssembly("s1")).assembledAt).not.toBeNull();
  });

  it("names a finished deck as awaiting its compaction until the session records one (AFK-482)", async () => {
    const { store, product } = await board();
    const session = await store.createSession("product", product.id, "Demo", "product_manager");
    const deck = await store.createDeck(product.id, { sessionId: session.id });
    await store.addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    expect(await store.assembledAwaitingCompact(session.id)).toBeNull();
    await store.finishAssembly(session.id);
    expect((await store.assembledAwaitingCompact(session.id))!.id).toBe(deck.id);
    await store.appendSessionEvent(session.id, "assembly_compacted", { deck: "another", slides: 1 });
    expect((await store.assembledAwaitingCompact(session.id))!.id).toBe(deck.id);
    await store.appendSessionEvent(session.id, "assembly_compacted", { deck: deck.id, slides: 1 });
    expect(await store.assembledAwaitingCompact(session.id)).toBeNull();
  });

  it("finishes a joined deck the same as any other (AFK-482)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    await store.addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    await store.joinAssembly("s1");
    expect((await store.finishAssembly("s1")).assembledAt).not.toBeNull();
  });

  it("settles by slides with no verdict: assembled with one, failed with none, and only once (AFK-391)", async () => {
    const { store, product } = await board();
    const full = await store.createDeck(product.id, { sessionId: "s1" });
    await store.addSlide(full.id, { kind: "note", title: "x", line: "y" });
    expect((await store.settleAssemblyBySlides(full.id))!.assembledAt).not.toBeNull();

    // A board of its own: a second deck here would carry the first's slide.
    const other = await board();
    const empty = await other.store.createDeck(other.product.id, { sessionId: "s2" });
    expect((await other.store.settleAssemblyBySlides(empty.id))!.assemblyFailedReason).toMatch(/without adding a slide/);
    await other.store.addSlide(empty.id, { kind: "note", title: "x", line: "y" });
    expect((await other.store.settleAssemblyBySlides(empty.id))!.assembledAt).toBeNull();
  });

  it("stamps a join once, on the unsettled deck this session is assembling (AFK-448)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    expect(await store.joinAssembly("nobody")).toBeNull();
    expect((await store.joinAssembly("s1"))!.joinedAt).not.toBeNull();
    expect(await store.joinAssembly("s1")).toBeNull();
    expect((await store.getDeck(deck.id))!.joinedAt).not.toBeNull();

    const other = await board();
    await other.store.createDeck(other.product.id, { sessionId: "s2" });
    await other.store.settleAssemblyOnRest("s2", "needs_you");
    expect(await other.store.joinAssembly("s2")).toBeNull();
  });

  it("stamps a join on the newest unsettled deck alone, and fails no deck once joined (AFK-8224)", async () => {
    const { store, product } = await board();
    const older = await store.createDeck(product.id, { sessionId: "s1" });
    const newest = await store.createDeck(product.id, { sessionId: "s1" });
    expect((await store.joinAssembly("s1"))!.id).toBe(newest.id);
    // The newest is joined, so a second join stamps nothing, the older deck included.
    expect(await store.joinAssembly("s1")).toBeNull();
    expect((await store.getDeck(older.id))!.joinedAt).toBeNull();
    // The sweep and an ended session fail a deck they read as unjoined: one joined since keeps its slides' settle.
    expect((await store.failAssembly(newest.id, "gone"))!.assemblyFailedAt).toBeNull();
  });

  it("settles a joined deck on nothing but a finished rest (AFK-448)", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    await store.addSlide(deck.id, { kind: "journey", title: "x", line: "y" });
    await store.joinAssembly("s1");
    expect(await store.settleAssemblyOnRest("s1", "needs_you")).toBeNull();
    expect(await store.settleAssemblyOnRest("s1", "stalled")).toBeNull();
    expect(await store.getDeck(deck.id)).toMatchObject({ assembledAt: null, assemblyFailedAt: null });
    expect((await store.settleAssemblyOnRest("s1", "finished"))!.assembledAt).not.toBeNull();
  });

  it("reads null for a session assembling nothing", async () => {
    const { store } = await board();
    expect(await store.settleAssemblyOnRest("nobody", "finished")).toBeNull();
  });

  it("failAssembly is a no-op once settled", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { sessionId: "s1" });
    await store.addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    await store.settleAssemblyOnRest("s1", "finished");
    expect((await store.failAssembly(deck.id, "gone"))!.assemblyFailedAt).toBeNull();
  });

  it("stamps the push once", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    expect(await store.markDeckAnnounced(deck.id)).toBe(true);
    expect(await store.markDeckAnnounced(deck.id)).toBe(false);
  });

  it("holds a replaced deck only where a slide on it was accepted, rejected or redirected", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id);
    const note = await store.addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    const journey = await store.addSlide(deck.id, { kind: "journey", title: "j", line: "l" });
    await store.answerSlide(note.id, "noted", null);
    await store.holdCurrentDeckIfAttended(product.id);
    expect((await store.getDeck(deck.id))!.heldAt).toBeNull();

    await store.addSlide(deck.id, { kind: "proposal", title: "p", line: "l" });
    await store.answerSlide(journey.id, "accepted", null);
    await store.holdCurrentDeckIfAttended(product.id);
    expect((await store.getDeck(deck.id))!.heldAt).not.toBeNull();
  });

});

describe("demoCueForProduct (AFK-446)", () => {
  it("cues a prepared deck with a slide, until the user is placed on one", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { dueAt: "2026-09-23T12:00:00.000Z", sessionId: "s1" });
    const slide = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "a" });
    expect(await store.demoCueForProduct(product.id)).toBeNull(); // still preparing
    await store.settleAssemblyOnRest("s1", "finished");
    const cue = (await store.demoCueForProduct(product.id))!;
    expect(cue.slides).toBe(1);
    expect(cue.dueAt).toBe("2026-09-23T12:00:00.000Z");
    expect(cue.preparedAt).toBe((await store.getDeck(deck.id))!.assembledAt);
    await store.placeInSitting(deck.id, slide.id);
    expect(await store.demoCueForProduct(product.id)).toBeNull();
  });

  it("reads late when prepared after the hour", async () => {
    const { store, product } = await board();
    const deck = await store.createDeck(product.id, { dueAt: "2000-01-01T12:00:00.000Z", sessionId: "s1" });
    await store.addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    await store.settleAssemblyOnRest("s1", "finished");
    expect((await store.demoCueForProduct(product.id))!.state).toBe("late");
  });

  it("never cues a deck nobody prepared, a failed one or a held one", async () => {
    const { store, product } = await board();
    const adHoc = await store.createDeck(product.id);
    await store.addSlide(adHoc.id, { kind: "note", title: "x", line: "y" });
    expect(await store.demoCueForProduct(product.id)).toBeNull();

    const other = await store.createProduct("other");
    await store.createDeck(other.id, { sessionId: "s3" });
    await store.settleAssemblyOnRest("s3", "finished"); // no slides: failed
    expect(await store.demoCueForProduct(other.id)).toBeNull();

    const third = await store.createProduct("third");
    const held = await store.createDeck(third.id, { sessionId: "s4" });
    await store.addSlide(held.id, { kind: "journey", title: "A", line: "a" });
    await store.settleAssemblyOnRest("s4", "finished");
    await store.holdCurrentDeck(third.id);
    expect(await store.demoCueForProduct(third.id)).toBeNull();
  });
});

describe("a journey's clip (AFK-518)", () => {
  async function clipped() {
    const { db, decks } = await rawDecks();
    const deck = await decks.createDeck("p1");
    const journey = await decks.addSlide(deck.id, { kind: "journey", title: "Kitchen", line: "l", steps: ["Send", "Start"] });
    const set = async (table: string, column: string, value: string, id: string) =>
      await db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(value, id);
    return { db, decks, deck, journey, set };
  }
  const clip = { file: "s.mp4", durationMs: 17_512.4, marks: [{ step: 1, offsetMs: 500 }, { step: 2, offsetMs: 8100 }] };

  it("records the clip on the slide, its length rounded and its marks kept", async () => {
    const { decks, deck, journey } = await clipped();
    expect(journey.clip).toBeNull();
    const slide = await decks.recordSlideClip(deck.id, journey.id, clip);
    expect(slide.clip).toMatchObject({ durationMs: 17_512, marks: clip.marks, deletedAt: null });
    expect(slide.clip!.recordedAt).toMatch(/^\d{4}-/);
    expect(await decks.slideClipFile(journey.id)).toEqual({ deckId: deck.id, file: "s.mp4" });
  });

  it("replaces an earlier clip, and clears a deletion stamp with it", async () => {
    const { decks, deck, journey } = await clipped();
    await decks.recordSlideClip(deck.id, journey.id, clip);
    await decks.markClipDeleted(journey.id);
    expect(await decks.slideClipFile(journey.id)).toBeNull();
    const again = await decks.recordSlideClip(deck.id, journey.id, { ...clip, durationMs: 9000 });
    expect(again.clip).toMatchObject({ durationMs: 9000, deletedAt: null });
  });

  it("refuses a slide that is not a journey, one off the deck, and a held deck", async () => {
    const { decks, deck, journey, set } = await clipped();
    const note = await decks.addSlide(deck.id, { kind: "note", title: "Hi", line: "l" });
    await expect(decks.recordSlideClip(deck.id, note.id, clip)).rejects.toThrow(/not a journey/);
    const other = await decks.createDeck("p1");
    await expect(decks.recordSlideClip(other.id, journey.id, clip)).rejects.toThrow(/not on this deck|no slide/);
    await set("demo_decks", "held_at", "2026-10-01T10:00:00.000Z", deck.id);
    await expect(decks.recordSlideClip(deck.id, journey.id, clip)).rejects.toThrow(/held/);
  });

  it("is never carried, nor is its journey (AFK-1853): the next deck has no copy, and the clip stays on its own", async () => {
    const { decks, deck, journey } = await clipped();
    await decks.recordSlideClip(deck.id, journey.id, clip);
    const next = await decks.createDeck("p1");
    expect(await decks.listSlidesForDeck(next.id)).toEqual([]);
    expect(await decks.slideClipFile(journey.id)).toEqual({ deckId: deck.id, file: "s.mp4" });
  });

  it("is due 30 days after its deck was held, or, never held, after the next deck replaced it", async () => {
    const { decks, deck, journey, set } = await clipped();
    await decks.recordSlideClip(deck.id, journey.id, clip);
    // Current and never held: never due, however old.
    expect(await decks.clipsDueForRetention("2099-01-01T00:00:00.000Z")).toEqual([]);
    await set("demo_decks", "held_at", "2026-09-01T10:00:00.000Z", deck.id);
    expect(await decks.clipsDueForRetention("2026-09-01T09:00:00.000Z")).toEqual([]);
    expect(await decks.clipsDueForRetention("2026-09-01T11:00:00.000Z")).toEqual([
      { slideId: journey.id, deckId: deck.id, file: "s.mp4" },
    ]);
    await decks.markClipDeleted(journey.id);
    expect(await decks.clipsDueForRetention("2099-01-01T00:00:00.000Z")).toEqual([]);
    expect((await decks.getSlide(journey.id))!.clip).toMatchObject({ durationMs: 17_512, marks: clip.marks });
    expect((await decks.getSlide(journey.id))!.clip!.deletedAt).not.toBeNull();
  });

  it("runs from the replacing deck's creation for a deck nobody sat", async () => {
    const { decks, deck, journey, set } = await clipped();
    await decks.recordSlideClip(deck.id, journey.id, clip);
    const next = await decks.createDeck("p1");
    await set("demo_decks", "created_at", "2026-09-10T10:00:00.000Z", next.id);
    expect(await decks.clipsDueForRetention("2026-09-10T09:00:00.000Z")).toEqual([]);
    expect((await decks.clipsDueForRetention("2026-09-10T11:00:00.000Z")).map((c) => c.slideId)).toEqual([journey.id]);
  });
});
