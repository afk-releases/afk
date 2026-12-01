// AFK-1905. Step 20261025234746: a question slide still asking on a deck
// nobody has sat is withdrawn, and its question stays open and un-handed, so
// it is an Inbox card from then on. A held deck keeps its question slides.

import { describe, expect, it, vi } from "vitest";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import { pgliteDriver } from "./driver";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const STEP = 20261025234746;
const HANDED = "2026-10-20T10:00:00.000Z";

/** A sitting product's board before the step: a UX pass's two staged questions, one on a held deck and one on the open deck. */
const SEED = [
  "INSERT INTO products (id, name, slug, client_id) VALUES ('p', 'shop', 'shop', 'personal')",
  "INSERT INTO sessions (id, altitude, attach_id, title, status, mode) VALUES ('ux', 'product', 'p', 'UX pass', 'ended', 'ux')",
  `INSERT INTO deferred_questions (id, product_id, session_id, question, options, handed_at) VALUES ('open', 'p', 'ux', 'Tighter rows?', '[]', '${HANDED}')`,
  `INSERT INTO deferred_questions (id, product_id, session_id, question, options, handed_at) VALUES ('sat', 'p', 'ux', 'Bigger buttons?', '[]', '${HANDED}')`,
  "INSERT INTO demo_decks (id, product_id, held_at) VALUES ('held', 'p', statement_timestamp())",
  "INSERT INTO demo_decks (id, product_id) VALUES ('next', 'p')",
  "INSERT INTO demo_slides (id, deck_id, position, kind, title, line, question_id) VALUES ('s-held', 'held', 0, 'question', 'UX pass asks', '', 'sat')",
  "INSERT INTO demo_slides (id, deck_id, position, kind, title, line, question_id) VALUES ('s-next', 'next', 0, 'question', 'UX pass asks', '', 'open')",
  "INSERT INTO demo_slides (id, deck_id, position, kind, title, line) VALUES ('s-note', 'next', 1, 'note', 'For your information', '')",
];

describe("open question slides leave the deck for the Inbox (AFK-1905)", () => {
  it("withdraws an unsat deck's question slide and keeps its question open, and leaves a held deck's alone", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < STEP));
    for (const sql of SEED) await driver.query(sql, []);
    await runPgMigrations(driver);

    const slides = (await driver.query("SELECT id, outcome, note FROM demo_slides ORDER BY id", [])).rows;
    expect(slides).toEqual([
      { id: "s-held", outcome: null, note: null },
      { id: "s-next", outcome: "withdrawn", note: "its question moved to the Inbox" },
      { id: "s-note", outcome: null, note: null },
    ]);
    const questions = (
      await driver.query("SELECT id, handed_at, answered_at, withdrawn_at FROM deferred_questions ORDER BY id", [])
    ).rows as { id: string; handed_at: unknown; answered_at: unknown; withdrawn_at: unknown }[];
    // Still open, so the Inbox lists it as a card; only the moved one's handed stamp goes.
    expect(questions.map((q) => [q.id, q.handed_at === null, q.answered_at, q.withdrawn_at])).toEqual([
      ["open", true, null, null],
      ["sat", false, null, null],
    ]);
  });
});
