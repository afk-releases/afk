import { describe, expect, it, vi } from "vitest";
import { pgliteDriver } from "./driver";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Proposals (AFK-1951): the product manager's drawn ideas as records of
 * their own, each an Inbox item, and the migration that moves the current
 * deck's unanswered proposal slides off it.
 */

async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("shop");
  const { design } = await store.publishDesign({
    owner: { productId: product.id },
    manifest: { title: "Account", boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] },
    files: [],
    note: "v1",
    sessionId: null,
  });
  return { store, product, design };
}

const ME = { id: "person-1", name: "Sam Okafor" };

describe("a proposal's record", () => {
  it("keeps every version with the answer given on it, and settles on Accept or Reject, never on Redirect", async () => {
    const { store, product, design } = await board();
    const made = await store.createProposal({ productId: product.id, title: "Account", line: "A venue sees what it pays", points: ["Its tier"], designId: design.id, version: 1, sessionId: null });
    expect(made).toMatchObject({ state: "open", version: 1, points: ["Its tier"], versions: [{ version: 1, changed: [], answer: null }] });

    const redirected = await store.answerProposal(made.id, "redirected", "Show the card too", ME);
    expect(redirected).toMatchObject({ state: "open", versions: [{ version: 1, answer: "redirected", note: "Show the card too", answeredBy: ME }] });
    // The same version can't be answered twice.
    expect(await store.answerProposal(made.id, "accepted", null, ME)).toBeNull();

    expect(await store.addProposalVersion(made.id, 2, ["The card is on it"], { line: "A venue sees and changes what it pays" })).toBe(true);
    expect(await store.addProposalVersion(made.id, 2, ["again"])).toBe(false);
    const accepted = await store.answerProposal(made.id, "accepted", null, ME);
    expect(accepted).toMatchObject({
      state: "accepted",
      version: 2,
      line: "A venue sees and changes what it pays",
      settledBy: ME,
      versions: [{ version: 1, answer: "redirected" }, { version: 2, changed: ["The card is on it"], answer: "accepted" }],
    });
    expect(accepted!.settledAt).not.toBeNull();
    // Settled: no new version, no answer, and gone from the open list.
    expect(await store.addProposalVersion(made.id, 3, ["late"])).toBe(false);
    expect(await store.answerProposal(made.id, "rejected", null, ME)).toBeNull();
    expect(await store.listOpenProposalsIn([product.id])).toEqual([]);
    expect((await store.listSettledProposalsIn([product.id], "2000-01-01T00:00:00Z")).map((p) => p.id)).toEqual([made.id]);
  });

  it("dates the item by its newest version or reply, and a person's message leaves it read", async () => {
    const { store, product, design } = await board();
    const made = await store.createProposal({ productId: product.id, title: "Account", line: "l", points: [], designId: design.id, version: 1, sessionId: null });
    const asked = await store.addProposalMessage(made.id, "person", "What about refunds?", { person: ME });
    expect(asked).toMatchObject({ from: "person", body: "What about refunds?", by: ME, version: 1 });
    expect((await store.getProposal(made.id))!.updatedAt).toBe(made.updatedAt);
    await new Promise((r) => setTimeout(r, 5));
    await store.addProposalMessage(made.id, "agent", "Refunds come in version 2.", { sessionId: null });
    const after = (await store.getProposal(made.id))!;
    expect(after.updatedAt > made.updatedAt).toBe(true);
    expect(after.messages.map((m) => m.from)).toEqual(["person", "agent"]);
  });

  it("puts back an Accept's claim on the version it answered, and nothing else (AFK-4462)", async () => {
    const { store, product, design } = await board();
    const made = await store.createProposal({ productId: product.id, title: "Account", line: "l", points: [], designId: design.id, version: 1, sessionId: null });
    expect(await store.answerProposal(made.id, "accepted", "Yes", ME)).toMatchObject({ state: "accepted" });
    expect(await store.unanswerAccept(made.id, 1)).toBe(true);
    expect(await store.getProposal(made.id)).toMatchObject({
      state: "open",
      settledAt: null,
      settledBy: null,
      settledNote: null,
      versions: [{ version: 1, answer: null, note: null, answeredAt: null, answeredBy: null }],
    });
    expect(await store.unanswerAccept(made.id, 1)).toBe(false);
    // Open again, so a Reject can answer it; a Reject or a Redirect is never put back.
    expect(await store.answerProposal(made.id, "rejected", null, ME)).toMatchObject({ state: "rejected" });
    expect(await store.unanswerAccept(made.id, 1)).toBe(false);
    expect((await store.getProposal(made.id))!.state).toBe("rejected");
    const other = await store.createProposal({ productId: product.id, title: "Other", line: "l", points: [], designId: null, version: 1, sessionId: null });
    await store.answerProposal(other.id, "redirected", "More", ME);
    expect(await store.unanswerAccept(other.id, 1)).toBe(false);
    expect((await store.getProposal(other.id))!.versions[0].answer).toBe("redirected");
  });

  it("holds a design to one open proposal, and a withdrawn one frees it", async () => {
    const { store, product, design } = await board();
    const made = await store.createProposal({ productId: product.id, title: "A", line: "l", points: [], designId: design.id, version: 1, sessionId: null });
    expect((await store.openProposalForDesign(design.id))?.id).toBe(made.id);
    await expect(store.createProposal({ productId: product.id, title: "B", line: "l", points: [], designId: design.id, version: 1, sessionId: null })).rejects.toThrow();
    expect(await store.withdrawProposal(made.id, "merged into another")).toBe(true);
    expect(await store.withdrawProposal(made.id, "again")).toBe(false);
    expect((await store.getProposal(made.id))).toMatchObject({ state: "withdrawn", settledNote: "merged into another", settledBy: null });
    expect(await store.openProposalForDesign(design.id)).toBeNull();
  });
});

describe("decks stop carrying proposals (AFK-1951's migration)", () => {
  it("moves each unanswered proposal slide on a product's current deck to a proposal with its design and earlier answers, and withdraws the slide", async () => {
    const driver = await pgliteDriver();
    const step = PG_MIGRATIONS.find((m) => m.name.endsWith("_proposals"))!.version;
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < step));
    await driver.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO designs (id, product_id, title, latest, created_at, updated_at) VALUES ('d1', 'p', 'Account', 5, statement_timestamp(), statement_timestamp()), ('d2', 'p', 'Till package', 2, statement_timestamp(), statement_timestamp());
      INSERT INTO demo_decks (id, product_id, held_at) VALUES ('old', 'p', statement_timestamp());
      INSERT INTO demo_decks (id, product_id) VALUES ('cur', 'p');
      INSERT INTO demo_slides (id, deck_id, position, kind, title, line, points, design_id, design_version, design_board, outcome, note, answered_at, answered_by_person_id, answered_by_person_name) VALUES
        ('s-old-4', 'old', 1, 'proposal', 'Account', 'v4', NULL, 'd1', 4, 'a.html', 'redirected', 'Show the card', statement_timestamp(), 'person-1', 'Sam Okafor'),
        ('s-old-open', 'old', 2, 'proposal', 'Till package', 'old copy', NULL, 'd2', 1, 'a.html', NULL, NULL, NULL, NULL, NULL),
        ('s-acct', 'cur', 1, 'proposal', 'Account', 'A venue sees what it pays', '["Its tier"]', 'd1', 5, 'a.html', NULL, NULL, NULL, NULL, NULL),
        ('s-till', 'cur', 2, 'proposal', 'Till package', 'An iPhone and a holder', NULL, 'd2', 2, 'a.html', NULL, NULL, NULL, NULL, NULL),
        ('s-canvas', 'cur', 3, 'proposal', 'Terms', 'On a canvas', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
        ('s-journey', 'cur', 4, 'journey', 'A journey', 'Not a proposal', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    `);
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version <= step));
    const proposals = (await driver.query("SELECT id, title, line, points, design_id, slide_id, state FROM proposals ORDER BY title", [])).rows as {
      id: string;
      title: string;
      design_id: string;
      slide_id: string;
      points: string;
    }[];
    expect(proposals.map((p) => [p.title, p.design_id, p.slide_id, p.points])).toEqual([
      ["Account", "d1", "s-acct", '["Its tier"]'],
      ["Till package", "d2", "s-till", "[]"],
    ]);
    const versions = (await driver.query(
      "SELECT p.title, v.version, v.answer, v.note, v.answered_by_person_name AS by FROM proposal_versions v JOIN proposals p ON p.id = v.proposal_id ORDER BY p.title, v.version",
      [],
    )).rows;
    expect(versions).toEqual([
      { title: "Account", version: 4, answer: "redirected", note: "Show the card", by: "Sam Okafor" },
      { title: "Account", version: 5, answer: null, note: null, by: null },
      { title: "Till package", version: 2, answer: null, note: null, by: null },
    ]);
    const slides = (await driver.query("SELECT id, outcome, note FROM demo_slides ORDER BY id", [])).rows;
    expect(slides).toEqual([
      { id: "s-acct", outcome: "withdrawn", note: "moved to the Inbox (AFK-1951)" },
      { id: "s-canvas", outcome: null, note: null },
      { id: "s-journey", outcome: null, note: null },
      { id: "s-old-4", outcome: "redirected", note: "Show the card" },
      { id: "s-old-open", outcome: null, note: null },
      { id: "s-till", outcome: "withdrawn", note: "moved to the Inbox (AFK-1951)" },
    ]);
  });
});
