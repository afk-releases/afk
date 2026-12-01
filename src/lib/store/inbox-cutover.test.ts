// AFK-760. Postgres migration 15 (SQLite's 112): the per-question Inbox records
// become one per asker, carrying what was seen and pushed, and a question
// withdrawn before `withdrawn_reason` gets its reason back from the asker's
// `withdraw_questions` call in its transcript.

import { describe, expect, it, vi } from "vitest";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import { pgliteDriver } from "./driver";
import { recoverReasons } from "./inbox-cutover";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const T0 = "2026-10-11T10:00:00.000Z";
const T1 = "2026-10-11T11:00:00.000Z";
const T2 = "2026-10-11T12:00:00.000Z";

/** An assistant turn calling `withdraw_questions`, as the transcript records it. */
function withdrawCall(questions: string[], reason: string) {
  return JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Taking it back." },
        { type: "tool_use", id: "toolu_1", name: "mcp__harness__withdraw_questions", input: { questions, reason } },
      ],
    },
  });
}

/** The board before the upgrade, in statements both stores take. */
const SEED: [string, unknown[]][] = [
  ["INSERT INTO products (id, name, slug, client_id) VALUES ('p', 'afk', 'afk', 'personal')", []],
  ["INSERT INTO todos (id, product_id, ref, title, rank, creator) VALUES ('t', 'p', 'AFK-1', 'Do', 1, 'agent')", []],
  ["INSERT INTO sessions (id, altitude, attach_id, title, status, mode) VALUES ('do1', 'todo', 't', 'Do', 'ended', 'do')", []],
  ["INSERT INTO sessions (id, altitude, attach_id, title, status, mode) VALUES ('do2', 'todo', 't', 'Do again', 'ended', 'do')", []],
  ["INSERT INTO sessions (id, altitude, attach_id, title, status, mode) VALUES ('ops', 'product', 'p', 'Ops', 'ended', 'ops_manager')", []],
  // Two of the Do's questions, from two of its sessions, and one of the ops manager's.
  ["INSERT INTO deferred_questions (id, product_id, todo_id, session_id, question, options) VALUES ('q1', 'p', 't', 'do1', 'Which vault?', '[]')", []],
  ["INSERT INTO deferred_questions (id, product_id, todo_id, session_id, question, options) VALUES ('q2', 'p', 't', 'do2', 'Which region?', '[]')", []],
  [`INSERT INTO deferred_questions (id, product_id, session_id, question, options, withdrawn_at) VALUES ('q3', 'p', 'ops', 'Token on argv?', '[]', '${T2}')`, []],
  // Withdrawn by the second Do session, naming it by text; and one the platform withdrew.
  [`INSERT INTO deferred_questions (id, product_id, todo_id, session_id, question, options, withdrawn_at) VALUES ('q4', 'p', 't', 'do1', 'Old one?', '[]', '${T2}')`, []],
  [`INSERT INTO deferred_questions (id, product_id, todo_id, session_id, question, options, withdrawn_at) VALUES ('q5', 'p', 't', 'do1', 'Swept?', '[]', '${T2}')`, []],
  [`INSERT INTO session_events (session_id, type, payload, created_at) VALUES ('ops', 'sdk', ?, '${T1}')`, [withdrawCall(["q3"], "overtaken by AFK-9")]],
  [`INSERT INTO session_events (session_id, type, payload, created_at) VALUES ('do2', 'sdk', ?, '${T1}')`, [withdrawCall(["Old one?"], "the user answered it in chat")]],
  // A later call than the withdrawal is not its reason.
  [`INSERT INTO session_events (session_id, type, payload, created_at) VALUES ('do1', 'sdk', ?, '2026-10-11T13:00:00.000Z')`, [withdrawCall(["Swept?"], "too late")]],
  // The records the push tick kept: the Do's two, one seen and one pushed; the ops manager's gone; Install's.
  [`INSERT INTO inbox_pushes (key, arrived_at, seen_at) VALUES ('question:q1', '${T0}', '${T0}')`, []],
  [`INSERT INTO inbox_pushes (key, arrived_at, pushed_at, tag) VALUES ('question:q2', '${T1}', '${T1}', 'inbox:question:q2')`, []],
  [`INSERT INTO inbox_pushes (key, arrived_at, gone_at) VALUES ('question:q3', '${T0}', '${T2}')`, []],
  [`INSERT INTO inbox_pushes (key, arrived_at) VALUES ('install:afk', '${T0}')`, []],
];

type Row = Record<string, unknown>;
const iso = (v: unknown) => (v === null ? null : new Date(v as string).toISOString());

function expectUpgraded(pushes: Row[], reasons: Row[]) {
  expect(pushes.map((r) => ({ ...r, arrived_at: iso(r.arrived_at), pushed_at: iso(r.pushed_at), seen_at: iso(r.seen_at), gone_at: iso(r.gone_at) }))).toEqual([
    { key: "questions:ops", appearance: null, arrived_at: T0, pushed_at: null, seen_at: null, tag: null, gone_at: T2, opened_at: null },
    { key: "questions:t", appearance: null, arrived_at: T0, pushed_at: T1, seen_at: T0, tag: "inbox:question:q2", gone_at: null, opened_at: null },
  ]);
  expect(reasons).toEqual([
    { id: "q3", withdrawn_reason: "overtaken by AFK-9" },
    { id: "q4", withdrawn_reason: "the user answered it in chat" },
    { id: "q5", withdrawn_reason: null },
  ]);
}

const PUSHES = "SELECT key, appearance, arrived_at, pushed_at, seen_at, tag, gone_at, opened_at FROM inbox_pushes ORDER BY key";
const REASONS = "SELECT id, withdrawn_reason FROM deferred_questions WHERE withdrawn_at IS NOT NULL ORDER BY id";

describe("the Inbox's upgrade to one record per asker", () => {
  it("carries each asker's records over and recovers withdrawal reasons", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < 15));
    for (const [sql, params] of SEED) {
      // Only a placeholder, never a question's own mark.
      await driver.query(sql.replace("'sdk', ?,", "'sdk', $1,"), params);
    }
    await runPgMigrations(driver);
    expectUpgraded((await driver.query(PUSHES, [])).rows, (await driver.query(REASONS, [])).rows);
  });
});

describe("recoverReasons", () => {
  it("takes the latest call naming a question by id or text before it was withdrawn", () => {
    const events = [
      { payload: withdrawCall(["q1"], "first"), created_at: T0 },
      { payload: JSON.parse(withdrawCall(["  Which vault?  "], "second")), created_at: T1 },
      { payload: withdrawCall(["q1"], "after"), created_at: "2026-10-11T13:00:00.000Z" },
      { payload: '{"type":"user"}', created_at: T1 },
    ];
    expect(recoverReasons([{ id: "q1", question: "Which vault?", withdrawn_at: T2 }], events)).toEqual(new Map([["q1", "second"]]));
    expect(recoverReasons([{ id: "q9", question: "Nobody's?", withdrawn_at: T2 }], events).size).toBe(0);
  });
});
