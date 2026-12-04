import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import { KiroConverter } from "./kiro-convert";
import { toolHeaderParts, Transcript, type Item } from "./transcript";

/**
 * A Kiro session as the session screen folds it (AFK-6741): KAS's frames, as
 * AFK-6713 and Kiro Crew's live captures recorded them, through the
 * converter and into the same fold a Claude Code session goes through. One
 * test per row of the Kiro plan's tool table.
 */

function session() {
  const events: SessionEvent[] = [];
  const conv = new KiroConverter({
    emit: (m) => events.push({ seq: events.length + 1, sessionId: "s1", type: "sdk", payload: m, createdAt: "2026-11-12T00:00:00Z" }),
    processKey: "kiro:p1",
    creditPrice: 0.04,
    cwd: "/w",
    mcpServers: ["harness"],
  });
  conv.sessionId = "sess_00000000-0000-0000-0000-000000000001";
  conv.model = "claude-opus-5.5";
  conv.contextWindow = 1_000_000;
  const fold = () => {
    const t = new Transcript();
    for (const e of events) t.apply(e);
    return t;
  };
  return { conv, events, fold };
}

const tools = (t: Transcript) => t.items.filter((i): i is Extract<Item, { kind: "tool" }> => i.kind === "tool");

/** One built-in's call, from its first frame to its end, as KAS sends it. */
function call(conv: KiroConverter, id: string, title: string, kind: string, rawInput: Record<string, unknown>, rawOutput: unknown = { message: "ok" }) {
  conv.update({ sessionUpdate: "tool_call", toolCallId: id, title, kind, status: "pending", rawInput, _meta: { kiro: { toolOrigin: "default" } } });
  conv.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress", rawInput });
  conv.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", title, rawInput, rawOutput });
}

/** One row of the Kiro plan's tool table each: the call as KAS sends it, and the row it draws. */
const ROWS: [string, (c: KiroConverter) => void, { name: string; input: Record<string, unknown>; title: string; secondary: string }][] = [
  [
    "run_command draws as Bash, its description or command",
    (c) => call(c, "run_command_toolu_1", "Print a test message", "execute", { command: "echo hi", description: "Print a test message", run_in_background: false }, { output: "hi\n", exitCode: 0 }),
    { name: "Bash", input: { command: "echo hi", description: "Print a test message" }, title: "Bash", secondary: "Print a test message" },
  ],
  [
    "Read File draws as Read, the file name",
    (c) => call(c, "toolu_2", "Read File", "read", { path: "/w/src/sum.js", offset: null, limit: null }),
    { name: "Read", input: { file_path: "/w/src/sum.js" }, title: "Read", secondary: "sum.js" },
  ],
  [
    "Write File draws as Write, the file name",
    (c) => call(c, "toolu_3", "Write File", "edit", { path: "/w/created.txt", text: "x" }),
    { name: "Write", input: { file_path: "/w/created.txt", content: "x" }, title: "Write", secondary: "created.txt" },
  ],
  [
    "Append to File draws as Write",
    (c) => call(c, "toolu_4", "Append to File", "edit", { path: "/w/log.txt", text: "more" }),
    { name: "Write", input: { file_path: "/w/log.txt", content: "more" }, title: "Write", secondary: "log.txt" },
  ],
  [
    "Replace in File draws as Edit, with its old and new strings for the diff",
    (c) => {
      // Its first frame comes with half its input; the whole of it comes after.
      c.update({ sessionUpdate: "tool_call", toolCallId: "call-replace", title: "Replace in File", kind: "edit", status: "pending", rawInput: { path: "/w/sum.js" } });
      c.update({ sessionUpdate: "tool_call_update", toolCallId: "call-replace", rawInput: { path: "/w/sum.js", oldStr: "i = 1", newStr: "i = 0", replace_all: false } });
      c.update({ sessionUpdate: "tool_call_update", toolCallId: "call-replace", status: "completed", title: "Replace in File", rawInput: { path: "/w/sum.js", oldStr: "i = 1", newStr: "i = 0", replace_all: false } });
    },
    { name: "Edit", input: { file_path: "/w/sum.js", old_string: "i = 1", new_string: "i = 0" }, title: "Edit", secondary: "sum.js" },
  ],
  [
    "Grep Search draws as Grep, the pattern",
    (c) => call(c, "toolu_5", "Grep Search", "search", { query: "hello" }),
    { name: "Grep", input: { pattern: "hello" }, title: "Grep", secondary: "hello" },
  ],
  [
    "File Search draws as Glob, the pattern",
    (c) => call(c, "toolu_6", "File Search", "search", { query: "*.ts" }),
    { name: "Glob", input: { pattern: "*.ts" }, title: "Glob", secondary: "*.ts" },
  ],
  [
    "web_fetch draws as WebFetch, the url",
    (c) => call(c, "toolu_7", "Fetching web content", "fetch", { url: "https://example.com", mode: "truncated" }),
    { name: "WebFetch", input: { url: "https://example.com" }, title: "WebFetch", secondary: "https://example.com" },
  ],
  [
    "remote_web_search draws as WebSearch, the query",
    (c) => call(c, "toolu_8", "Searching the web", "search", { query: "agent client protocol" }),
    { name: "WebSearch", input: { query: "agent client protocol" }, title: "WebSearch", secondary: "agent client protocol" },
  ],
  [
    "invoke_sub_agent draws as Agent, its description",
    (c) => {
      c.update({ sessionUpdate: "tool_call", toolCallId: "toolu_9", title: "Spawning agent crew", kind: "other", status: "pending", rawInput: { __tool_use_purpose: "Look around", task: "Read the code." } });
      c.permission({ toolCallId: "toolu_9" }, "invoke_sub_agent");
      c.update({ sessionUpdate: "tool_call_update", toolCallId: "toolu_9", status: "completed", rawOutput: { message: "done" } });
    },
    { name: "Agent", input: { description: "Look around", prompt: "Read the code." }, title: "Agent", secondary: "Look around" },
  ],
  [
    "an MCP call draws as mcp__<server>__<tool>, its arguments",
    (c) => call(c, "toolu_10", "@harness/read_todo", "other", { tool_id: "harness::read_todo", arguments: { todo_id: "AFK-1" } }),
    { name: "mcp__harness__read_todo", input: { todo_id: "AFK-1" }, title: "read_todo", secondary: "" },
  ],
  [
    "an MCP call whose arguments KAS reports bare draws with them (AFK-12861)",
    (c) => call(c, "toolu_12", "@harness/read_todo", "other", { todo_id: "AFK-1" }),
    { name: "mcp__harness__read_todo", input: { todo_id: "AFK-1" }, title: "read_todo", secondary: "" },
  ],
  [
    "an MCP call's bare arguments are kept whole, an arguments field of its own included",
    (c) => call(c, "toolu_13", "@fixture/run", "other", { arguments: ["--all"], tool_id: "run" }),
    { name: "mcp__fixture__run", input: { arguments: ["--all"], tool_id: "run" }, title: "run", secondary: "" },
  ],
  [
    "any other built-in keeps its id, as the generic call",
    (c) => call(c, "toolu_11", "List Directory", "search", { path: "/w" }),
    { name: "list_directory", input: { path: "/w" }, title: "list_directory", secondary: "" },
  ],
];

describe("a Kiro session's tool rows", () => {
  for (const [what, act, want] of ROWS) {
    it(what, () => {
      const { conv, fold } = session();
      conv.beginTurn();
      act(conv);
      conv.endTurn("end_turn");
      const [row] = tools(fold());
      expect(row.name).toBe(want.name);
      expect(row.input).toEqual(want.input);
      expect(row.isError).toBeFalsy();
      expect(typeof row.result).toBe("string");
      const head = toolHeaderParts(row.name, row.input, row.result);
      expect(head.title).toContain(want.title);
      if (want.secondary) expect(head.secondary).toBe(want.secondary);
    });
  }

  it("never draws a TodoWrite checklist: Kiro has none to send", () => {
    const { conv, fold } = session();
    conv.beginTurn();
    call(conv, "toolu_1", "Read File", "read", { path: "/w/a" });
    conv.endTurn("end_turn");
    expect(tools(fold()).some((r) => r.name === "TodoWrite")).toBe(false);
  });
});

describe("a Kiro session's fold", () => {
  it("says it started on Kiro, streams text into one whole message, and reads context from afk_context alone", () => {
    const { conv, fold, events } = session();
    conv.beginTurn();
    conv.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
    conv.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
    conv.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
    conv.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 25, contextUsage: { usagePercentage: 25 } } } });
    conv.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 1.5 }] } } });
    conv.endTurn("end_turn");
    const t = fold();
    expect(t.items[0]).toMatchObject({ kind: "info", text: "session started · Kiro · claude-opus-5.5" });
    expect(t.engine).toBe("kiro");
    expect(t.items.filter((i) => i.kind === "text").map((i) => (i as { text: string }).text)).toEqual(["Hello"]);
    expect(t.items.filter((i) => i.kind === "thinking").map((i) => (i as { text: string }).text)).toEqual(["Thinking"]);
    expect(t.usage).toMatchObject({ totalTokens: 250_000, contextWindow: 1_000_000 });
    // Part-way through the stream the text already shows, as it streams.
    const partial = new Transcript();
    for (const e of events.slice(0, events.findIndex((e) => (e.payload as { type?: string }).type === "assistant" && JSON.stringify(e.payload).includes("Hello")))) partial.apply(e);
    expect(partial.items.some((i) => i.kind === "text" && (i as { text: string }).text === "Hello")).toBe(true);
    // The engine crosses a snapshot, and a fold from before it reads as unknown.
    expect(Transcript.from(t.snapshot()).engine).toBe("kiro");
    const { engine: _e, ...old } = t.snapshot();
    expect(Transcript.from(old).engine).toBeNull();
  });

  it("draws no row for the `requesting` status the engine writes before each prompt (AFK-9960)", () => {
    const turn = (requesting: boolean) => {
      const { conv, fold } = session();
      conv.beginTurn();
      if (requesting) conv.status("requesting");
      conv.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
      conv.endTurn("end_turn");
      // Each row's id is its event's seq, which the extra event moves on.
      return fold().items.map(({ id: _id, ...row }) => row);
    };
    expect(turn(true)).toEqual(turn(false));
  });

  it("drops what a load replays, so a revive's first result counts only its own turn", () => {
    const { conv, events } = session();
    conv.replaying = true;
    conv.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } });
    conv.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 9 }] } } });
    conv.replaying = false;
    conv.beginTurn();
    conv.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", replay: true, promptTurnSummaries: [{ unit: "credit", usage: 9 }] } } });
    conv.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 1 }] } } });
    conv.endTurn("end_turn");
    const result = events.map((e) => e.payload as Record<string, unknown>).find((m) => m.type === "result")!;
    expect(result.total_cost_usd).toBeCloseTo(0.04);
    expect(result.modelUsage).toEqual({ "claude-opus-5.5": { costUSD: expect.closeTo(0.04, 6), provider: "kiro" } });
    expect(events.some((e) => JSON.stringify(e.payload).includes('"old"'))).toBe(false);
  });

  it("says a Claude Code session's start as it always did", () => {
    const t = new Transcript();
    t.apply({ seq: 1, sessionId: "s", type: "sdk", payload: { type: "system", subtype: "init", model: "claude-opus-5" }, createdAt: "2026-11-12T00:00:00Z" });
    expect(t.items[0]).toMatchObject({ text: "session started · claude-opus-5" });
    expect(t.engine).toBe("claude");
  });
});
