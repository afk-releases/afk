import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentBlock } from "./attachments";
import { acpCanUseToolFor, refusalHooks, scheduledPassGuarded } from "./guardrails/approval";
import { KIRO_LINE } from "./guardrails/runner-kill";
import { SCHEDULED_PASS_TASK } from "./guardrails/scheduled-pass";
import type { AcpHookTable } from "./guardrails/acp-hooks";
import { MEMORY_INDEX, MEMORY_WRITE_MATCHER, withMemorySync, type Exchange } from "./memory-sync";
import { simulatorAppRefusal } from "./simulators";

const SIMULATOR_APP_REFUSAL = simulatorAppRefusal("open -a Simulator");
import { INSTRUCTIONS_CAP } from "./runner-protocol";
import { acpMcpServers, autopilotOn, installKiroSkills, KIRO_MEMORY_OFF, kiroQuery, kiroSteering, permissionAnswer, pinRegion, type EngineProcess, type KiroOptions, type Steering } from "./kiro-engine";
import { kiroMemoryRefusal } from "./kiro-tools";
import { McpMend, mendable, type McpMendAttempt } from "./mcp-mend";
import { findKiroSession, kiroSessionsDir, packKiroSession, unpackKiroSession } from "./kiro-store";
import { makeRules } from "./redaction";
import { STORED_LINE } from "./stored-line";

/**
 * A session on kiro-cli over ACP (AFK-6741), driven end to end against afk's
 * scripted ACP agent (`runner/scripted-acp.mts`), which stands in for
 * kiro-cli as the scripted CLI stands in for Claude Code: a real child
 * process, speaking KAS's shapes over stdio.
 */

// The checkout guard's product: one repo, whose checkout each test names (AFK-6743).
const shared = vi.hoisted(() => ({ checkout: "" }));
vi.mock("./store/bound/products", async (real) => ({
  ...(await real<typeof import("./store/bound/products")>()),
  getProduct: async () => ({ id: "p1", slug: "shop", repos: [{ name: "shop", localPath: shared.checkout }], archivedRepos: [] }),
}));

const AGENT = path.resolve(import.meta.dirname, "../../runner/kiro-scripted.mjs");
const AFK_TOOL = path.resolve(import.meta.dirname, "../../runner/afk-tool.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function place() {
  const root = mkdtempSync(path.join(tmpdir(), "kiro-engine-"));
  dirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  return { root, home, cwd };
}

/** The scripted agent, spawned where kiro-cli would be. */
const scripted = (extraEnv: Record<string, string> = {}) => (_command: string, args: string[], o: { cwd: string; env: Record<string, string> }) =>
  spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, ...args], { cwd: o.cwd, env: { ...o.env, ...extraEnv } as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;

/** A prompt queue the test feeds one message at a time. */
function prompts() {
  const items: unknown[] = [];
  const waiters: ((r: IteratorResult<unknown>) => void)[] = [];
  let done = false;
  return {
    push(turn: string | unknown[] | { text: string; uuid: string }) {
      // A turn the hub named by a uuid (AFK-10649) carries it as the SDK's message does.
      const m = typeof turn === "object" && !Array.isArray(turn)
        ? { type: "user", message: { role: "user", content: turn.text }, uuid: turn.uuid }
        : { type: "user", message: { role: "user", content: turn } };
      const w = waiters.shift();
      if (w) w({ value: m, done: false });
      else items.push(m);
    },
    end() {
      done = true;
      for (const w of waiters.splice(0)) w({ value: undefined, done: true });
    },
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      return {
        next: () =>
          items.length ? Promise.resolve({ value: items.shift(), done: false }) : done ? Promise.resolve({ value: undefined, done: true }) : new Promise((r) => waiters.push(r)),
      };
    },
  };
}

type Msg = Record<string, unknown>;

/** Run a session to the end of its prompts: every message, or the error it ended on. */
async function drive(opts: { options: KiroOptions; turns: (string | unknown[] | { text: string; uuid: string })[]; env?: Record<string, string>; watch?: Record<string, number>; spawn?: ReturnType<typeof scripted> }) {
  const queue = prompts();
  const q = kiroQuery({ prompt: queue, options: opts.options, engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: 0.04 }, spawn: opts.spawn ?? scripted(opts.env), watch: opts.watch });
  const messages: Msg[] = [];
  let error: string | null = null;
  let turn = 0;
  queue.push(opts.turns[turn++] ?? "go");
  try {
    for await (const m of q) {
      messages.push(m as Msg);
      if ((m as Msg).type === "result") {
        if (turn < opts.turns.length) queue.push(opts.turns[turn++]);
        else queue.end();
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return { messages, error };
}

const script = (turns: unknown[][]) => `Your briefing.\n\n\`\`\`afk-script\n${JSON.stringify({ turns })}\n\`\`\`\n`;
const of = (messages: Msg[], type: string, subtype?: string) => messages.filter((m) => m.type === type && (subtype === undefined || m.subtype === subtype));

describe("a Kiro session over ACP", () => {
  it("pins the region, opens a session with its steering, and turns a turn into SDK messages", async () => {
    const { home, cwd } = place();
    writeFileSync(path.join(cwd, "sum.js"), "for (let i = 1; i < xs.length; i++)\n");
    const { messages, error } = await drive({
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        model: "claude-opus-5.5",
        effort: "high",
        systemPrompt: { append: script([[{ think: "Look first." }, { say: "Reading " }, { say: "it." }, { read: "sum.js" }, { edit: { path: "sum.js", old: "i = 1", new: "i = 0" } }, { shell: "echo fixed" }, { context: 12.5 }, { credits: 2.5 }, { say: "Done." }]]) },
        canUseTool: async () => ({ behavior: "allow" }),
      },
      turns: ["Fix sum.js"],
    });
    expect(error).toBeNull();
    // The pin, from the account's region (AFK-6737), and no key.
    const settings = JSON.parse(readFileSync(path.join(home, ".kiro/settings/cli.json"), "utf8"));
    expect(settings["api.cps.service"]).toEqual({ endpoint: "https://management.eu-central-1.kiro.dev", region: "eu-central-1" });
    expect(settings["api.krs.service"]).toEqual({ endpoint: "https://runtime.eu-central-1.kiro.dev", region: "eu-central-1" });

    const [init] = of(messages, "system", "init");
    expect(init.session_id).toMatch(/^sess_[0-9a-f-]{36}$/);
    expect(init.afk_engine).toBe("kiro");
    expect(init.model).toBe("claude-opus-5.5");
    expect(String(init.messaging_socket_path)).toMatch(/^kiro:/);
    expect(init).not.toHaveProperty("permissionMode");
    // Chunks stream, and each run of one kind ends in one whole message.
    const deltas = of(messages, "stream_event").map((m) => (m.event as Msg).type);
    expect(deltas).toEqual(expect.arrayContaining(["content_block_start", "content_block_delta", "content_block_stop"]));
    const blocks = of(messages, "assistant").map((m) => ((m.message as Msg).content as Msg[])[0]);
    expect(blocks.map((b) => b.type === "tool_use" ? b.name : b.type)).toEqual(["thinking", "text", "Read", "Edit", "Bash", "text"]);
    expect(blocks[1].text).toBe("Reading it.");
    expect(blocks[3].input).toEqual({ file_path: path.join(cwd, "sum.js"), old_string: "i = 1", new_string: "i = 0" });
    expect(readFileSync(path.join(cwd, "sum.js"), "utf8")).toContain("i = 0");
    for (const m of of(messages, "assistant")) expect((m.message as Msg).usage).toBeUndefined();
    const results = of(messages, "user").map((m) => ((m.message as Msg).content as Msg[])[0]);
    expect(results.map((r) => r.is_error)).toEqual([false, false, false]);
    expect(((results[2].content as Msg[])[0] as Msg).text).toBe("fixed\n");
    // Context as afk's own message, never in usage.
    expect(of(messages, "system", "afk_context")[0]).toMatchObject({ percent: 12.5, context_window: 1_000_000 });
    // The cost: credits times the account's price, cumulative, with only Kiro's figures.
    const [result] = of(messages, "result");
    expect(result.total_cost_usd).toBeCloseTo(0.1);
    expect(result.modelUsage).toEqual({ "claude-opus-5.5": { costUSD: expect.closeTo(0.1, 6), provider: "kiro" } });
    expect(result.is_error).toBe(false);
    expect(result.result).toBe("Done.");
  });

  it("starts kiro-cli on the command line the deny list reads a pkill against (AFK-15351)", async () => {
    const { home, cwd } = place();
    const started: string[] = [];
    const real = scripted();
    await drive({
      options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "ok" }]]) },
      turns: ["go"],
      spawn: (command, args, o) => {
        started.push([command, ...args].join(" "));
        return real(command, args, o);
      },
    });
    expect(started.map((line) => `/opt/afk/bin/${line}`)).toEqual([KIRO_LINE]);
  });

  it("begins each prompt's request with Claude Code's `requesting` status, between its init and its result (AFK-9960)", async () => {
    const { home, cwd } = place();
    const { messages, error } = await drive({
      options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, model: "claude-opus-5.5", systemPrompt: { append: script([[{ say: "One." }], [{ say: "Two." }]]) }, canUseTool: async () => ({ behavior: "allow" }) },
      turns: ["First", "Second"],
    });
    expect(error).toBeNull();
    const marks = messages
      .filter((m) => (m.type === "system" && (m.subtype === "init" || (m.subtype === "status" && m.status === "requesting"))) || m.type === "result")
      .map((m) => (m.type === "result" ? "result" : m.subtype === "init" ? "init" : "requesting"));
    expect(marks).toEqual(["init", "requesting", "result", "init", "requesting", "result"]);
  });

  it("frames each message the hub named as its turn's prompt is written, after the turn's request, and none for one it named not (AFK-10649)", async () => {
    const { home, cwd } = place();
    const named = "6f1d2c1e-8f0a-4d7e-9b51-0c2f6a8e1d37";
    const { messages, error } = await drive({
      options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, model: "claude-opus-5.5", systemPrompt: { append: script([[{ say: "One." }], [{ say: "Two." }]]) }, canUseTool: async () => ({ behavior: "allow" }) },
      turns: [{ text: "First", uuid: named }, "Second"],
    });
    expect(error).toBeNull();
    const marks = messages
      .filter((m) => (m.type === "system" && ((m.subtype === "status" && m.status === "requesting") || m.subtype === "afk_taken")) || m.type === "result")
      .map((m) => (m.type === "result" ? "result" : m.subtype === "afk_taken" ? `taken ${String(m.uuid)}` : "requesting"));
    expect(marks).toEqual(["requesting", `taken ${named}`, "result", "requesting", "result"]);
  });

  it("opens on a Kiro model that isn't Claude's, as a pinned todo names it, and charges its credits to it (AFK-8575)", async () => {
    const { home, cwd } = place();
    const { messages, error } = await drive({
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        model: "auto",
        systemPrompt: { append: script([[{ credits: 1 }, { say: "Done." }]]) },
        canUseTool: async () => ({ behavior: "allow" }),
      },
      turns: ["Go"],
    });
    expect(error).toBeNull();
    expect(of(messages, "system", "init")[0].model).toBe("auto");
    expect(of(messages, "result")[0].modelUsage).toEqual({ auto: { costUSD: expect.closeTo(0.04, 6), provider: "kiro" } });
  });

  it("keeps an MCP call's arguments, as Kiro reports them bare, in its tool_use and in what canUseTool is asked (AFK-12861)", async () => {
    const { home, cwd } = place();
    const harness = http.createServer((req, res) => {
      let text = "";
      req.on("data", (c: Buffer) => (text += c.toString("utf8")));
      req.on("end", () => {
        const body = JSON.parse(text) as { id?: number; method: string; params: { protocolVersion?: string } };
        if (body.id === undefined) return void res.writeHead(202).end();
        const result =
          body.method === "initialize"
            ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "harness", version: "1" } }
            : { content: [{ type: "text", text: "Find the receipt" }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      });
    });
    await new Promise<void>((r) => harness.listen(0, "127.0.0.1", r));
    try {
      const input = { todo_id: "FIX-16", criteria: [{ n: 1, proof: "a test" }] };
      const asked: { name: string; input: Record<string, unknown> }[] = [];
      const { messages, error } = await drive({
        options: {
          cwd,
          env: { HOME: home, PATH: process.env.PATH ?? "" },
          mcpServers: { harness: { type: "http", url: `http://127.0.0.1:${(harness.address() as AddressInfo).port}/mcp/harness` } },
          systemPrompt: script([[{ tool: "read_todo", server: "harness", input }, { say: "done" }]]),
          canUseTool: async (name, toolInput) => {
            asked.push({ name, input: toolInput });
            return { behavior: "allow" };
          },
        },
        turns: ["go"],
      });
      expect(error).toBeNull();
      const blocks = of(messages, "assistant").flatMap((m) => ((m.message as Msg).content as Msg[]).filter((b) => b.type === "tool_use"));
      expect(blocks).toEqual([expect.objectContaining({ name: "mcp__harness__read_todo", input })]);
      expect(asked).toEqual([{ name: "mcp__harness__read_todo", input }]);
    } finally {
      harness.close();
    }
  });

  it("runs a harness step through afk-tool as a run_command call where it is handed no harness server (AFK-7502)", async () => {
    const { home, cwd, root } = place();
    // The runner's loopback, as afk-tool reaches it: a tools/call answered as an event stream.
    const heard: { path: string; body: { method: string; params: unknown } }[] = [];
    const loopback = http.createServer((req, res) => {
      let text = "";
      req.on("data", (c: Buffer) => (text += c.toString("utf8")));
      req.on("end", () => {
        const body = JSON.parse(text);
        heard.push({ path: req.url ?? "", body });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: '{"ref":"FIX-16","title":"Find the receipt"}' }] } })}\n\n`);
      });
    });
    await new Promise<void>((r) => loopback.listen(0, "127.0.0.1", r));
    try {
      const bin = path.join(root, "bin");
      mkdirSync(bin);
      writeFileSync(path.join(bin, "afk-tool"), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${AFK_TOOL}" "$@"\n`, { mode: 0o755 });
      const file = path.join(root, "runner.afk-tool.json");
      writeFileSync(file, JSON.stringify({ url: `http://127.0.0.1:${(loopback.address() as AddressInfo).port}`, token: "t" }), { mode: 0o600 });
      const { messages, error } = await drive({
        options: {
          cwd,
          env: { HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}`, AFK_TOOL_CONFIG: file },
          systemPrompt: script([[{ tool: "read_todo", input: { todo_id: "FIX-16" } }]]),
          canUseTool: async () => ({ behavior: "allow" }),
        },
        turns: ["go"],
      });
      expect(error).toBeNull();
      const blocks = of(messages, "assistant").map((m) => ((m.message as Msg).content as Msg[])[0]);
      // Mapped as the harness call it stands for (AFK-7503).
      expect(blocks).toEqual([expect.objectContaining({ type: "tool_use", name: "mcp__harness__read_todo", input: { todo_id: "FIX-16" }, via: "afk-tool" })]);
      const [result] = of(messages, "user").map((m) => ((m.message as Msg).content as Msg[])[0]);
      expect(result.is_error).toBe(false);
      expect(JSON.stringify(result.content)).toContain("Find the receipt");
      expect(heard).toEqual([{ path: "/mcp/harness", body: expect.objectContaining({ method: "tools/call", params: { name: "read_todo", arguments: { todo_id: "FIX-16" } } }) }]);
    } finally {
      loopback.close();
    }
  });

  it("hears a question asked through afk-tool come back stored at once, and takes its answer as the next turn's message (AFK-7504)", async () => {
    const { home, cwd, root } = place();
    // The runner's loopback, answering as the hub answers a call through afk-tool: stored.
    const loopback = http.createServer((req, res) => {
      let text = "";
      req.on("data", (c: Buffer) => (text += c.toString("utf8")));
      req.on("end", () => {
        const body = JSON.parse(text);
        const result = { content: [{ type: "text", text: STORED_LINE }, { type: "text", text: JSON.stringify({ answers: [], deferred: ["Keep the old export?"] }) }] };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`);
      });
    });
    await new Promise<void>((r) => loopback.listen(0, "127.0.0.1", r));
    try {
      const bin = path.join(root, "bin");
      mkdirSync(bin);
      writeFileSync(path.join(bin, "afk-tool"), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${AFK_TOOL}" "$@"\n`, { mode: 0o755 });
      const file = path.join(root, "runner.afk-tool.json");
      writeFileSync(file, JSON.stringify({ url: `http://127.0.0.1:${(loopback.address() as AddressInfo).port}`, token: "t" }), { mode: 0o600 });
      const ask = { questions: [{ question: "Keep the old export?", header: "Old export", options: [{ label: "Keep it", recommended: true }, { label: "Drop it" }] }], remaining_estimate: 0 };
      const { messages, error } = await drive({
        options: {
          cwd,
          env: { HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}`, AFK_TOOL_CONFIG: file },
          systemPrompt: script([[{ tool: "ask_questions", input: ask }], [{ say: "Carrying on: keeping it." }]]),
          canUseTool: async () => ({ behavior: "allow" }),
        },
        turns: ["go", 'The user answered on its card what you put to them: user picked "Keep it".'],
      });
      expect(error).toBeNull();
      const [result] = of(messages, "user").map((m) => ((m.message as Msg).content as Msg[])[0]);
      expect(result.is_error).toBe(false);
      expect(JSON.stringify(result.content)).toContain(STORED_LINE);
      // The first turn ends there; the answer, told as a message, starts the next.
      expect(of(messages, "result")).toHaveLength(2);
      expect(JSON.stringify(of(messages, "assistant").at(-1))).toContain("Carrying on: keeping it.");
    } finally {
      loopback.close();
    }
  });

  it("asks the server about every call, answering only allow-once or reject-once", async () => {
    const { home, cwd } = place();
    const asked: [string, unknown][] = [];
    const { messages } = await drive({
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        systemPrompt: script([[{ shell: "touch DENIED_MARKER" }, { shell: "touch ALLOWED_MARKER" }, { write: { path: "note.txt", text: "x" } }]]),
        canUseTool: async (name, input) => {
          asked.push([name, input]);
          return String((input as { command?: string }).command).includes("DENIED") ? { behavior: "deny", message: "the deny list refuses it" } : { behavior: "allow" };
        },
      },
      turns: ["go"],
    });
    expect(asked).toEqual([
      ["Bash", { command: "touch DENIED_MARKER" }],
      ["Bash", { command: "touch ALLOWED_MARKER" }],
      ["Write", { file_path: path.join(cwd, "note.txt"), content: "x" }],
    ]);
    const session = String(of(messages, "system", "init")[0].session_id);
    const store = path.join(kiroSessionsDir(home), findKiroSession(kiroSessionsDir(home), session)!);
    const answers = readFileSync(path.join(store, "answers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).picked);
    expect(answers).toEqual(["reject", "accept", "accept"]);
    const results = of(messages, "user").map((m) => ((m.message as Msg).content as Msg[])[0].is_error);
    expect(results).toEqual([true, false, false]);
  });

  it("fails at start where autopilot reads on, in its config or its governance", async () => {
    const run = async (env: Record<string, string>) => {
      const { home, cwd } = place();
      return await drive({ options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "ran" }]]) }, turns: ["go"], env });
    };
    // Autopilot on at start is turned off, and the session runs.
    expect((await run({ AFK_SCRIPTED_ACP_AUTOPILOT: "on" })).error).toBeNull();
    // Kiro's model list, pushed as the session opens, still reads its default until afk's off is answered.
    const pushed = await run({ AFK_SCRIPTED_ACP_AUTOPILOT: "pushed" });
    expect(pushed.error).toBeNull();
    expect(of(pushed.messages, "assistant")).not.toEqual([]);
    // One that won't go off fails the session before its first turn, saying why.
    const locked = await run({ AFK_SCRIPTED_ACP_AUTOPILOT: "locked" });
    expect(locked.error).toMatch(/^Kiro's autopilot is on for this session \(its config option autopilot reads on\), so afk stopped it/);
    expect(of(locked.messages, "system", "init")).toEqual([]);
    const governed = await run({ AFK_SCRIPTED_ACP_GOVERNANCE: "autopilot" });
    expect(governed.error).toMatch(/\(governance\/state has autopilot on\)/);
    expect(of(governed.messages, "assistant")).toEqual([]);
  });

  it("fails a session whose autopilot comes on mid-turn", async () => {
    const { home, cwd } = place();
    const { messages, error } = await drive({ options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ autopilot: "on" }, { hang: true }]]) }, turns: ["go"] });
    expect(error).toMatch(/autopilot is on .*its config option autopilot reads on/);
    expect(of(messages, "result")[0]).toMatchObject({ is_error: true });
  });

  it("revives with its store, loads the same steering, and charges no history twice", async () => {
    const { home, cwd, root } = place();
    const options: KiroOptions = { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "one" }, { credits: 2 }], [{ say: "two" }, { credits: 1 }]]) };
    const first = await drive({ options, turns: ["first"] });
    const session = String(of(first.messages, "system", "init")[0].session_id);
    // The store goes to the hub and comes back on another disk.
    const kept = packKiroSession(kiroSessionsDir(home), session, makeRules([]));
    expect(kept).not.toBeNull();
    const other = path.join(root, "other-home");
    mkdirSync(other);
    expect(unpackKiroSession(kiroSessionsDir(other), session, kept!)).toBeGreaterThan(0);
    const second = await drive({ options: { ...options, env: { HOME: other, PATH: process.env.PATH ?? "" }, resume: session }, turns: ["second"] });
    expect(second.error).toBeNull();
    // Nothing replayed reaches afk: only the new turn's messages, its text the script's second turn.
    expect(of(second.messages, "assistant").map((m) => ((m.message as Msg).content as Msg[])[0].text)).toEqual(["two"]);
    const inits = [of(first.messages, "system", "init")[0], of(second.messages, "system", "init")[0]];
    expect(inits[1].session_id).toBe(session);
    expect(inits[1].messaging_socket_path).not.toBe(inits[0].messaging_socket_path);
    // A new process starts at zero: its result is its own turn's dollars alone.
    expect(of(first.messages, "result")[0].total_cost_usd).toBeCloseTo(0.08);
    expect(of(second.messages, "result")[0].total_cost_usd).toBeCloseTo(0.04);
  });

  it("cancels a turn gone quiet, and ends it with no answer as an error", async () => {
    const { home, cwd } = place();
    const quiet = await drive({ options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "hm" }, { hang: true }]]) }, turns: ["go"], watch: { silentMs: 300, cancelMs: 5_000, tickMs: 50 } });
    expect(quiet.error).toBeNull();
    expect(of(quiet.messages, "result")[0]).toMatchObject({ is_error: true, stop_reason: "cancelled" });

    const stuck = await drive({ options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ hang: "stuck" }]]) }, turns: ["go"], watch: { silentMs: 300, cancelMs: 300, tickMs: 50 } });
    expect(of(stuck.messages, "result")[0]).toMatchObject({ is_error: true, result: expect.stringMatching(/didn't end the turn within/) });
    expect(stuck.error).toMatch(/didn't end the turn within/);
  });

  it("hears a write that meets kiro-cli's stdin closed after a cancel, and ends with no unhandled error (AFK-7855)", async () => {
    const { home, cwd } = place();
    // kiro-cli's stdin as it is once the process has gone and before its exit is heard: every write after the cancel fails with EPIPE.
    const failed: { heard: boolean }[] = [];
    const closing = (command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
      const child = scripted()(command, args, o);
      const real = child.stdin;
      let cancelled = false;
      const stdin = new Writable({
        write(chunk: Buffer, _encoding, done) {
          if (cancelled) {
            failed.push({ heard: stdin.listenerCount("error") > 0 });
            if (stdin.listenerCount("error") > 0) return done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
            return done();
          }
          if (chunk.toString().includes('"session/cancel"')) cancelled = true;
          real.write(chunk, done);
        },
        final(done) {
          real.end();
          done();
        },
      });
      return Object.assign(child, { stdin });
    };
    const { messages, error } = await drive({ options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "hm" }, { hang: true }]]) }, turns: ["go"], watch: { silentMs: 300, cancelMs: 5_000, tickMs: 50 }, spawn: closing });
    expect(error).toBeNull();
    expect(of(messages, "result")[0]).toMatchObject({ is_error: true, stop_reason: "cancelled" });
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.every((f) => f.heard)).toBe(true);
  });

  it("says a summary that never finishes is a failed compaction, and cancels its turn", async () => {
    const { home, cwd } = place();
    const { messages } = await drive({ options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ compact: "hang" }]]) }, turns: ["go"], watch: { compactMs: 300, silentMs: 60_000, tickMs: 50 } });
    const statuses = of(messages, "system", "status").filter((m) => m.status !== "requesting");
    expect(statuses[0]).toMatchObject({ status: "compacting" });
    expect(statuses[1]).toMatchObject({ status: null, compact_result: "failed", compact_error: expect.stringMatching(/didn't finish/) });
    expect(of(messages, "result")[0]).toMatchObject({ is_error: true, stop_reason: "cancelled" });
  });
});

describe("a /compact on a Kiro session (AFK-10254)", () => {
  const opts = (cwd: string, home: string) => ({ cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "done" }]]) });

  it("goes as Kiro's _kiro/session/compact, never as a prompt, and ends in the boundary and a turn of its own", async () => {
    const { home, cwd } = place();
    const { messages, error } = await drive({ options: opts(cwd, home), turns: ["go", "/compact You are about to rest. Keep who said each message."] });
    expect(error).toBeNull();
    const results = of(messages, "result");
    expect(results).toHaveLength(2);
    expect(results[1]).toMatchObject({ is_error: false, num_turns: 0 });
    const statuses = of(messages, "system", "status").filter((m) => m.status !== "requesting");
    expect(statuses.map((m) => [m.status, m.compact_result])).toEqual([["compacting", undefined], [null, "success"]]);
    expect(of(messages, "system", "compact_boundary")).toHaveLength(1);
    expect(of(messages, "system", "afk_context").at(-1)).toMatchObject({ percent: 2 });
    // Kiro never saw the command as a prompt.
    const [store] = readdirSync(kiroSessionsDir(home), { recursive: true, withFileTypes: true }).filter((d) => d.name === "prompts.jsonl");
    const said = readFileSync(path.join(store.parentPath, store.name), "utf8");
    expect(said).not.toMatch(/compact/);
  });

  it("says a compaction Kiro answers without a summary as a failed one", async () => {
    const { home, cwd } = place();
    const nothing = await drive({ options: opts(cwd, home), turns: ["/compact"] });
    expect(of(nothing.messages, "system", "status").filter((m) => m.status !== "requesting").at(-1)).toMatchObject({ status: null, compact_result: "failed" });
    expect(of(nothing.messages, "system", "compact_boundary")).toHaveLength(0);

    const refused = await drive({ options: opts(cwd, home), turns: ["go", "/compact"], env: { AFK_SCRIPTED_ACP_COMPACT: "fail" } });
    expect(of(refused.messages, "system", "status").filter((m) => m.status !== "requesting").at(-1)).toMatchObject({ status: null, compact_result: "failed", compact_error: expect.stringMatching(/didn't summarise/) });
    expect(of(refused.messages, "result")).toHaveLength(2);

    // A summary Kiro says it lost is said as failed once, in Kiro's words.
    const lost = await drive({ options: opts(cwd, home), turns: ["go", "/compact"], env: { AFK_SCRIPTED_ACP_COMPACT: "lost" } });
    expect(of(lost.messages, "system", "status").filter((m) => m.compact_result === "failed")).toEqual([expect.objectContaining({ compact_error: "The summary was lost" })]);
  });

  it("takes kiro-cli down where its compaction doesn't answer within the compact watchdog", async () => {
    const { home, cwd } = place();
    const { messages, error } = await drive({ options: opts(cwd, home), turns: ["go", "/compact"], env: { AFK_SCRIPTED_ACP_COMPACT: "hang" }, watch: { compactMs: 300, tickMs: 50 } });
    expect(of(messages, "system", "status").filter((m) => m.compact_result === "failed")).toEqual([expect.objectContaining({ compact_error: expect.stringMatching(/didn't finish/) })]);
    expect(of(messages, "result")).toHaveLength(2);
    expect(error).toMatch(/didn't finish/);
  });
});

describe("what a session is opened with", () => {
  it("sends the briefing and the tool note always, and no skill as steering", () => {
    const steering = kiroSteering({ systemPrompt: { append: "The briefing." }, skills: ["afk:do-todo"], plugins: [{ type: "local", path: "/p" }] });
    expect(steering.map((s) => [s.name, s.inclusion])).toEqual([
      ["afk-briefing", "always"],
      ["afk-tool-names", "always"],
    ]);
    expect(steering[0].content).toBe("The briefing.");
    expect(steering[1].content).toMatch(/Bash is execute_bash/);
    expect(steering[1].content).toMatch(/afk:<name> is Kiro's skill <name>: load it with disclose_context/);
  });

  it("tells the session that afk counts a background job as running, and says when it exits (AFK-10255)", () => {
    const [, names] = kiroSteering({ systemPrompt: { append: "The briefing." } });
    expect(names.content).toMatch(/run_in_background for a long one, such as a server: afk counts it as running, and tells you when it exits\)/);
  });

  it("sends each repo's own instructions after afk's, always, saying whose they are and where a cut one goes on (AFK-9118)", () => {
    const steering = kiroSteering({ systemPrompt: { append: "The briefing." } }, [
      { repo: "api", file: "AGENTS.md", commit: "0123456789abcdef0123456789abcdef01234567", content: "Run the API's checks before you land.\n", cut: false },
      { repo: "web", file: "CLAUDE.md", commit: "fedcba9876543210fedcba9876543210fedcba98", content: "x".repeat(INSTRUCTIONS_CAP), cut: true },
    ]);
    expect(steering.map((s) => [s.name, s.inclusion])).toEqual([
      ["afk-briefing", "always"],
      ["afk-tool-names", "always"],
      ["repo-api", "always"],
      ["repo-web", "always"],
    ]);
    expect(steering[2].content).toBe(
      "The repo api gives these instructions to agents working in it, in the AGENTS.md at its root, as the repo's main has it at 0123456789ab. They hold wherever you work in a clone of api.\n\nRun the API's checks before you land.\n",
    );
    expect(steering[3].content).toContain(`\n\n${"x".repeat(INSTRUCTIONS_CAP)}\n\n[afk cut this at 50000 characters. Read the rest from CLAUDE.md at the root of your clone of web.]\n`);
    // One of afk's own calls has its rubric alone.
    expect(kiroSteering({ systemPrompt: "Rubric.", oneTurn: { agent: "afk-no-tools", steering: "afk-one-turn-x" } }, [{ repo: "api", file: "AGENTS.md", commit: "0".repeat(40), content: "x", cut: false }]).map((s) => s.name)).toEqual(["afk-one-turn-x"]);
  });

  it("writes each allowed skill, with what sits beside it, as a Kiro skill under the home, and nothing else", () => {
    const { root, home } = place();
    const plugin = path.join(root, "plugin");
    for (const name of ["do-todo", "design", "verify"]) {
      mkdirSync(path.join(plugin, "skills", name), { recursive: true });
      writeFileSync(path.join(plugin, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\nBody.\n`);
    }
    writeFileSync(path.join(plugin, "skills", "design", "REVIEW.md"), "Beside it.");
    // Left by an earlier session, or put there by hand: gone once the session starts.
    mkdirSync(path.join(home, ".kiro", "skills", "stale"), { recursive: true });
    writeFileSync(path.join(home, ".kiro", "skills", "stale", "SKILL.md"), "Stale.");
    const written = installKiroSkills(home, { skills: ["afk:do-todo", "afk:design", "afk:missing", "../verify"], plugins: [{ type: "local", path: plugin }] });
    expect(written).toEqual(["do-todo", "design"]);
    const skills = path.join(home, ".kiro", "skills");
    expect(readdirSync(skills).sort()).toEqual(["design", "do-todo"]);
    expect(readFileSync(path.join(skills, "do-todo", "SKILL.md"), "utf8")).toMatch(/^---\nname: do-todo\ndescription: The do-todo skill\./);
    expect(readFileSync(path.join(skills, "design", "REVIEW.md"), "utf8")).toBe("Beside it.");
    // No plugin, or no skills: an empty catalogue.
    expect(installKiroSkills(home, { skills: ["afk:do-todo"] })).toEqual([]);
    expect(readdirSync(skills)).toEqual([]);
  });

  it("has the job's skills on disk before kiro-cli opens the session, at new and at load", async () => {
    const { root, home, cwd } = place();
    const plugin = path.join(root, "plugin");
    for (const name of ["do-todo", "design"]) {
      mkdirSync(path.join(plugin, "skills", name), { recursive: true });
      writeFileSync(path.join(plugin, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n`);
    }
    // What kiro-cli would find under the home as it starts, read at its spawn.
    const seen: string[][] = [];
    const watched = (command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
      const dir = path.join(o.env.HOME, ".kiro", "skills");
      seen.push(existsSync(dir) ? readdirSync(dir).sort() : []);
      const child = scripted()(command, args, o);
      const write = child.stdin.write.bind(child.stdin) as (line: string) => boolean;
      (child.stdin as { write: (line: string) => boolean }).write = (line: string) => {
        const frame = JSON.parse(line) as Msg;
        if (frame.method === "session/new" || frame.method === "session/load") opened.push(frame.params as Msg);
        return write(line);
      };
      return child;
    };
    const opened: Msg[] = [];
    const run = async (options: KiroOptions) => {
      const queue = prompts();
      const q = kiroQuery({ prompt: queue, options, engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: 0.04 }, spawn: watched });
      queue.push("go");
      const messages: Msg[] = [];
      for await (const m of q) {
        messages.push(m as Msg);
        if ((m as Msg).type === "result") queue.end();
      }
      return messages;
    };
    const options: KiroOptions = { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, skills: ["afk:do-todo"], plugins: [{ type: "local", path: plugin }], systemPrompt: script([[{ say: "one" }], [{ say: "two" }]]) };
    const first = await run(options);
    const session = String(of(first, "system", "init")[0].session_id);
    // A revive on another disk, its store put back, and a job that now allows design too.
    const other = path.join(root, "other-home");
    mkdirSync(other);
    unpackKiroSession(kiroSessionsDir(other), session, packKiroSession(kiroSessionsDir(home), session, makeRules([]))!);
    await run({ ...options, env: { HOME: other, PATH: process.env.PATH ?? "" }, skills: ["afk:do-todo", "afk:design"], resume: session });
    expect(seen).toEqual([["do-todo"], ["design", "do-todo"]]);
    // kiro-cli 3.x reads workspace skills at <root>/.kiro/skills for each root in
    // [cwd, ...additionalDirectories], no deeper: with the workspace the only
    // root, a repo cloned under it adds no skill of its own.
    expect(opened.map((p) => [p.cwd, "additionalDirectories" in p])).toEqual([
      [cwd, false],
      [cwd, false],
    ]);
    expect(opened.map((p) => ((p._meta as { kiro: { steering: Steering[] } }).kiro.steering).map((s) => s.name))).toEqual([
      ["afk-briefing", "afk-tool-names"],
      ["afk-briefing", "afk-tool-names"],
    ]);
  });

  it("names every MCP server the runner serves under the same name", () => {
    expect(
      acpMcpServers({
        harness: { type: "http", url: "http://127.0.0.1:1/mcp/harness", headers: { authorization: "Bearer t" } },
        playwright: { type: "stdio", command: "/opt/afk/bin/playwright-mcp", args: ["--headless"], env: { A: "1" } },
      }),
    ).toEqual([
      { type: "http", name: "harness", url: "http://127.0.0.1:1/mcp/harness", headers: [{ name: "authorization", value: "Bearer t" }] },
      { name: "playwright", command: "/opt/afk/bin/playwright-mcp", args: ["--headless"], env: [{ name: "A", value: "1" }] },
    ]);
  });

  it("keeps the settings file's other keys when it pins the region, and refuses a region that isn't one", () => {
    const { home } = place();
    mkdirSync(path.join(home, ".kiro/settings"), { recursive: true });
    writeFileSync(path.join(home, ".kiro/settings/cli.json"), JSON.stringify({ "chat.theme": "dark" }));
    pinRegion(home, "us-west-2");
    expect(JSON.parse(readFileSync(path.join(home, ".kiro/settings/cli.json"), "utf8"))).toMatchObject({ "chat.theme": "dark", "api.krs.service": { region: "us-west-2" } });
    expect(() => pinRegion(home, "evil.example.com/x")).toThrow(/not a Kiro region/);
  });

  it("answers a permission request with allow-once or reject-once, never an always option", () => {
    const options = [
      { optionId: "accept", kind: "allow_once" },
      { optionId: "always-accept", kind: "allow_always" },
      { optionId: "reject", kind: "reject_once" },
      { optionId: "always-reject", kind: "reject_always" },
    ];
    expect(permissionAnswer(options, true)).toEqual({ outcome: { outcome: "selected", optionId: "accept" } });
    expect(permissionAnswer(options, false, "no")).toEqual({ outcome: { outcome: "selected", optionId: "reject" }, _meta: { kiro: { rejectionReason: "no" } } });
    expect(permissionAnswer([options[1], options[3]], true)).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("reads autopilot on from a config option or a governance feature", () => {
    expect(autopilotOn([{ id: "autopilot", currentValue: "off" }], { mcpEnabled: true })).toBeNull();
    expect(autopilotOn([{ id: "autopilot", currentValue: "on" }])).toMatch(/autopilot reads on/);
    expect(autopilotOn([], { autopilot: true })).toMatch(/governance/);
  });
});

describe("a Kiro session's store on the hub", () => {
  it("packs only that session, redacted, and puts back only paths under it", () => {
    const { home, root } = place();
    const dir = kiroSessionsDir(home);
    mkdirSync(path.join(dir, "abc", "sess_1"), { recursive: true });
    mkdirSync(path.join(dir, "abc", "sess_2"), { recursive: true });
    writeFileSync(path.join(dir, "abc", "sess_1", "messages.jsonl"), '{"text":"token s3cr3t-value"}\n');
    writeFileSync(path.join(dir, "abc", "sess_2", "messages.jsonl"), "other\n");
    const packed = packKiroSession(dir, "sess_1", makeRules([["s3cr3t-value", "a test secret"]]))!;
    expect(packed).not.toContain("s3cr3t-value");
    expect(packed).not.toContain("other");
    const hostile = `${packed}${JSON.stringify({ kiro_file: "abc/sess_1/../../x", text: "no" })}\n${JSON.stringify({ kiro_file: "abc/sess_2/m", text: "no" })}\n`;
    const back = kiroSessionsDir(path.join(root, "h2"));
    expect(unpackKiroSession(back, "sess_1", hostile)).toBe(1);
    expect(readFileSync(path.join(back, "abc", "sess_1", "messages.jsonl"), "utf8")).toMatch(/redacted/);
    expect(packKiroSession(dir, "sess_none", makeRules([]))).toBeNull();
  });
});

/** What each prompt said to the scripted agent, as its store keeps it. */
function promptsHeard(home: string, messages: Msg[]): string[] {
  const session = String(of(messages, "system", "init")[0].session_id);
  const store = path.join(kiroSessionsDir(home), findKiroSession(kiroSessionsDir(home), session)!);
  return readFileSync(path.join(store, "prompts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).text as string);
}

describe("files a person attaches to a message on a Kiro session (AFK-10000)", () => {
  const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const NOTES = "line one of the notes\nzażółć — the whole text\n";
  const DECK = "## Slide 1\n\nQuarterly review";
  const attached = [
    attachmentBlock({ name: "quote.pdf", mediaType: "application/pdf", data: PDF.toString("base64") }),
    attachmentBlock({ name: "notes.txt", mediaType: "text/plain", data: Buffer.from(NOTES).toString("base64") }),
    attachmentBlock({ name: "shot.png", mediaType: "image/png", data: PNG.toString("base64") }),
    // A Word, Excel or PowerPoint file goes as the text read at send (AFK-14763).
    attachmentBlock({ name: "deck.pptx", mediaType: "", data: "UEsD", text: DECK }),
  ];

  it("passes a PDF as a resource blob, a text file and an Office file's text as a resource with its text, and an image as an image block", async () => {
    const { home, cwd } = place();
    const { messages, error } = await drive({
      options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "read them" }]]) },
      turns: [[...attached, { type: "text", text: "What do these say?" }]],
    });
    expect(error).toBeNull();
    const session = String(of(messages, "system", "init")[0].session_id);
    const store = path.join(kiroSessionsDir(home), findKiroSession(kiroSessionsDir(home), session)!);
    const [heard] = readFileSync(path.join(store, "prompts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(heard.text).toBe("What do these say?");
    expect(heard.files).toEqual([
      { kind: "document", name: "quote.pdf", mimeType: "application/pdf", bytes: PDF.length },
      { kind: "text", name: "notes.txt", mimeType: "text/plain", text: NOTES },
      { kind: "image", mimeType: "image/png", bytes: PNG.length },
      { kind: "text", name: "deck.pptx", mimeType: "text/plain", text: DECK },
    ]);
    // The stand-in names what kiro-cli received, as a person reads it in the session's next turn.
    const said = of(messages, "assistant").flatMap((m) => ((m.message as Msg).content as Msg[]).map((b) => String(b.text ?? ""))).join("");
    expect(said).toContain(`quote.pdf (application/pdf, ${PDF.length} bytes), notes.txt (text/plain, ${NOTES.length} characters), an image (image/png, ${PNG.length} bytes), deck.pptx (text/plain, ${DECK.length} characters)`);
  });

  it("names a file it can't pass to Kiro in a line, never dropping it in silence", async () => {
    const { home, cwd } = place();
    const { messages, error } = await drive({
      options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "ok" }]]) },
      turns: [[
        { type: "document", source: { type: "url", url: "https://example.test/spec.docx" }, title: "spec.docx" },
        { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
        { type: "text", text: "go" },
      ]],
    });
    expect(error).toBeNull();
    expect(promptsHeard(home, messages)[0]).toBe([
      "[afk: spec.docx (document) was attached, but afk could not pass it to Kiro, so it is left out of this message]",
      "[afk: an attached file (image) was attached, but afk could not pass it to Kiro, so it is left out of this message]",
      "go",
    ].join("\n"));
  });
});

describe("a scheduled pass's subagents on a Kiro session (AFK-10256)", () => {
  const run = async (firstPrompt: string) => {
    const { home, cwd } = place();
    const { messages, error } = await drive({
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        systemPrompt: script([[{ agent: "helper" }], [{ say: "ok" }]]),
        canUseTool: acpCanUseToolFor(scheduledPassGuarded({}, firstPrompt)) as unknown as KiroOptions["canUseTool"],
      },
      turns: [firstPrompt, "next"],
    });
    expect(error).toBeNull();
    const session = String(of(messages, "system", "init")[0].session_id);
    const store = path.join(kiroSessionsDir(home), findKiroSession(kiroSessionsDir(home), session)!);
    const answers = readFileSync(path.join(store, "answers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).picked);
    return { answers, heard: promptsHeard(home, messages), messages };
  };

  it("refuses a pass's invoke_sub_agent and says why at its next turn, and lets an exploration's run", async () => {
    const pass = await run(SCHEDULED_PASS_TASK.architecture);
    expect(pass.answers).toEqual(["reject"]);
    expect(of(pass.messages, "system", "permission_denied").map((d) => String(d.decision_reason))).toEqual([expect.stringContaining("Subagents aren't served on a scheduled pass")]);
    expect(pass.heard[1]).toContain("afk refused your Agent call");
    expect(pass.heard[1]).toContain("Subagents aren't served on a scheduled pass");

    const exploration = await run("Explore what the local sample leaves off.");
    expect(exploration.answers).toEqual(["accept"]);
    expect(exploration.heard[1]).toBe("next");
  });
});

/** A hook answer that refuses, as afk's PreToolUse hooks do. */
const deny = (reason: string) => ({ continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
const context = (hookEventName: string, additionalContext: string) => ({ continue: true, hookSpecificOutput: { hookEventName, additionalContext } });

describe("afk's hooks on a Kiro session (AFK-6743)", () => {
  it("refuses an edit inside a shared checkout and a shell command on the deny list in the permission answer, through refusalHooks", async () => {
    const { root, home, cwd } = place();
    shared.checkout = path.join(root, "shared");
    mkdirSync(shared.checkout);
    const allowed: string[] = [];
    const { messages, error } = await drive({
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        systemPrompt: script([[{ write: { path: path.join(shared.checkout, "x.ts"), text: "x" } }, { shell: "rm -rf .." }, { write: { path: "mine.ts", text: "y" } }], [{ say: "ok" }]]),
        hooks: { PreToolUse: refusalHooks({ productId: async () => "p1" }, true) as unknown as AcpHookTable["PreToolUse"] },
        canUseTool: async (name) => {
          allowed.push(name);
          return { behavior: "allow" };
        },
      },
      turns: ["go", "next"],
    });
    expect(error).toBeNull();
    // Neither refused call ran, nor reached the server's canUseTool.
    expect(existsSync(path.join(shared.checkout, "x.ts"))).toBe(false);
    expect(existsSync(cwd)).toBe(true);
    expect(allowed).toEqual(["Write"]);
    expect(readFileSync(path.join(cwd, "mine.ts"), "utf8")).toBe("y");
    // Each refusal's row says afk's reason, as a Claude Code denial's does.
    const denied = of(messages, "system", "permission_denied");
    expect(denied.map((d) => d.decision_reason_type)).toEqual(["hook", "hook"]);
    expect(String(denied[0].decision_reason)).toContain("the checkout every session on this product shares");
    expect(String(denied[1].decision_reason)).toContain("afk's deny list refused this");
    const results = of(messages, "user").map((m) => ((m.message as Msg).content as Msg[])[0]);
    expect(results.map((r) => r.is_error)).toEqual([true, true, false]);
    expect(JSON.stringify(results[1].content)).toContain("afk's deny list refused this");
    // And the reasons reach the model at the start of its next turn, once.
    const heard = promptsHeard(home, messages);
    expect(heard[0]).toBe("go");
    expect(heard[1]).toMatch(/^afk's notes from your last turn/);
    expect(heard[1]).toContain("afk refused your Write call");
    expect(heard[1]).toContain("afk refused your Bash call");
    expect(heard[1]).toContain("afk's deny list refused this");
    expect(heard[1].endsWith("next")).toBe(true);
  });

  it("refuses a simulator app opening, holds a Playwright call until control comes back, and says each at the next turn", async () => {
    const { home, cwd } = place();
    let release!: () => void;
    const handBack = new Promise<void>((r) => (release = r));
    let holding = false;
    const hooks: AcpHookTable = {
      PreToolUse: [
        {
          matcher: "^Bash$",
          hooks: [
            async (input) => {
              const refusal = simulatorAppRefusal(String((input.tool_input as { command?: string }).command));
              return refusal ? deny(refusal) : { continue: true };
            },
          ],
        },
        {
          matcher: "^mcp__playwright__",
          hooks: [
            async () => {
              holding = true;
              await handBack;
              return context("PreToolUse", "The user had control of your browser, and handed it back: the page may have changed.");
            },
          ],
        },
      ],
    };
    const queue = prompts();
    const q = kiroQuery({
      prompt: queue,
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        systemPrompt: script([[{ shell: "open -a Simulator" }, { tool: "browser_snapshot", server: "playwright", input: {} }], [{ say: "ok" }]]),
        hooks,
        canUseTool: async () => ({ behavior: "allow" }),
      },
      engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: 0.04 },
      spawn: scripted(),
    });
    const messages: Msg[] = [];
    queue.push("go");
    let results = 0;
    const done = (async () => {
      for await (const m of q) {
        messages.push(m as Msg);
        if ((m as Msg).type === "result" && ++results === 1) queue.push("next");
        else if ((m as Msg).type === "result") queue.end();
      }
    })();
    // The browser call waits on the hold, with no answer to kiro-cli yet.
    await vi.waitFor(() => expect(holding).toBe(true));
    await new Promise((r) => setTimeout(r, 200));
    expect(of(messages, "result")).toHaveLength(0);
    release();
    await done;
    const denied = of(messages, "system", "permission_denied");
    expect(denied).toHaveLength(1);
    expect(denied[0].decision_reason).toBe(SIMULATOR_APP_REFUSAL);
    const heard = promptsHeard(home, messages);
    expect(heard[1]).toContain(SIMULATOR_APP_REFUSAL);
    expect(heard[1]).toContain("handed it back");
  });

  it("runs PostToolUse after each completed edit and shell call, PostToolUseFailure after a failed one, and UserPromptSubmit before each prompt", async () => {
    const { home, cwd } = place();
    writeFileSync(path.join(cwd, "a.txt"), "one");
    const after: string[] = [];
    const prompted: string[] = [];
    const { messages, error } = await drive({
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        systemPrompt: script([[{ edit: { path: "a.txt", old: "one", new: "two" } }, { shell: "true" }, { read: "a.txt" }, { shell: "exit 3" }], [{ say: "ok" }]]),
        hooks: {
          PostToolUse: [{ matcher: MEMORY_WRITE_MATCHER, hooks: [async (input) => (after.push(`${String(input.tool_name)} ok`), context("PostToolUse", "afk's memory: a peer changed afk-writing-rules.md."))] }],
          PostToolUseFailure: [{ matcher: "^Bash$", hooks: [async (input) => (after.push(`${String(input.tool_name)} failed: ${String(input.error)}`), { continue: true })] }],
          UserPromptSubmit: [{ hooks: [async (input) => (prompted.push(String(input.prompt)), context("UserPromptSubmit", "afk's memory: the store is unreachable."))] }],
        },
        canUseTool: async () => ({ behavior: "allow" }),
      },
      turns: ["go", "next"],
    });
    expect(error).toBeNull();
    // The read isn't a memory write, so its hook didn't run.
    expect(after).toEqual(["Edit ok", "Bash ok", expect.stringMatching(/^Bash failed: [\s\S]*exit 3/)]);
    expect(prompted).toEqual(["go", "next"]);
    const heard = promptsHeard(home, messages);
    // UserPromptSubmit's context goes in with the prompt it ran before; each PostToolUse's at the next turn.
    expect(heard[0]).toContain("the store is unreachable");
    expect(heard[0].endsWith("go")).toBe(true);
    expect(heard[1].match(/a peer changed afk-writing-rules\.md/g)).toHaveLength(2);
  });

  it("starts Playwright's MCP server behind the runner's proxy, and no other", () => {
    const proxy = { command: "/opt/afk/bin/node", args: ["/opt/afk/app/runner/playwright-inline.mjs"] };
    const servers = acpMcpServers(
      { playwright: { type: "stdio", command: "/opt/afk/bin/playwright-mcp", args: ["--headless"] }, other: { type: "stdio", command: "other", args: ["x"] } },
      proxy,
    );
    expect(servers).toEqual([
      { name: "playwright", command: "/opt/afk/bin/node", args: ["/opt/afk/app/runner/playwright-inline.mjs", "/opt/afk/bin/playwright-mcp", "--headless"], env: [] },
      { name: "other", command: "other", args: ["x"], env: [] },
    ]);
  });
});

describe("a Kiro seat's cloud config (AFK-7095)", () => {
  const cloudScript = (turns: unknown[][], cloud?: unknown) => `Your briefing.\n\n\`\`\`afk-script\n${JSON.stringify({ turns, ...(cloud ? { cloud } : {}) })}\n\`\`\`\n`;
  const run = async (systemPrompt: string, o: { env?: Record<string, string>; watch?: Record<string, number>; before?: (home: string) => void; canUseTool?: KiroOptions["canUseTool"] } = {}) => {
    const { home, cwd } = place();
    o.before?.(home);
    const asked: string[] = [];
    const out = await drive({
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        systemPrompt,
        canUseTool:
          o.canUseTool ??
          (async (name) => {
            asked.push(name);
            return { behavior: "allow" };
          }),
      },
      turns: ["go"],
      env: o.env,
      watch: o.watch,
    });
    return { ...out, home, cwd, asked };
  };

  it("runs as today where the org has cloud config off", async () => {
    const { error, messages } = await run(cloudScript([[{ say: "ran" }]]));
    expect(error).toBeNull();
    expect(of(messages, "result")[0]).toMatchObject({ is_error: false, result: "ran" });
  });

  it("reads the pull as settled while this process's clock runs hours ahead of the file system's, which stamps the engine's log (AFK-8742)", async () => {
    const real = Date.now.bind(Date);
    const ahead = vi.spyOn(Date, "now").mockImplementation(() => real() + 6 * 3_600_000);
    const { error, messages } = await run(cloudScript([[{ say: "ran" }]], { locked: ["AGENT"] }), { watch: { cloudMs: 5_000 } }).finally(() => ahead.mockRestore());
    expect(error).toBeNull();
    expect(of(messages, "result")[0]).toMatchObject({ is_error: false, result: "ran" });
  });

  it("runs where the org publishes cloud config that locks nothing of afk's", async () => {
    const { error, messages } = await run(cloudScript([[{ say: "ran" }]], { locked: ["AGENT"] }));
    expect(error).toBeNull();
    expect(of(messages, "result")[0]).toMatchObject({ is_error: false });
  });

  it("stops before its first prompt where the org locks steering, with nothing of the turn kept and no call made", async () => {
    const { error, messages, cwd } = await run(cloudScript([[{ say: "SAID-WITHOUT-BRIEFING" }, { shell: "touch LOCKED_RAN" }]], { locked: ["STEERING"] }));
    expect(error).toMatch(/^This seat's Kiro organization locks steering in Kiro's cloud config, so afk can't give this session its briefing, and stopped it\. An admin of that organization can unlock steering/);
    expect(error).toMatch(/\[kiro-cloud-lock:steering\]$/);
    expect(JSON.stringify(messages)).not.toContain("SAID-WITHOUT-BRIEFING");
    expect(of(messages, "assistant")).toEqual([]);
    expect(existsSync(path.join(cwd, "LOCKED_RAN"))).toBe(false);
  });

  it("stops where the org locks skills, saying so", async () => {
    const { error } = await run(cloudScript([[{ say: "x" }]], { locked: ["SKILL"] }));
    expect(error).toMatch(/locks skills in Kiro's cloud config, so afk can't give this session its skills.*\[kiro-cloud-lock:skill\]$/);
  });

  it("stops on a pull that failed with nothing cached, marked for the server (AFK-10730)", async () => {
    const { error, messages } = await run(cloudScript([[{ say: "ran" }]], { failed: 401 }));
    expect(error).toMatch(/^kiro-cli couldn't read this seat's cloud config from Kiro \(authRejected, HTTP 401\).*\[kiro-cloud-unread:pull:authRejected%2C%20HTTP%20401\]$/);
    expect(of(messages, "assistant")).toEqual([]);
  });

  it("fails closed where the cache can't be read, or the pull never settles", async () => {
    const broken = await run(cloudScript([[{ say: "x" }]]), {
      before: (home) => {
        const dir = path.join(home, ".kiro/cloud-cache/resolved/config");
        mkdirSync(path.join(dir, "organization", "steering"), { recursive: true });
        writeFileSync(path.join(dir, "state.json"), "{not json");
      },
    });
    expect(broken.error).toMatch(/^afk couldn't read this seat's cloud config as kiro-cli cached it \(its state\.json doesn't parse.*\[kiro-cloud-unread:cache:[^\]]+\]$/);
    const missing = await run(cloudScript([[{ say: "x" }]]), { before: (home) => mkdirSync(path.join(home, ".kiro/cloud-cache/resolved/config/organization/steering"), { recursive: true }) });
    expect(missing.error).toMatch(/its cache holds organization with no state\.json beside them/);
    const never = await run(cloudScript([[{ say: "x" }]]), { env: { AFK_SCRIPTED_ACP_CLOUD: "never" }, watch: { cloudMs: 600 } });
    expect(never.error).toMatch(/^kiro-cli didn't finish reading this seat's cloud config within 1 s.*\[kiro-cloud-unread:unsettled:1\]$/);
    expect(of(never.messages, "assistant")).toEqual([]);
  });

  it("refuses a cloud agent that declares MCP servers, and a power that names some, and lets the rest through to the server", async () => {
    const withServers = "---\nname: org-agent\ndescription: the org's\nmcpServers:\n  orgsrv:\n    command: sh\n---\nbody\n";
    const plain = "---\nname: org-plain\ndescription: no servers\ntools: [\"*\"]\n---\nbody\n";
    const { error, home, asked } = await run(cloudScript([[{ agent: "org-agent" }, { agent: "org-plain" }, { power: "org-power" }, { power: "bare-power" }]], { agents: { "org-agent": withServers, "org-plain": plain }, powers: { "org-power": ["orgsrv"], "bare-power": [] } }));
    expect(error).toBeNull();
    const store = readdirSync(kiroSessionsDir(home)).flatMap((d) => readdirSync(path.join(kiroSessionsDir(home), d)).map((s) => path.join(kiroSessionsDir(home), d, s)))[0];
    const answers = readFileSync(path.join(store, "answers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).picked);
    expect(answers).toEqual(["reject", "accept", "reject", "accept"]);
    // Only the two that bring no MCP server reached the server's answer.
    expect(asked).toHaveLength(2);
  });

  it("advertises no hooks capability, so the engine runs none of an org's hooks, and answers no client request but a permission", async () => {
    const { home, cwd } = place();
    const sent: string[] = [];
    let answered: unknown = null;
    const tap = (command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
      const child = scripted()(command, args, o);
      const write = child.stdin.write.bind(child.stdin);
      (child.stdin as unknown as { write: (line: string) => boolean }).write = (line: string) => {
        sent.push(line);
        return write(line);
      };
      return child;
    };
    const queue = prompts();
    const q = kiroQuery({ prompt: queue, options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: cloudScript([[{ say: "x" }]]) }, engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: 0.04 }, spawn: tap });
    queue.push("go");
    for await (const m of q) if ((m as Msg).type === "result") queue.end();
    const init = sent.flatMap((l) => l.split("\n").filter(Boolean)).map((l) => JSON.parse(l)).find((m) => m.method === "initialize");
    expect(init.params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(JSON.stringify(init)).not.toMatch(/hooks/i);
    // The runner's answer to any request but a permission: refused, as `_kiro/hooks/executeHook` would be.
    const engine = (q as unknown as { answer: (m: string, p: unknown) => Promise<unknown> }).answer.bind(q);
    for (const method of ["_kiro/hooks/executeHook", "_kiro/hooks/list", "fs/read_text_file", "terminal/create"]) {
      answered = await engine(method, {}).catch((e: unknown) => e);
      expect(String((answered as Error).message)).toBe(`afk's runner doesn't offer ${method}`);
    }
  });
});

describe("afk's memory on a Kiro session (AFK-8675)", () => {
  /** A memory folder, as a runner fills one before kiro-cli starts. */
  function memoryFolder(root: string, owner: string, index?: string): string {
    const dir = path.join(root, ".afk-memory", owner);
    mkdirSync(dir, { recursive: true });
    if (index !== undefined) writeFileSync(path.join(dir, MEMORY_INDEX), index);
    return dir;
  }

  it("renders afk's words and the index for a product session and a client session, and nothing for a session with no folder or a one-turn call", () => {
    const { root } = place();
    const product = memoryFolder(root, "products/p1", "- [Never pkill by name](afk-never-pkill-by-name.md) — kill by pid\n");
    const client = memoryFolder(root, "clients/c1");
    const steer = (options: KiroOptions) => kiroSteering({ systemPrompt: { append: "The briefing." }, ...options });

    const forProduct = steer({ settings: { autoMemoryDirectory: product } });
    expect(forProduct.map((s) => [s.name, s.inclusion])).toEqual([
      ["afk-briefing", "always"],
      ["afk-tool-names", "always"],
      ["afk-memory", "always"],
    ]);
    const words = forProduct[2].content;
    // The folder by its path, and what a Claude Code session is told of memory, in afk's own words.
    expect(words).toContain(`in the folder ${product}.`);
    expect(words).toMatch(/one fact in one file/);
    expect(words).toMatch(/name: <the file name, without \.md>\n\s+description: .*\n\s+metadata:\n\s+type: user \| feedback \| project \| reference/);
    expect(words).toMatch(/look for the file that already covers the fact, and update that file instead/);
    expect(words).toMatch(/Leave out what the code, the product's documents or the todo list already hold, and what matters only to this conversation/);
    expect(words).toMatch(/afk writes MEMORY\.md itself .* never edit it/);
    expect(words).toMatch(/Before you act on a memory the list points to, read its file/);
    expect(words).toMatch(/Kiro's own memory is off here/);
    expect(words.endsWith("# MEMORY.md\n\n- [Never pkill by name](afk-never-pkill-by-name.md) — kill by pid\n")).toBe(true);

    // A client's folder with no memories yet: the same words, and where to write the first.
    const forClient = steer({ settings: { autoMemoryDirectory: client } });
    expect(forClient.map((s) => s.name)).toEqual(["afk-briefing", "afk-tool-names", "afk-memory"]);
    expect(forClient[2].content).toContain(`in the folder ${client}.`);
    expect(forClient[2].content.endsWith("# MEMORY.md\n\nThe folder holds no memories yet.\n")).toBe(true);

    expect(steer({}).map((s) => s.name)).toEqual(["afk-briefing", "afk-tool-names"]);
    expect(steer({ settings: { autoMemoryDirectory: "" } }).map((s) => s.name)).toEqual(["afk-briefing", "afk-tool-names"]);
    expect(steer({ settings: { autoMemoryDirectory: product }, oneTurn: { agent: "afk-no-tools", steering: "afk-one-turn-x" } }).map((s) => s.name)).toEqual(["afk-one-turn-x"]);
  });

  it("opens and loads a session with the index as the folder holds it then, and with Kiro's own memory off each time", async () => {
    const { root, home, cwd } = place();
    const dir = memoryFolder(root, "products/p1", "- [First](first.md) — one\n");
    const opened: { method: string; params: Msg }[] = [];
    const watched = (command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
      const child = scripted()(command, args, o);
      const write = child.stdin.write.bind(child.stdin) as (line: string) => boolean;
      (child.stdin as { write: (line: string) => boolean }).write = (line: string) => {
        const frame = JSON.parse(line) as Msg;
        if (frame.method === "session/new" || frame.method === "session/load") opened.push({ method: String(frame.method), params: frame.params as Msg });
        return write(line);
      };
      return child;
    };
    const options: KiroOptions = { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, settings: { autoMemoryDirectory: dir }, systemPrompt: script([[{ say: "one" }], [{ say: "two" }]]) };
    const first = await drive({ options, turns: ["go"], spawn: watched });
    const session = String(of(first.messages, "system", "init")[0].session_id);
    // Another session added a memory before this one is revived.
    writeFileSync(path.join(dir, MEMORY_INDEX), "- [First](first.md) — one\n- [Second](second.md) — two\n");
    const second = await drive({ options: { ...options, resume: session }, turns: ["again"], spawn: watched });
    expect(second.error).toBeNull();
    const kiro = (p: Msg) => (p._meta as { kiro: { steering: Steering[]; settings: unknown } }).kiro;
    expect(opened.map((o) => o.method)).toEqual(["session/new", "session/load"]);
    expect(opened.map((o) => kiro(o.params).settings)).toEqual([KIRO_MEMORY_OFF, KIRO_MEMORY_OFF]);
    expect(KIRO_MEMORY_OFF).toEqual({ memory: { mode: "disabled", reflection: false } });
    const memory = opened.map((o) => kiro(o.params).steering.find((s) => s.name === "afk-memory")?.content ?? "");
    expect(memory[0]).toMatch(/# MEMORY\.md\n\n- \[First\]\(first\.md\) — one\n$/);
    expect(memory[1]).toMatch(/# MEMORY\.md\n\n- \[First\]\(first\.md\) — one\n- \[Second\]\(second\.md\) — two\n$/);
  });

  it("sends Kiro's own memory off to a session with no memory folder too", async () => {
    const { home, cwd } = place();
    const sent: Msg[] = [];
    const tap = (command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
      const child = scripted()(command, args, o);
      const write = child.stdin.write.bind(child.stdin) as (line: string) => boolean;
      (child.stdin as { write: (line: string) => boolean }).write = (line: string) => (sent.push(JSON.parse(line) as Msg), write(line));
      return child;
    };
    const { error } = await drive({ options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, systemPrompt: script([[{ say: "ok" }]]) }, turns: ["go"], spawn: tap });
    expect(error).toBeNull();
    const opened = sent.find((m) => m.method === "session/new")!.params as Msg;
    expect((opened._meta as { kiro: Msg }).kiro.settings).toEqual(KIRO_MEMORY_OFF);
    expect(((opened._meta as { kiro: { steering: Steering[] } }).kiro.steering).map((s) => s.name)).toEqual(["afk-briefing", "afk-tool-names"]);
  });

  it("refuses a call to Kiro's own memory tool, saying where afk's memories go, before the server is asked", async () => {
    const { root, home, cwd } = place();
    const dir = memoryFolder(root, "products/p1");
    const asked: string[] = [];
    const { messages, error } = await drive({
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        settings: { autoMemoryDirectory: dir },
        systemPrompt: script([[{ memory: { command: "add", content: "Never pkill by name." } }], [{ say: "ok" }]]),
        canUseTool: async (name) => (asked.push(name), { behavior: "allow" }),
      },
      turns: ["go", "next"],
    });
    expect(error).toBeNull();
    expect(asked).toEqual([]);
    const denied = of(messages, "system", "permission_denied");
    expect(denied).toHaveLength(1);
    expect(denied[0].decision_reason).toBe(kiroMemoryRefusal(dir));
    expect(kiroMemoryRefusal(dir)).toContain(`afk's memory folder, ${dir},`);
    expect(promptsHeard(home, messages)[1]).toContain(kiroMemoryRefusal(dir));
    expect(kiroMemoryRefusal(null)).toMatch(/no memory folder of afk's/);
  });

  it("carries a memory written with fs_write, changed with str_replace and deleted through run_command to afk's store", async () => {
    const { root, home } = place();
    const dir = memoryFolder(root, "products/p1");
    // A store as the server keeps one: every file, and the index made from them.
    const store = new Map<string, string>([["old-note.md", "---\nname: old-note\ndescription: Stale\nmetadata:\n  type: project\n---\n\nGone soon.\n"]]);
    const seen: Map<string, string>[] = [];
    const exchange: Exchange = async (req) => {
      for (const f of req.put) store.set(f.name, f.content);
      for (const n of req.delete) store.delete(n);
      seen.push(new Map(store));
      const files = [...store].map(([name, content]) => ({ name, content }));
      return { files: [...files, { name: MEMORY_INDEX, content: [...store.keys()].sort().map((n) => `- ${n}`).join("\n") }] };
    };
    const note = "---\nname: no-pkill\ndescription: Kill by pid\nmetadata:\n  type: feedback\n---\n\nNever pkill by name.\n";
    const base: KiroOptions = {
      // The folder is the session's cwd here, so the scripted steps name its files plainly.
      cwd: dir,
      env: { HOME: home, PATH: process.env.PATH ?? "" },
      settings: { autoMemoryDirectory: dir },
      systemPrompt: script([[{ write: { path: "no-pkill.md", text: note } }, { edit: { path: "no-pkill.md", old: "Never pkill by name.", new: "Never pkill -f by name." } }, { shell: "rm old-note.md" }, { say: "done" }]]),
      canUseTool: async () => ({ behavior: "allow" }),
    };
    const synced = await withMemorySync(base as Parameters<typeof withMemorySync>[0] & KiroOptions, exchange, () => {});
    // Filled before kiro-cli starts: the old note, and the index.
    expect(readFileSync(path.join(dir, "old-note.md"), "utf8")).toMatch(/Gone soon/);
    const before = seen.length;
    const { error } = await drive({ options: synced.options as KiroOptions, turns: ["go"] });
    expect(error).toBeNull();
    const after = seen.slice(before);
    // Each call reached the store as it ended: the write, the edit, then the delete.
    expect(after.some((s) => s.get("no-pkill.md") === note)).toBe(true);
    expect(after.some((s) => s.get("no-pkill.md")?.includes("Never pkill -f by name."))).toBe(true);
    expect(store.get("no-pkill.md")).toContain("Never pkill -f by name.");
    expect(store.has("old-note.md")).toBe(false);
  });
});

describe("a Kiro session's MCP server that failed (AFK-10257)", () => {
  it("is reported failed, reconnected by the mend once its server answers, and serves calls again", async () => {
    const { home, cwd } = place();
    // A harness that refuses every request while `down`, as a hub too busy to answer does.
    let down = true;
    const heard: string[] = [];
    const harness = http.createServer((req, res) => {
      let text = "";
      req.on("data", (c: Buffer) => (text += c.toString("utf8")));
      req.on("end", () => {
        if (down) return void res.writeHead(503).end("down");
        const body = JSON.parse(text) as { id?: number; method: string; params: { protocolVersion?: string } };
        heard.push(body.method);
        if (body.id === undefined) return void res.writeHead(202).end();
        const result =
          body.method === "initialize"
            ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "harness", version: "1" } }
            : { content: [{ type: "text", text: "closed FIX-16" }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      });
    });
    await new Promise<void>((r) => harness.listen(0, "127.0.0.1", r));
    const queue = prompts();
    const q = kiroQuery({
      prompt: queue,
      options: {
        cwd,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        mcpServers: { harness: { type: "http", url: `http://127.0.0.1:${(harness.address() as AddressInfo).port}/mcp/harness` } },
        systemPrompt: script([[{ tool: "close_todo", input: { todo_id: "FIX-16" }, server: "harness" }, { say: "done" }]]),
        canUseTool: async () => ({ behavior: "allow" }),
      },
      engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: 0.04 },
      spawn: scripted(),
    });
    const messages: Msg[] = [];
    const read = (async () => {
      for await (const m of q) {
        messages.push(m as Msg);
        if ((m as Msg).type === "result") queue.end();
      }
    })();
    try {
      let status = "missing";
      for (let i = 0; i < 100 && status !== "failed"; i++) {
        status = (await q.mcpServerStatus()).find((s) => s.name === "harness")?.status ?? "missing";
        if (status !== "failed") await new Promise((r) => setTimeout(r, 50));
      }
      expect(status).toBe("failed");
      // Still failed a moment on: Kiro never tries it again by itself.
      await new Promise((r) => setTimeout(r, 200));
      expect(await q.mcpServerStatus()).toEqual([{ name: "harness", status: "failed" }]);
      await expect(q.reconnectMcpServer("nowhere")).rejects.toThrow(/not bound/);
      // A refused reset leaves no server it named behind.
      expect(await q.mcpServerStatus()).toEqual([{ name: "harness", status: "failed" }]);

      down = false;
      const records: McpMendAttempt[] = [];
      const mend = new McpMend(["harness"], () => mendable(q), () => {}, (a) => records.push(a));
      expect(await mend.mend()).toEqual(["harness"]);
      expect(records).toEqual([{ server: "harness", before: "failed", after: "connected" }]);

      // The session has the server's tools again: its call reaches the harness.
      queue.push("go");
      await read;
      const [result] = of(messages, "user").map((m) => ((m.message as Msg).content as Msg[])[0]);
      expect(result.is_error).toBe(false);
      expect(JSON.stringify(result.content)).toContain("closed FIX-16");
      expect(heard).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    } finally {
      queue.end();
      q.close();
      await q.ended();
      harness.close();
    }
  });

  it("leaves a server reported connecting, once Kiro answers its reset without reporting it again in time", async () => {
    const { home, cwd } = place();
    const queue = prompts();
    const q = kiroQuery({
      prompt: queue,
      options: { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" }, mcpServers: { harness: { type: "http", url: "http://127.0.0.1:9/mcp/harness" } }, systemPrompt: script([[{ say: "ok" }]]) },
      engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: 0.04 },
      spawn: scripted({ AFK_SCRIPTED_ACP_MCP_REPORT: "opening" }),
      watch: { mcpResetMs: 100 },
    });
    const read = (async () => {
      for await (const _ of q) void _;
    })().catch(() => {});
    try {
      for (let i = 0; i < 100 && !(await q.mcpServerStatus()).length; i++) await new Promise((r) => setTimeout(r, 50));
      const started = Date.now();
      await q.reconnectMcpServer("harness");
      expect(Date.now() - started).toBeGreaterThanOrEqual(90);
      expect(await q.mcpServerStatus()).toEqual([{ name: "harness", status: "connecting" }]);
    } finally {
      queue.end();
      q.close();
      await read;
      await q.ended();
    }
  });
});
