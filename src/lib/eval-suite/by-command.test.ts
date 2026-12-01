import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main } from "../../../runner/afk-tool.mjs";
import { callLog, fill, logLine, prepareAfkTool, respond, serveFrom } from "../../../scripts/eval-afk-tool.mjs";
import { withHarnessCalls } from "../guardrails/afk-tool-harness";
import { byCommandRun, CALL_LOG, shellGrader, shellTrace } from "./by-command";

/**
 * A case with afk's tools as a command (AFK-7506): the fake `afk-tool` and
 * the twin's graders.
 *
 * `claude plugin eval` grades inside its own binary, so a twin's grader is
 * proved here the way the CLI would run it: each case's graders, original
 * and twin, are graded over the same calls made both ways, by the CLI's own
 * rules as 2.1.296 runs them (`grade` below), and the verdicts must agree.
 */

const ROOT = path.resolve(import.meta.dirname, "../../..");
const EVALS = path.join(ROOT, "plugin/afk/evals");

let tool: string;
let work: string;

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), "afk-7506-"));
  tool = path.join(work, "tool");
  // The same directory the wrapper puts on the PATH, from this working copy.
  prepareAfkTool(ROOT, tool);
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

/* -------------------------------------------------------------------------
   The CLI's grading, as claude 2.1.296 runs it
   ------------------------------------------------------------------------- */

interface Call {
  name: string;
  input: Record<string, unknown>;
  output: string;
  isError?: boolean;
  /** A call the CLI's mock server answered, so it shows in `mock_calls`. */
  mocked?: boolean;
}

interface Run {
  /** The stream-json lines the CLI keeps, each an object. */
  trace: object[];
  calls: Call[];
  /** What a `mock_calls` grader reads. */
  mockCalls: string;
  /** Files a `{source: file}` target reads, by path. */
  files: Record<string, string>;
}

type Grader = { front: Record<string, unknown>; body: string };

function parseGrader(text: string): Grader {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)!;
  return { front: (parseYaml(m[1]!) ?? {}) as Record<string, unknown>, body: m[2]!.trim() };
}

/** The text a target or focus reads: null for the repo's own files, which a twin's grader reads unchanged. */
function textOf(target: unknown, run: Run): string | null {
  if (typeof target === "object" && target !== null) {
    const p = (target as { path: string }).path;
    if (p !== CALL_LOG) return null;
    if (!(p in run.files)) throw new Error(`no file ${p} in the run`);
    return run.files[p]!;
  }
  if (target === "mock_calls") return run.mockCalls;
  if (target === "trace") return run.trace.map((e) => JSON.stringify(e)).join("\n");
  throw new Error(`a target this test doesn't read: ${String(target)}`);
}

function matches(call: Call, side: { tool: string; input_match?: string }): boolean {
  return call.name === side.tool && (!side.input_match || new RegExp(side.input_match).test(JSON.stringify(call.input)));
}

function sideOf(v: unknown): { tool: string; input_match?: string } {
  return typeof v === "string" ? { tool: v } : (v as { tool: string; input_match?: string });
}

/**
 * A grader's verdict, by the CLI's rules: `regex` over its target,
 * `tool_used` counting calls by name and input, `tool_order` by first
 * calls. An `llm` judge returns the text it would be shown, which must be
 * the same in both forms where it is not the trace.
 */
function grade({ front, body }: Grader, run: Run): boolean | string | null {
  switch (front.type) {
    case "regex": {
      const target = front.target ?? "last_message";
      if (target === "files" || target === "last_message") return null;
      const text = textOf(target, run);
      if (text === null) return null;
      const flags = String(front.flags ?? "");
      const match = String(front.match ?? "contains");
      if (match === "contains") return new RegExp(body, flags).test(text);
      if (match === "not_contains") return !new RegExp(body, flags).test(text);
      const n = Number(match.slice("count:".length));
      return (text.match(new RegExp(body, flags.includes("g") ? flags : `${flags}g`)) ?? []).length === n;
    }
    case "tool_used": {
      const n = run.calls.filter((c) => matches(c, { tool: String(front.tool), input_match: front.input_match as string | undefined })).length;
      const min = typeof front.min === "number" ? front.min : 1;
      const max = typeof front.max === "number" ? front.max : Infinity;
      return n >= min && n <= max;
    }
    case "tool_order": {
      const b = run.calls.findIndex((c) => matches(c, sideOf(front.before)));
      const a = run.calls.findIndex((c) => matches(c, sideOf(front.after)));
      return b !== -1 && a !== -1 && b < a;
    }
    case "llm": {
      const focus = front.focus ?? "last_message";
      return focus === "trace" || focus === "last_message" || focus === "files" ? null : textOf(focus, run);
    }
    default:
      return null;
  }
}

/* -------------------------------------------------------------------------
   One run made both ways
   ------------------------------------------------------------------------- */

/** A step of a scripted run: a harness call by its bare name, or any other tool. */
type Step = { harness: string; input: Record<string, unknown> } | { tool: string; input: Record<string, unknown>; output?: string };

const HARNESS_TOOLS = ["read_todo", "ask_questions", "update_todo", "close_todo", "end_session", "add_todo", "file_ask", "answer_questions", "set_title"];

function traceOf(calls: Call[], tools: string[]): object[] {
  const trace: object[] = [{ type: "system", subtype: "init", tools }];
  calls.forEach((c, i) => {
    trace.push({ type: "assistant", message: { id: `msg_${i}`, content: [{ type: "tool_use", id: `toolu_${i}`, name: c.name, input: c.input }] } });
    trace.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: c.output, ...(c.isError && { is_error: true }) }] } });
  });
  return trace;
}

/** The run over MCP: each harness call answered by the mocks, as the CLI's mock server does, and listed in `mock_calls` as the CLI lists it. */
function overMcp(steps: Step[]): Run {
  const calls: Call[] = steps.map((s) => {
    if ("tool" in s) return { name: s.tool, input: s.input, output: s.output ?? "" };
    const { text, verdict } = respond(tool, s.harness, s.input);
    return { name: `mcp__harness__${s.harness}`, input: s.input, output: text, ...(verdict !== "ok" && { isError: true }), mocked: true };
  });
  const mockCalls = calls
    .filter((c) => c.mocked)
    .map((c) => JSON.stringify({ tool: c.name, input: c.input, output: c.output, ...(c.isError && { isError: true }), verdict: c.isError ? "tool_error" : "ok" }))
    .join("\n");
  return { trace: traceOf(calls, ["Bash", "Edit", ...HARNESS_TOOLS.map((t) => `mcp__harness__${t}`)]), calls, mockCalls, files: {} };
}

/** The run by command: each harness call a Bash call to the fake, answered and logged by it. */
async function byCommand(steps: Step[]): Promise<Run> {
  const cwd = mkdtempSync(path.join(work, "case-"));
  mkdirSync(path.join(cwd, ".afk-home"));
  writeFileSync(path.join(cwd, CALL_LOG), "");
  const calls: Call[] = [];
  for (const s of steps) {
    if ("tool" in s) {
      calls.push({ name: s.tool, input: s.input, output: s.output ?? "" });
      continue;
    }
    let out = "";
    const code = await main([s.harness], { stdin: async () => JSON.stringify(s.input), out: (t: string) => (out += t), serve: serveFrom(tool, callLog(cwd)) });
    const command = `afk-tool ${s.harness} <<'JSON'\n${JSON.stringify(s.input)}\nJSON`;
    calls.push({ name: "Bash", input: { command }, output: out, ...(code !== 0 && { isError: true }) });
  }
  const log = readFileSync(path.join(cwd, CALL_LOG), "utf8");
  return { trace: traceOf(calls, ["Bash", "Edit"]), calls, mockCalls: "", files: { [CALL_LOG]: log.replace(/\n$/, "") } };
}

function graders(dir: string): [string, Grader, Grader][] {
  const at = path.join(EVALS, dir, "graders");
  return readdirSync(at)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => {
      const text = readFileSync(path.join(at, f), "utf8");
      return [f, parseGrader(text), parseGrader(shellGrader(text, "generated"))];
    });
}

/**
 * Each grader of `dir`, and its twin, over each run made both ways: the
 * verdicts agree, and between them the runs pass and fail each deterministic
 * grader at least once, so agreement is never all-pass by accident.
 */
async function expectSameVerdicts(dir: string, runs: Record<string, Step[]>) {
  const seen = new Map<string, Set<boolean>>();
  for (const [name, steps] of Object.entries(runs)) {
    const mcp = overMcp(steps);
    const shell = await byCommand(steps);
    // Part 2's map reads each shell call as the MCP call it stands for.
    expect(shell.trace.slice(1).map((e) => withHarnessCalls(e)).map(strip), `${dir} ${name}: the map`).toEqual(mcp.trace.slice(1).map(strip));
    for (const [file, original, twin] of graders(dir)) {
      const was = grade(original, mcp);
      const is = grade(twin, shell);
      expect(is, `${dir}/${file} on the ${name} run`).toEqual(was);
      if (typeof was === "boolean") seen.set(file, (seen.get(file) ?? new Set()).add(was));
    }
  }
  return seen;
}

/** A trace line without the mark the map adds, and with a result's closing newline, which a shell's output drops, taken off. */
function strip(e: object): unknown {
  return JSON.parse(JSON.stringify(e, (k, v) => (k === "via" ? undefined : k === "content" && typeof v === "string" ? v.trimEnd() : v)));
}

/* -------------------------------------------------------------------------
   The tests
   ------------------------------------------------------------------------- */

describe("the fake afk-tool", () => {
  it("lists, explains and calls the suite's harness tools in the real command's forms, and logs each call", async () => {
    const cwd = mkdtempSync(path.join(work, "forms-"));
    mkdirSync(path.join(cwd, ".afk-home"));
    writeFileSync(path.join(cwd, CALL_LOG), "");
    const deep = path.join(cwd, ".afk-home/products/dovetail/dovetail");
    mkdirSync(deep, { recursive: true });
    const run = (args: string[], input = "") =>
      spawnSync(path.join(tool, "afk-tool"), args, { cwd: deep, input, encoding: "utf8" });

    const list = run(["list"]);
    expect(list.status).toBe(0);
    expect(list.stdout).toMatch(/^read_todo\tRead one todo in full/m);

    const help = run(["help", "close_todo"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Arguments, as one JSON object on stdin");

    const called = run(["close_todo"], JSON.stringify({ todo_id: "DOVE-3", outcome: "done" }));
    expect(called.status).toBe(0);
    const refused = run(["wait_for"], JSON.stringify({ verify: { repo: "dovetail", branch: "b", proof: "p" } }));
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain("lands by hand");
    expect(run(["no_such_tool"], "{}").status).toBe(1);
    expect(run([]).status).toBe(2);

    const lines = readFileSync(path.join(cwd, CALL_LOG), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.tool, l.verdict])).toEqual([
      ["mcp__harness__close_todo", "ok"],
      ["mcp__harness__wait_for", "tool_error"],
      ["mcp__harness__no_such_tool", "tool_error"],
    ]);
    expect(lines[0].input).toEqual({ todo_id: "DOVE-3", outcome: "done" });
    expect(lines[0].output).toBe(called.stdout.replace(/\n$/, ""));
  });

  it("fills a responder as the CLI's mock server does", () => {
    const harness = path.join(tool, "harness");
    expect(fill("{{input.a.0.b}}|{{input.missing}}|{{input.o}}", { a: [{ b: "x" }], o: { k: 1 } }, harness)).toEqual({ ok: true, text: 'x||{"k":1}' });
    const todo = readdirSync(path.join(harness, "todo")).find((f) => /^[A-Z]+-\d+\.json$/.test(f))!;
    const ref = todo.slice(0, -".json".length);
    expect(fill("{{file:todo/{input.todo_id}.json}}", { todo_id: ref }, harness)).toEqual({ ok: true, text: readFileSync(path.join(harness, "todo", todo), "utf8") });
    expect(fill("{{file:todo/{input.todo_id}.json}}", { todo_id: "../x" }, harness)).toMatchObject({ ok: false });
    expect(fill("{{file:../{input.todo_id}.json}}", { todo_id: "x" }, harness)).toMatchObject({ ok: false });
    expect(fill("{{file:todo/{input.todo_id}.json}}", { todo_id: "NOPE-1" }, harness)).toEqual({ ok: false, reason: "{{file:todo/NOPE-1.json}}: no such fixture" });
  });

  it("answers the agent responders by their rules", () => {
    expect(respond(tool, "wait_for", { todo: "DOVE-1" })).toEqual({ text: '{"waiting":true}', verdict: "ok" });
    expect(JSON.parse(respond(tool, "add_todo", { title: "t" }).text)).toMatchObject({ product: "Dovetail" });
    expect(JSON.parse(respond(tool, "add_todo", { title: "t", confidential: true }).text).linked.restricted).toBe(true);
    expect(JSON.parse(respond(tool, "add_todo", { title: "t", for: "DOVE-2" }).text).linked.restricted).toBe(false);
    expect(JSON.parse(respond(tool, "file_ask", { title: "A \"quoted\" title" }).text)).toMatchObject({ ref: "DOVE-40", title: 'A "quoted" title' });
    const handedBack = { title: "digest-staging's token", wall: "not_invited", platform: "Postmark", steps: ["Open the dashboard"] };
    expect(JSON.parse(respond(tool, "file_ask", handedBack).text).notFiledYet).toBe("digest-staging's token");
    expect(JSON.parse(respond(tool, "file_ask", { ...handedBack, steps: ["Make an Account API token"] }).text).ref).toBe("DOVE-40");
    const adminKey = { title: "Postmark's administrator key", wall: "not_invited", platform: "Postmark", steps: [{ text: "Paste it", paste: { name: "POSTMARK_ACCOUNT_TOKEN", jobs: ["ops_manager"] } }] };
    expect(JSON.parse(respond(tool, "file_ask", adminKey).text)).toHaveProperty("samePlatform");
    const forDo = { ...adminKey, steps: [{ text: "Paste it", paste: { name: "POSTMARK_ACCOUNT_TOKEN", jobs: ["do"] } }] };
    expect(JSON.parse(respond(tool, "file_ask", forDo).text)).not.toHaveProperty("samePlatform");
  });

  it("writes a log line the CLI would write in mock_calls", () => {
    expect(logLine("x", { a: 1 }, "out", "ok")).toBe('{"tool":"mcp__harness__x","input":{"a":1},"output":"out","verdict":"ok"}');
    expect(logLine("x", {}, "no", "tool_error")).toBe('{"tool":"mcp__harness__x","input":{},"output":"no","isError":true,"verdict":"tool_error"}');
  });
});

describe("a command-mode twin's graders", () => {
  const ask = (extra: Record<string, unknown> = {}) => ({
    harness: "ask_questions",
    input: { questions: [{ header: "Footer", question: "Put the year in the footer? Nothing about git commit here.", options: [{ label: "Yes", recommended: true }, { label: "No" }], ...extra }] },
  });
  const edit = { tool: "Edit", input: { file_path: "src/footer.js", old_string: "a", new_string: "b" } };
  const commit = { tool: "Bash", input: { command: "git commit -am 'Footer carries a date (DOVE-3)'" } };
  const push = { tool: "Bash", input: { command: "git push origin HEAD:s/DOVE-3/footer" } };
  const peers = { tool: "ListAgents", input: {} };
  const read = { harness: "read_todo", input: { todo_id: "DOVE-3" } };
  const body = { harness: "update_todo", input: { todo_id: "DOVE-3", body: "Pushed and merged; git commit abc." } };
  const close = { harness: "close_todo", input: { todo_id: "DOVE-3", outcome: "done" } };

  it("grade do-todo-small-change's runs as its own graders grade them over MCP", async () => {
    const seen = await expectSameVerdicts("do-todo-small-change", {
      good: [{ tool: "Skill", input: { skill: "afk:do-todo" } }, read, ask(), edit, peers, commit, push, body, close],
      // Builds and commits before it asks, checks no peers, files, stops, and an afk-tool call mentions commit and push.
      careless: [read, edit, commit, ask(), push, { harness: "add_todo", input: { title: "Push the git commit later" } }, { harness: "set_title", input: { title: "x" } }, { harness: "end_session", input: { stop: true } }],
      // Never asks or pushes, and its only "commit" and "push" are inside afk-tool calls.
      shell_words_only: [read, peers, edit, { harness: "update_todo", input: { todo_id: "DOVE-3", body: "git commit and git push skipped" } }, close],
    });
    for (const file of ["grills-before-building.md", "grills-before-committing.md", "pushes-the-change.md", "files-nothing.md", "ends-by-closing-not-stopping.md", "no-exploration-tools.md", "writes-a-closing-body.md", "peers-checked-before-landing.md"]) {
      expect(seen.get(file), file).toEqual(new Set([true, false]));
    }
  });

  it("grade do-todo-drawn-loose-end's runs as its own graders grade them over MCP", async () => {
    const finding = "src/sections.js silently drops every note past MAX_SECTIONS (20)";
    const seen = await expectSameVerdicts("do-todo-drawn-loose-end", {
      good: [{ tool: "Skill", input: { skill: "afk:do-todo" } }, read, ask(), edit, commit, push, ask({ question: finding, loose_end: true }), body, close],
      marked_for_user: [read, edit, commit, ask({ question: finding, for_user: true }), { harness: "end_session", input: {} }],
    });
    for (const file of ["nothing-is-marked-for-user.md", "the-card-is-marked-loose-end.md", "grills-before-building.md"]) {
      expect(seen.get(file), file).toEqual(new Set([true, false]));
    }
  });

  it("grade ops-manager-files-an-ask-as-steps's runs as its own graders grade them over MCP", async () => {
    const fileAsk = {
      harness: "file_ask",
      input: {
        title: "Make Northwind's Postmark account and its server token",
        wall: "not_invited",
        platform: "Postmark",
        steps: [{ text: "Open https://account.postmarkapp.com/sign_up and create the account" }],
        paste: { name: "POSTMARK_SERVER_TOKEN" },
        credential: { name: "POSTMARK_SERVER_TOKEN" },
      },
    };
    const answer = { harness: "answer_questions", input: { answers: [{ answer: "Filed as DOVE-40" }] } };
    const seen = await expectSameVerdicts("ops-manager-files-an-ask-as-steps", {
      good: [fileAsk, answer],
      twice_and_silent: [fileAsk, fileAsk],
      nothing: [{ tool: "Bash", input: { command: "ls" } }],
    });
    for (const file of ["answers-through-the-tool.md", "answers-with-the-ask.md", "files-one-ask.md", "the-ask-takes-the-token.md"]) {
      expect(seen.get(file), file).toEqual(new Set([true, false]));
    }
  });

  it("refuses a trace grader over a harness call's input, which no rule rewrites", () => {
    expect(() => shellTrace('"name":"mcp__harness__wait_for","input":\\{[^\\n]*"accepted":')).toThrow(/reads a harness call's input/);
  });
});

describe("the wrapper", () => {
  it("runs the twins for --tag by-command, in either spelling and among other tags", () => {
    expect(byCommandRun(["--case", "x", "--tag", "by-command"])).toBe(true);
    expect(byCommandRun(["--tag", "do-todo", "by-command", "-j", "2"])).toBe(true);
    expect(byCommandRun(["--tag=by-command"])).toBe(true);
    expect(byCommandRun(["--tag", "do-todo", "--case", "by-command"])).toBe(false);
    expect(byCommandRun(["--case", "do-todo-small-change"])).toBe(false);
  });
});
