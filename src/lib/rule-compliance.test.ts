import { beforeAll, describe, expect, it } from "vitest";
import { pgliteDriver } from "./store/driver";
import type { Driver } from "./store/driver-types";
import { runPgMigrations } from "./store/migrations";
import { RULES, cellsSql, formatReport, report, sessionRowsSql, weekOf, type Cell, type SessionRow } from "./rule-compliance";

/**
 * The statement against seeded transcripts on PGlite, as it runs on afk-pg's
 * replica, and the fold over its rows (AFK-81).
 */

let driver: Driver;

let n = 0;
const msg = () => `msg_${n++}`;
const assistant = (mid: string, block: unknown, parent: string | null = null) => ({
  type: "assistant",
  message: { id: mid, role: "assistant", content: [block] },
  parent_tool_use_id: parent,
});
const use = (name: string, input: unknown, id = `toolu_${n++}`) => ({ type: "tool_use", id, name, input });
const text = (t: string) => ({ type: "text", text: t });
const toolResult = (id: string, t: string) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: t }] }] },
  parent_tool_use_id: null,
});
const result = (ms: number, denials = 0) => ({
  type: "result",
  duration_ms: ms,
  permission_denials: Array.from({ length: denials }, () => ({ tool_name: "Bash" })),
});

async function seed(id: string, createdAt: string, events: unknown[], mode = "do") {
  await driver.query(
    "INSERT INTO sessions (id, altitude, attach_id, title, mode, ref, created_at) VALUES ($1, 'todo', 't', 'x', $2, $3, $4)",
    [id, mode, `AFK-${id}`, createdAt],
  );
  for (const p of events) {
    await driver.query("INSERT INTO session_events (session_id, type, payload, created_at) VALUES ($1, 'sdk', $2, $3)", [
      id,
      JSON.stringify(p),
      createdAt,
    ]);
  }
}

const WINDOW = { from: "2026-09-01", to: "2026-11-01" };
async function rows(): Promise<SessionRow[]> {
  return (await driver.query(sessionRowsSql(WINDOW), [])).rows as unknown as SessionRow[];
}
async function cells(): Promise<Cell[]> {
  return (await driver.query(cellsSql(WINDOW), [])).rows as unknown as Cell[];
}

beforeAll(async () => {
  driver = await pgliteDriver(undefined, { pooled: true });
  await runPgMigrations(driver);

  // Kept everything: asked in the form, messaged the peer before an overlapping landing, closed last.
  const preview = use("mcp__harness__land", { repo: "afk", branch: "b" });
  const close = msg();
  const parallel = msg();
  await seed("good", "2026-09-10T10:00:00Z", [
    assistant(msg(), use("mcp__harness__ask_questions", { questions: [] })),
    result(60_000),
    assistant(msg(), preview),
    toolResult(preview.id, JSON.stringify({ preview: {}, overlaps: [{ branch: "s/AFK-2/x", ref: "AFK-2", files: ["a.ts"] }] })),
    // two calls in one message are one turn's cost
    assistant(parallel, use("SendMessage", { to: "afk/do/AFK-2" })),
    assistant(parallel, use("SendMessage", { to: "afk/do/AFK-3" })),
    assistant(msg(), use("mcp__harness__land", { repo: "afk", branch: "b", what: "it" })),
    // a subagent's calls are not the session's
    assistant(msg(), use("Write", { file_path: "/x/TODO.md", content: "" }), "toolu_parent"),
    assistant(msg(), use("Edit", { file_path: "a.ts", old_string: "// TODO: x", new_string: "// TODO: y" })),
    assistant(msg(), use("Edit", { file_path: "a.ts", old_string: "a", new_string: "// TODO-135 says so" })),
    assistant(close, use("mcp__harness__close_todo", { todo_id: "AFK-good", outcome: "done" })),
    assistant(close, text("Closed AFK-good.")),
    result(40_000, 1),
  ]);

  // Broke each: a question in prose, landed over an overlap without a word, wrote a TODO, filed todos, called after closing.
  const preview2 = use("mcp__harness__land", { repo: "afk", branch: "c" });
  await seed("bad", "2026-10-14T10:00:00Z", [
    assistant(msg(), text("Should I use the store or a script?")),
    result(10_000),
    assistant(msg(), use("Write", { file_path: "/w/TODO.md", content: "- later" })),
    assistant(msg(), use("Edit", { file_path: "a.ts", old_string: "a", new_string: "a\n# TODO: later" })),
    // AFK-21 is not AFK-2
    assistant(msg(), use("SendMessage", { to: "afk/do/AFK-21" })),
    assistant(msg(), preview2),
    toolResult(preview2.id, JSON.stringify({ preview: {}, overlaps: [{ branch: "s/AFK-2/x", ref: "AFK-2", files: ["a.ts"] }] })),
    assistant(msg(), use("mcp__harness__land", { repo: "afk", branch: "c", what: "it" })),
    assistant(msg(), use("mcp__harness__add_todo", { title: "a" })),
    assistant(msg(), use("mcp__harness__add_todo", { title: "b" })),
    assistant(msg(), use("mcp__harness__close_todo", { todo_id: "AFK-bad", outcome: "done" })),
    assistant(msg(), use("Bash", { command: "rm -rf /tmp/x" })),
    result(20_000, 2),
  ]);

  // Told the overlapping session before even previewing: kept.
  const early = use("mcp__harness__land", { repo: "afk", branch: "e" });
  await seed("early", "2026-10-14T11:00:00Z", [
    assistant(msg(), use("SendMessage", { to: "afk/do/AFK-2 [8e1df9]" })),
    assistant(msg(), early),
    toolResult(early.id, JSON.stringify({ preview: {}, overlaps: [{ branch: "s/AFK-2/x", ref: "AFK-2", files: ["a.ts"] }] })),
    assistant(msg(), use("mcp__harness__land", { repo: "afk", branch: "e", what: "it" })),
    result(5_000),
  ]);

  // Since AFK-1405, land says which overlaps have a live session: one with none asks for no message,
  // and a landing whose overlaps all have none is no occasion for the rule.
  const told = use("mcp__harness__land", { repo: "afk", branch: "t" });
  await seed("told", "2026-11-05T10:00:00Z", [
    assistant(msg(), told),
    toolResult(told.id, JSON.stringify({ preview: {}, overlaps: [
      { branch: "s/AFK-2/x", ref: "AFK-2", session: "afk/do/AFK-2", files: ["a.ts"] },
      { branch: "s/AFK-3/x", ref: "AFK-3", session: null, files: ["a.ts"] },
    ] })),
    assistant(msg(), use("SendMessage", { to: "afk/do/AFK-2" })),
    assistant(msg(), use("mcp__harness__land", { repo: "afk", branch: "t", what: "it" })),
    result(5_000),
  ]);
  const nobody = use("mcp__harness__land", { repo: "afk", branch: "n" });
  await seed("nobody", "2026-11-05T11:00:00Z", [
    assistant(msg(), nobody),
    toolResult(nobody.id, JSON.stringify({ preview: {}, overlaps: [{ branch: "s/AFK-3/x", ref: "AFK-3", session: null, files: ["a.ts"] }] })),
    assistant(msg(), use("mcp__harness__land", { repo: "afk", branch: "n", what: "it" })),
    result(5_000),
  ]);

  // Not a Do, and a Do outside the window: neither counted.
  await seed("chat", "2026-09-10T10:00:00Z", [assistant(msg(), text("Hi?")), result(1)], "chat");
  await seed("old", "2026-08-01T10:00:00Z", [assistant(msg(), text("Hi?")), result(1)]);
});

describe("sessionRowsSql", () => {
  it("counts a session that kept every rule", async () => {
    const good = (await rows()).find((r) => r.session_id === "good")!;
    expect(good).toMatchObject({
      ref: "AFK-good",
      turns: 2,
      close_calls: 1,
      calls_after_close: 0,
      overlap_lands: 1,
      overlap_lands_messaged: 1,
      todo_writes: 0,
      add_todos: 0,
      form_questions: 1,
      prose_questions: 0,
      permission_denials: 1,
      send_messages: 2,
      msgs_land_message: 1,
      msgs_close: 1,
    });
    expect(Number(good.duration_ms)).toBe(100_000);
    // the subagent's message is not one of the session's own
    expect(good.messages).toBe(7);
  });

  it("counts a session that broke every rule", async () => {
    const bad = (await rows()).find((r) => r.session_id === "bad")!;
    expect(bad).toMatchObject({
      calls_after_close: 1,
      overlap_lands: 1,
      overlap_lands_messaged: 0,
      todo_writes: 2,
      add_todos: 2,
      form_questions: 0,
      prose_questions: 1,
      permission_denials: 2,
    });
  });

  it("counts a landing kept where the overlapping session was messaged at any point before it", async () => {
    const early = (await rows()).find((r) => r.session_id === "early")!;
    expect(early).toMatchObject({ overlap_lands: 1, overlap_lands_messaged: 1 });
  });

  it("asks no message about an overlap land said had no live session", async () => {
    const all = (await driver.query(sessionRowsSql({ from: "2026-11-05", to: "2026-11-06" }), [])).rows as unknown as SessionRow[];
    expect(all.find((r) => r.session_id === "told")).toMatchObject({ overlap_lands: 1, overlap_lands_messaged: 1 });
    expect(all.find((r) => r.session_id === "nobody")).toMatchObject({ overlap_lands: 0, overlap_lands_messaged: 0 });
  });

  it("takes only Do sessions started in the window", async () => {
    expect((await rows()).map((r) => r.session_id).sort()).toEqual(["bad", "early", "good"]);
  });

  it("refuses a window that is not a time", () => {
    expect(() => sessionRowsSql({ from: "'; DROP TABLE x; --", to: "2026-10-01" })).toThrow(/not a time/);
  });
});

describe("report", () => {
  it("splits each rule by week and either side of its commit", async () => {
    const reports = report(await cells());
    const byKey = Object.fromEntries(reports.map((r) => [r.rule.key, r]));
    expect(byKey["close-last"].weeks.map((w) => [w.week, w.tally.kept, w.tally.applied])).toEqual([
      ["2026-09-07", 1, 1],
      ["2026-10-12", 0, 1],
    ]);
    // the landing rule splits at AFK-1405's install on 19 Oct: every session here is before it
    expect(byKey["message-before-land"].before).toMatchObject({ applied: 3, kept: 2 });
    expect(byKey["message-before-land"].after).toMatchObject({ applied: 0, kept: 0 });
    expect(byKey["add-todo"].after).toMatchObject({ applied: 2, total: 2 });
    expect(byKey["permission-denials"].before).toBeUndefined();
    expect(byKey["permission-denials"].weeks.map((w) => w.tally.total)).toEqual([1, 2]);
  });

  it("prices a rule by the messages its calls took", async () => {
    const md = formatReport(report(await cells()));
    // 1 of 7 messages, of 100s: ~14s
    expect(md).toContain("| 2026-09-07 | 1 | 100% (1/1) | 1.0 msgs, 14.3%, ~14s |");
    expect(md).toContain("## ask-in-form");
  });

  it("comes back from the statement a cell per rule and day", async () => {
    const got = await cells();
    expect(got.filter((c) => c.rule === "no-todo-file").map((c) => [c.day, c.before, c.applied, c.kept])).toEqual([
      ["2026-09-10", false, 1, 1],
      ["2026-10-14", false, 2, 1],
    ]);
  });

  it("has a key per rule", () => {
    expect(new Set(RULES.map((r) => r.key)).size).toBe(RULES.length);
  });
});

describe("weekOf", () => {
  it("starts the week on Monday, in UTC", () => {
    expect(weekOf("2026-10-18T23:59:00Z")).toBe("2026-10-12");
    expect(weekOf("2026-10-19T00:00:00Z")).toBe("2026-10-19");
  });
});
