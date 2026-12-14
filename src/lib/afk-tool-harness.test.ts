import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { LiveSessionFace } from "./live-session-face";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import { toolCommand } from "../../runner/scripted-cli.mts";
import { harnessCallOf, withHarnessCalls } from "./guardrails/afk-tool-harness";
import { KiroConverter } from "./kiro-convert";
import { mapKiroTool } from "./kiro-tools";
import { makeRules } from "./redaction";
import { handOverStep, promptFor, type TurnEnd } from "./rest-verdict";
import { sessionRowsSql, type SessionRow } from "./rule-compliance";
import { denyListVerdict, POD_ROOTS } from "./guardrails/deny-list";
import { serve } from "./docs-mcp";
import { hashToken, RunnerLink, SHELL_WAIT, splitOptions, type ShellCallMessage } from "./runner-link";
import { defTool } from "./harness-tool";
import { emptyTurn } from "./session-runner";
import { dischargesFinding, SessionTurnEnds } from "./session-turn-ends";
import { eventRecords } from "./siem-export";
import { filedCall } from "./store/bound/products";
import { createProduct } from "./store/bound/products";
import { appendSessionEvent, createSession, listSessionEvents, setSessionRunner } from "./store/bound/sessions";
import { pgliteDriver } from "./store/driver";
import { runPgMigrations } from "./store/migrations";
import { agendaFrom, publishedDesign, toolHeaderParts, Transcript, type Item } from "./transcript";

/**
 * A shell call to `afk-tool` read as the harness call it stands for
 * (AFK-7503): the command exactly as part 1's scripted step writes it
 * (`toolCommand`), read where afk first takes it, and each reader AFK-7463's
 * record lists in its section 6 reading it as the same call made over MCP.
 */

let n = 0;
const id = () => `toolu_${n++}`;

/** One assistant message making each call, over MCP or through afk-tool as a Bash call. */
function calls(via: "mcp" | "afk-tool", list: [tool: string, input: Record<string, unknown>, useId: string][], mid = `msg_${n++}`) {
  return {
    type: "assistant",
    message: {
      id: mid,
      role: "assistant",
      content: list.map(([tool, input, useId]) =>
        via === "mcp" ? { type: "tool_use", id: useId, name: `mcp__harness__${tool}`, input } : { type: "tool_use", id: useId, name: "Bash", input: { command: toolCommand(tool, input) } },
      ),
    },
    parent_tool_use_id: null,
    session_id: "cli",
  };
}

const result = (useId: string, text: string) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: useId, content: [{ type: "text", text }] }] },
  parent_tool_use_id: null,
  session_id: "cli",
});

const bash = (command: string, useId = id()) => ({
  type: "assistant",
  message: { id: `msg_${n++}`, role: "assistant", content: [{ type: "tool_use", id: useId, name: "Bash", input: { command } }] },
  parent_tool_use_id: null,
  session_id: "cli",
});

function fold(messages: unknown[]): Transcript {
  const t = new Transcript();
  messages.forEach((payload, i) => t.apply({ seq: i + 1, sessionId: "s", type: "sdk", payload, createdAt: "2026-11-16T12:00:00Z" } as SessionEvent));
  return t;
}

const tools = (items: Item[]) => items.filter((i): i is Extract<Item, { kind: "tool" }> => i.kind === "tool");

/** The same turn of harness calls, made both ways, with the ids each call is answered under. */
function turn(via: "mcp" | "afk-tool") {
  const ids = { read: "toolu_read", agenda: "toolu_agenda", design: "toolu_design", add: "toolu_add", end: "toolu_end" };
  return [
    calls(via, [["read_todo", { todo_id: "FIX-16" }, ids.read]]),
    result(ids.read, '{"ref":"FIX-16"}'),
    calls(via, [["set_agenda", { decisions: [{ decision: "Which board", answer: "The first" }, { decision: "Which colour" }] }, ids.agenda]]),
    result(ids.agenda, "Agenda set."),
    calls(via, [["publish_design", { dir: "/w/design", note: "First boards" }, ids.design]]),
    result(ids.design, JSON.stringify({ design: "0b5d3a52-7c1e-4b8e-9a7e-2f3c4d5e6f70", version: 1, title: "Boards", stills: ["https://hub/api/designs/0b5d3a52-7c1e-4b8e-9a7e-2f3c4d5e6f70/1/a.png"] })),
    calls(via, [["add_todo", { title: "Find the receipt", body: "Where it went." }, ids.add]]),
    result(ids.add, '{"ref":"FIX-17","id":"todo-17"}'),
    calls(via, [["end_session", {}, ids.end]]),
    result(ids.end, "Ending."),
  ];
}

describe("which shell calls are harness calls (AFK-7503)", () => {
  it("reads afk-tool <tool> with its JSON in a quoted heredoc as mcp__harness__<tool> with that input", () => {
    expect(harnessCallOf(toolCommand("read_todo", { todo_id: "it's \"$HOME\"" }))).toEqual({ name: "mcp__harness__read_todo", input: { todo_id: "it's \"$HOME\"" } });
    expect(harnessCallOf(`afk-tool create_doc <<"EOF"\n{"title":"A",\n "content":"two\\nlines"}\nEOF\n`)).toEqual({ name: "mcp__harness__create_doc", input: { title: "A", content: "two\nlines" } });
  });

  it("reads afk-tool browser_<tool> as the session's Playwright call, which a Kiro session's runner serves (AFK-10252)", () => {
    expect(harnessCallOf(toolCommand("browser_navigate", { url: "https://app.localhost" }))).toEqual({ name: "mcp__playwright__browser_navigate", input: { url: "https://app.localhost" } });
    expect(harnessCallOf(toolCommand("browser_take_screenshot", {}))).toEqual({ name: "mcp__playwright__browser_take_screenshot", input: {} });
  });

  it("leaves afk-tool list, afk-tool help and every other shape a shell call", () => {
    for (const command of [
      "afk-tool list",
      "afk-tool help read_todo",
      "afk-tool help <<'JSON'\n{}\nJSON",
      "afk-tool list <<'JSON'\n{}\nJSON",
      // JSON piped from a file, or from another command
      "afk-tool read_todo < input.json",
      "cat input.json | afk-tool read_todo",
      // chained after, or before, another command
      "cd /w && afk-tool read_todo <<'JSON'\n{}\nJSON",
      "afk-tool read_todo <<'JSON'\n{}\nJSON\necho done",
      // an unquoted heredoc, which the shell expands
      "afk-tool read_todo <<JSON\n{}\nJSON",
      // a body that isn't one JSON object, or a word after the tool
      "afk-tool read_todo <<'JSON'\n[1]\nJSON",
      "afk-tool read_todo <<'JSON'\n{ not json\nJSON",
      "afk-tool read_todo extra <<'JSON'\n{}\nJSON",
      "afk-tool read_todo",
    ]) {
      expect(harnessCallOf(command), command).toBeNull();
    }
  });

  it("keeps the message itself where nothing in it is a harness call, and marks a mapped block", () => {
    const plain = bash("afk-tool list");
    expect(withHarnessCalls(plain)).toBe(plain);
    const mapped = withHarnessCalls(calls("afk-tool", [["read_todo", { todo_id: "FIX-16" }, "toolu_x"]]));
    expect(mapped.message.content).toEqual([{ type: "tool_use", id: "toolu_x", name: "mcp__harness__read_todo", input: { todo_id: "FIX-16" }, via: "afk-tool" }]);
  });
});

describe("a Claude Code session's afk-tool calls, where afk takes them (AFK-7503)", () => {
  it("stores and hands the session the harness call, and leaves afk-tool list a Bash call", async () => {
    const product = await createProduct(`Call map ${Math.random()}`);
    const row = await createSession("product", product.id, "a call map check");
    await setSessionRunner(row.id, hashToken("t"));
    const link = new RunnerLink(row.id, "t", 0);
    const it = link[Symbol.asyncIterator]();
    const list = bash("afk-tool list", "toolu_list");
    const read = calls("afk-tool", [["read_todo", { todo_id: "FIX-16" }, "toolu_read"]]);
    void link.deliver([
      { seq: 1, message: list },
      { seq: 2, message: read },
    ]);
    expect((await it.next()).value).toBe(list);
    const taken = (await it.next()).value as typeof read;
    expect(taken.message.content[0]).toMatchObject({ name: "mcp__harness__read_todo", input: { todo_id: "FIX-16" }, via: "afk-tool" });
    const stored = (await listSessionEvents(row.id)).filter((e) => e.type === "sdk").map((e) => (e.payload as typeof read).message.content[0]);
    expect(stored).toEqual([
      expect.objectContaining({ name: "Bash", input: { command: "afk-tool list" } }),
      expect.objectContaining({ name: "mcp__harness__read_todo", input: { todo_id: "FIX-16" }, via: "afk-tool" }),
    ]);
  });

  it("folds into the same rows, cards, designs and decisions strip as the calls made over MCP", () => {
    const mcp = fold(turn("mcp")).items;
    // Folded as stored, and as an event stored before afk read it so.
    for (const shell of [fold(turn("afk-tool").map(withHarnessCalls)).items, fold(turn("afk-tool")).items]) {
      expect(shell.map(({ id: _, ...i }) => i)).toEqual(mcp.map(({ id: _, ...i }) => i));
      expect(tools(shell).map((t) => toolHeaderParts(t.name, t.input, t.result))).toEqual(tools(mcp).map((t) => toolHeaderParts(t.name, t.input, t.result)));
      expect(tools(shell).map((t) => publishedDesign(t.name, t.result))).toEqual(tools(mcp).map((t) => publishedDesign(t.name, t.result)));
      expect(agendaFrom(shell)).toEqual(agendaFrom(mcp));
    }
    expect(tools(mcp).map((t) => publishedDesign(t.name, t.result)).filter(Boolean)).toHaveLength(1);
    expect(agendaFrom(mcp)).not.toBeNull();
  });

  it("folds a streamed afk-tool call as its harness row once its input is whole", () => {
    const t = new Transcript();
    const stream = (event: unknown, seq: number) => t.apply({ seq, sessionId: "s", type: "sdk", payload: { type: "stream_event", event }, createdAt: "2026-11-16T12:00:00Z" } as SessionEvent);
    stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_s", name: "Bash" } }, 1);
    stream({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: toolCommand("read_todo", { todo_id: "FIX-16" }) }) } }, 2);
    stream({ type: "content_block_stop", index: 0 }, 3);
    expect(tools(t.items)[0]).toMatchObject({ name: "mcp__harness__read_todo", input: { todo_id: "FIX-16" } });
  });

  it("stays a Bash row for afk-tool list, afk-tool help and a call piped from a file", () => {
    const rows = tools(fold([bash("afk-tool list"), bash("afk-tool help read_todo"), bash("afk-tool read_todo < in.json")]).items);
    expect(rows.map((r) => r.name)).toEqual(["Bash", "Bash", "Bash"]);
  });
});

describe("a Kiro session's afk-tool calls (AFK-7503)", () => {
  it("maps a run_command running afk-tool <tool> to the harness call, and afk-tool list to Bash", () => {
    const command = toolCommand("read_todo", { todo_id: "FIX-16" });
    expect(mapKiroTool({ toolCallId: "run_command_1", kind: "execute", rawInput: { command } })).toEqual({ name: "mcp__harness__read_todo", input: { todo_id: "FIX-16" }, via: "afk-tool" });
    expect(mapKiroTool({ toolCallId: "run_command_2", kind: "execute", rawInput: { command: "afk-tool list" } })).toEqual({ name: "Bash", input: { command: "afk-tool list" } });
  });

  it("folds into the harness call's row through the converter", () => {
    const events: SessionEvent[] = [];
    const conv = new KiroConverter({
      emit: (m) => events.push({ seq: events.length + 1, sessionId: "s1", type: "sdk", payload: m, createdAt: "2026-11-16T12:00:00Z" }),
      processKey: "kiro:p1",
      creditPrice: 0.04,
      cwd: "/w",
      mcpServers: [],
    });
    conv.sessionId = "sess_00000000-0000-0000-0000-000000000001";
    const run = (toolCallId: string, command: string, output: string) => {
      const rawInput = { command, run_in_background: false };
      conv.update({ sessionUpdate: "tool_call", toolCallId, title: "Run Command", kind: "execute", status: "pending", rawInput });
      conv.update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", rawInput });
      conv.update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawInput, rawOutput: { output, exitCode: 0 } });
    };
    run("run_command_list", "afk-tool list", "read_todo\nend_session");
    run("run_command_read", toolCommand("read_todo", { todo_id: "FIX-16" }), '{"ref":"FIX-16"}');
    const t = new Transcript();
    for (const e of events) t.apply(e);
    expect(tools(t.items).map((r) => [r.name, r.input, r.result])).toEqual([
      ["Bash", { command: "afk-tool list" }, "read_todo\nend_session"],
      ["mcp__harness__read_todo", { todo_id: "FIX-16" }, '{"ref":"FIX-16"}'],
    ]);
  });
});

describe("the readers keyed on a harness tool's name, on a mapped call (AFK-7503)", () => {
  /** A turn's record as recordTurn leaves it, for each message of a turn. */
  async function recorded(messages: unknown[]) {
    const face = { id: "s", finishing: true, turn: emptyTurn(), turnToolNames: new Map<string, string>(), record: async () => ({}) } as unknown as LiveSessionFace;
    const ends = new SessionTurnEnds(face);
    for (const m of messages) if ((m as { type: string }).type === "assistant") await ends.recordTurn(m as Parameters<SessionTurnEnds["recordTurn"]>[0]);
    return face.turn;
  }

  it("ends the turn, discharges a finding and judges the rest as for the call over MCP", async () => {
    const mcp = await recorded(turn("mcp"));
    const shell = await recorded(turn("afk-tool").map(withHarnessCalls));
    expect(shell).toEqual(mcp);
    expect(shell.endSession).toBe(true);
    expect(shell.tools.map((t) => t.name)).toContain("mcp__harness__add_todo");
    expect(shell.tools.filter((t) => dischargesFinding(t.name)).map((t) => t.name)).toEqual(["mcp__harness__add_todo"]);
    // publish_design hands over, and the add_todo after it files: the last decides.
    expect(handOverStep("mcp__harness__publish_design", {})).toBe(true);
    expect(shell.handedOver).toBe(false);
    const asked = (t: typeof shell) => promptFor({ kind: "exploration/product", tasks: [], ...t } as unknown as TurnEnd);
    expect(asked(shell)).toBe(asked(mcp));
    expect(asked(shell)).toContain("- mcp__harness__add_todo");
    expect(asked(shell)).not.toContain("end_session");
  });

  it("counts a mapped call in rule compliance as the call over MCP", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    for (const [sid, via] of [["mcp", "mcp"], ["shell", "afk-tool"]] as const) {
      await driver.query("INSERT INTO sessions (id, altitude, attach_id, title, mode, ref, created_at) VALUES ($1, 'todo', 't', 'x', 'do', $2, '2026-10-10T10:00:00Z')", [sid, `AFK-${sid}`]);
      const messages = [
        ...turn(via),
        calls(via, [["close_todo", { todo_id: `AFK-${sid}`, outcome: "done" }, "toolu_close"]]),
        { type: "result", duration_ms: 1000, permission_denials: [] },
      ];
      for (const m of messages.map(withHarnessCalls)) {
        await driver.query("INSERT INTO session_events (session_id, type, payload, created_at) VALUES ($1, 'sdk', $2, '2026-10-10T10:00:00Z')", [sid, JSON.stringify(m)]);
      }
    }
    const rows = (await driver.query(sessionRowsSql({ from: "2026-09-01", to: "2026-11-01" }), [])).rows as unknown as SessionRow[];
    const [mcp, shell] = ["mcp", "shell"].map((sid) => {
      const { session_id: _, ref: __, created_at: ___, ...counts } = rows.find((r) => r.session_id === sid)!;
      return counts;
    });
    expect(shell).toEqual(mcp);
    expect(shell).toMatchObject({ add_todos: 1, close_calls: 1, calls_after_close: 0 });
  });

  it("finds the filer's add_todo in the store, and exports each mapped call under its harness name", async () => {
    const product = await createProduct(`Call map ${Math.random()}`);
    const row = await createSession("product", product.id, "a filer");
    await setSessionRunner(row.id, hashToken("t"));
    const link = new RunnerLink(row.id, "t", 0);
    const it = link[Symbol.asyncIterator]();
    const todoId = `todo-${Math.random().toString(36).slice(2)}`;
    void link.deliver([
      { seq: 1, message: calls("afk-tool", [["add_todo", { title: "Find the receipt", body: "Where it went." }, "toolu_add"]]) },
      { seq: 2, message: result("toolu_add", JSON.stringify({ ref: "FIX-17", id: todoId })) },
    ]);
    await it.next();
    await it.next();
    expect(await filedCall(row.id, todoId, new Date().toISOString())).toEqual({ title: "Find the receipt", body: "Where it went." });
    const [stored] = (await listSessionEvents(row.id)).filter((e) => e.type === "sdk");
    const records = eventRecords(stored, undefined, makeRules([]));
    const call = records.find((r) => r.eventName === "afk.tool.call")!;
    expect(call.attributes).toEqual(expect.arrayContaining([{ key: "afk.tool.name", value: { stringValue: "mcp__harness__add_todo" } }]));
    expect(call.body.stringValue).toBe(JSON.stringify({ title: "Find the receipt", body: "Where it went." }));
  });
});

describe("afk-tool calls inside a shell command (AFK-8206)", () => {
  const read = defTool("read_todo", "Reads a todo.", { todo_id: z.string() }, async ({ todo_id }) => JSON.stringify({ ref: todo_id }));
  const add = defTool("add_todo", "Files a todo.", { title: z.string(), body: z.string().optional() }, async () => JSON.stringify({ ref: "FIX-30", id: "todo-30" }));
  const call = (tool: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id: n++, method: "tools/call", params: { name: tool, arguments: args } });
  const heredoc = (tool: string, json: string) => `afk-tool ${tool} <<'JSON'\n${json}\nJSON`;
  /** The shapes AFK-7508's replays made: after a cd, piped into python, and in a loop over refs. */
  const shapes = {
    cd: `cd /afk-disk/scratch && ${heredoc("read_todo", '{"todo_id":"FIX-16"}')}`,
    pipe: `afk-tool read_todo <<'JSON' | python3 -c 'import json,sys; print(json.load(sys.stdin)["ref"])'\n{"todo_id":"FIX-17"}\nJSON`,
    loop: `for r in FIX-18 FIX-19; do afk-tool read_todo <<JSON\n{"todo_id":"$r"}\nJSON\ndone`,
  };
  /** What the deny list refuses, chained to a shape. */
  const refused = ["rm", "-rf", "~"].join(" ");

  /** A runner's link whose session records each call as `attach` does, into the store, and keeps them. */
  async function linked() {
    const product = await createProduct(`Shell calls ${Math.random()}`);
    const row = await createSession("product", product.id, "a shell call check");
    await setSessionRunner(row.id, hashToken("t"));
    const link = new RunnerLink(row.id, "t", 0);
    link.bind(splitOptions({ mcpServers: { harness: await serve([read, add], "harness") } }).callbacks);
    const recorded: ShellCallMessage[] = [];
    link.onShellCall = async (m) => {
      recorded.push(m);
      await appendSessionEvent(row.id, "sdk", m);
    };
    const taking = link[Symbol.asyncIterator]();
    let seq = 0;
    const deliver = async (...messages: unknown[]) => {
      const delivered = link.deliver(messages.map((message) => ({ seq: ++seq, message })));
      const taken: unknown[] = [];
      for (const _ of messages) taken.push((await taking.next()).value);
      // Acked only once the next is taken: stored, and so read for shell calls, already.
      void delivered;
      return taken;
    };
    return { row, link, recorded, deliver };
  }

  it("records each call a compound command makes as its tool, under that Bash call, once", async () => {
    const { row, link, recorded, deliver } = await linked();
    await deliver(bash(shapes.cd, "toolu_cd"));
    await link.mcp("harness", call("read_todo", { todo_id: "FIX-16" }), "c-cd", { command: true });
    await deliver(result("toolu_cd", '{"ref":"FIX-16"}'), bash(shapes.pipe, "toolu_pipe"));
    await link.mcp("harness", call("read_todo", { todo_id: "FIX-17" }), "c-pipe", { command: true });
    await deliver(result("toolu_pipe", "FIX-17"), bash(shapes.loop, "toolu_loop"));
    await link.mcp("harness", call("read_todo", { todo_id: "FIX-18" }), "c-loop-1", { command: true });
    await link.mcp("harness", call("read_todo", { todo_id: "FIX-19" }), "c-loop-2", { command: true });
    // A resend under the same call id is the same call, recorded once.
    await link.mcp("harness", call("read_todo", { todo_id: "FIX-19" }), "c-loop-2", { command: true });
    await deliver(result("toolu_loop", '{"ref":"FIX-18"}\n{"ref":"FIX-19"}'));
    // The CLI's own MCP calls are its own rows already.
    await link.mcp("harness", call("read_todo", { todo_id: "FIX-20" }), "c-mcp");

    const uses = recorded.filter((m) => m.type === "assistant").map((m) => (m.message.content as Record<string, unknown>[])[0]);
    expect(uses).toEqual([
      { type: "tool_use", id: "afk-tool-c-cd", name: "mcp__harness__read_todo", input: { todo_id: "FIX-16" }, via: "afk-tool", shell: "toolu_cd" },
      { type: "tool_use", id: "afk-tool-c-pipe", name: "mcp__harness__read_todo", input: { todo_id: "FIX-17" }, via: "afk-tool", shell: "toolu_pipe" },
      { type: "tool_use", id: "afk-tool-c-loop-1", name: "mcp__harness__read_todo", input: { todo_id: "FIX-18" }, via: "afk-tool", shell: "toolu_loop" },
      { type: "tool_use", id: "afk-tool-c-loop-2", name: "mcp__harness__read_todo", input: { todo_id: "FIX-19" }, via: "afk-tool", shell: "toolu_loop" },
    ]);
    expect(recorded.filter((m) => m.type === "user").map((m) => m.message.content)).toEqual(
      ["FIX-16", "FIX-17", "FIX-18", "FIX-19"].map((ref) => [{ type: "tool_result", tool_use_id: expect.stringMatching(/^afk-tool-c-/), content: [{ type: "text", text: JSON.stringify({ ref }) }], is_error: false }]),
    );

    // Read from session_events, each call is a row for its tool inside its Bash row, in call order.
    const items = tools(fold((await listSessionEvents(row.id)).filter((e) => e.type === "sdk").map((e) => e.payload)).items);
    expect(items.map((t) => [t.name, t.shell ?? null, (t.input as { todo_id?: string }).todo_id ?? null])).toEqual([
      ["Bash", null, null],
      ["mcp__harness__read_todo", "toolu_cd", "FIX-16"],
      ["Bash", null, null],
      ["mcp__harness__read_todo", "toolu_pipe", "FIX-17"],
      ["Bash", null, null],
      ["mcp__harness__read_todo", "toolu_loop", "FIX-18"],
      ["mcp__harness__read_todo", "toolu_loop", "FIX-19"],
    ]);
    expect(items[1].result).toBe('{"ref":"FIX-16"}');
    await link.retire();
  });

  it("leaves a call that is its command's whole to the map that already reads it, and records the rest beside it", async () => {
    const { link, recorded, deliver } = await linked();
    await deliver(calls("afk-tool", [["read_todo", { todo_id: "FIX-21" }, "toolu_lone"]]));
    await link.mcp("harness", call("read_todo", { todo_id: "FIX-21" }), "c-lone", { command: true });
    expect(recorded).toEqual([]);
    // Parallel shell calls: a plain one, and a compound one beside it.
    await deliver(result("toolu_lone", '{"ref":"FIX-21"}'), {
      ...bash("ls"),
      message: { id: "msg_two", role: "assistant", content: [{ type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "ls" } }, { type: "tool_use", id: "toolu_b", name: "Bash", input: { command: shapes.cd } }] },
    });
    await link.mcp("harness", call("read_todo", { todo_id: "FIX-16" }), "c-b", { command: true });
    expect(recorded[0]).toMatchObject({ type: "assistant", message: { id: "msg_two", content: [{ id: "afk-tool-c-b", shell: "toolu_b" }] }, parent_tool_use_id: null });
    await link.retire();
  });

  it("records a call that comes before its shell call under none, and then reads its lone map as Bash", async () => {
    const wait = SHELL_WAIT.ms;
    SHELL_WAIT.ms = 20;
    try {
      const { link, recorded, deliver } = await linked();
      await link.mcp("harness", call("add_todo", { title: "Early" }), "c-early", { command: true });
      expect(recorded[0]).toMatchObject({ message: { content: [{ id: "afk-tool-c-early", name: "mcp__harness__add_todo" }] } });
      expect((recorded[0].message.content as Record<string, unknown>[])[0].shell).toBeUndefined();
      const [taken] = (await deliver(calls("afk-tool", [["add_todo", { title: "Early" }, "toolu_late"]]))) as { message: { content: { name: string }[] } }[];
      expect(taken.message.content[0].name).toBe("Bash");
      await link.retire();
    } finally {
      SHELL_WAIT.ms = wait;
    }
  });

  it("folds a call made inside the first of two shell calls inside it, ahead of the second", () => {
    const two = { ...bash("ls"), message: { id: "msg_2", role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: shapes.cd } }, { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "ls" } }] } };
    const inner = { type: "assistant", message: { id: "msg_2", role: "assistant", content: [{ type: "tool_use", id: "afk-tool-c", name: "mcp__harness__read_todo", input: { todo_id: "FIX-16" }, via: "afk-tool", shell: "toolu_1" }] }, parent_tool_use_id: null };
    expect(tools(fold([two, inner]).items).map((t) => t.toolId)).toEqual(["toolu_1", "afk-tool-c", "toolu_2"]);
  });

  it("counts a recorded call in turn ends, rule compliance and filedCall as the call over MCP", async () => {
    const { row, link, recorded, deliver } = await linked();
    await deliver(bash(`cd /w && ${heredoc("add_todo", '{"title":"Find the receipt","body":"Where it went."}')} | tail -1`, "toolu_add"));
    await link.mcp("harness", call("add_todo", { title: "Find the receipt", body: "Where it went." }), "c-add", { command: true });
    await link.retire();

    const face = { id: "s", finishing: true, turn: emptyTurn(), turnToolNames: new Map<string, string>(), record: async () => ({}) } as unknown as LiveSessionFace;
    const ends = new SessionTurnEnds(face);
    for (const m of recorded) if (m.type === "assistant") await ends.recordTurn(m as unknown as Parameters<SessionTurnEnds["recordTurn"]>[0]);
    expect(face.turn.tools.map((t) => t.name)).toEqual(["mcp__harness__add_todo"]);
    expect(dischargesFinding(face.turn.tools[0].name)).toBe(true);
    expect(await filedCall(row.id, "todo-30", new Date().toISOString())).toEqual({ title: "Find the receipt", body: "Where it went." });

    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    await driver.query("INSERT INTO sessions (id, altitude, attach_id, title, mode, ref, created_at) VALUES ('shell', 'todo', 't', 'x', 'do', 'AFK-shell', '2026-10-10T10:00:00Z')", []);
    for (const m of [bash(shapes.cd, "toolu_x"), ...recorded, { type: "result", duration_ms: 1000, permission_denials: [] }]) {
      await driver.query("INSERT INTO session_events (session_id, type, payload, created_at) VALUES ('shell', 'sdk', $1, '2026-10-10T10:00:00Z')", [JSON.stringify(m)]);
    }
    const rows = (await driver.query(sessionRowsSql({ from: "2026-09-01", to: "2026-11-01" }), [])).rows as unknown as SessionRow[];
    expect(rows.find((r) => r.session_id === "shell")).toMatchObject({ add_todos: 1 });
  });

  it("leaves a compound command holding an afk-tool call to the deny list, as Bash", () => {
    for (const command of [`${shapes.cd} && ${refused}`, `${refused}; ${shapes.pipe}`, `${shapes.loop}; ${refused}`]) {
      expect(harnessCallOf(command), command).toBeNull();
      expect(denyListVerdict(command, "/afk-disk/workspace", POD_ROOTS), command).toMatch(/^afk's deny list refused this/);
    }
    // The replays' shapes stay Bash to the hooks and the map alike.
    for (const command of Object.values(shapes)) expect(harnessCallOf(command)).toBeNull();
  });
});
