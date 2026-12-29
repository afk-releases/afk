import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query, type Options, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { hookMatches } from "./guardrails/acp-hooks";
import { withHarnessCalls } from "./guardrails/afk-tool-harness";
import { McpMend, mendable, type McpMendAttempt } from "./mcp-mend";
import { STORED_LINE } from "./stored-line";
import { byEyeTodos, INBOX_QUESTION } from "./hub-seed-by-eye";
import { sittingAnswersMessage, startRevivalMessage } from "./wakes";
import { allocate, containedScript, replay, replayTargets, defaultScript, doTodoRef, findScript, fromResults, blocksOf, keyedScript, pastLastTurn, runShell, runsAgain, selfRef, toolCommand, type ReplayResult } from "../../runner/scripted-cli.mts";

const CLI = path.resolve(__dirname, "../../runner/claude-scripted.mjs");
const AFK_TOOL = path.resolve(__dirname, "../../runner/afk-tool.mjs");
/**
 * The real clock, which the scripted CLI reads a step's `until` against: it is
 * a process of its own, so the moved `Date` of `pnpm test:moved-clock` never
 * reaches it, and an instant made from the moved one would sit days off its
 * clock (AFK-8742).
 */
const cliNow = () => performance.timeOrigin + performance.now();

/**
 * A script run in a node of its own, its last line of output read as JSON:
 * how a test reads what its subject holds in `arrayBuffers` (AFK-11189).
 * Its own process, so no earlier test's buffers are in its baseline, and
 * array buffers swept inside `gc()` (`--no-concurrent-array-buffer-sweeping`),
 * since swept concurrently a buffer freed before `gc()` went on being counted
 * after it, so a baseline read high and every reading after it low.
 * `CLI` is the runner's module, for the script to import.
 */
async function inOwnNode<T>(script: string, env: Record<string, string> = {}): Promise<T> {
  // A file rather than `-e` with `--input-type=module`, which the replay's eval'd burner threads would inherit.
  const dir = mkdtempSync(path.join(tmpdir(), "own-node-"));
  try {
    writeFileSync(path.join(dir, "script.mjs"), script);
    const { stdout } = await promisify(execFile)(process.execPath, ["--expose-gc", "--no-concurrent-array-buffer-sweeping", path.join(dir, "script.mjs")], {
      env: { ...process.env, ...env, CLI: pathToFileURL(path.resolve(__dirname, "../../runner/scripted-cli.mts")).href },
      timeout: 12_000,
    });
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("allocate (AFK-2624)", () => {
  it("holds the memory it was told, resident, and lets it go when told to stop", async () => {
    const { total, peak } = await inOwnNode<{ total: number; peak: number }>(`
      const { allocate } = await import(process.env.CLI);
      gc();
      const before = process.memoryUsage().arrayBuffers;
      let peak = 0;
      const total = await allocate(160, 0.3, () => {
        peak = Math.max(peak, process.memoryUsage().arrayBuffers - before);
        return false;
      });
      console.log(JSON.stringify({ total, peak }));
    `);
    expect(total).toBe(160);
    expect(peak).toBeGreaterThanOrEqual(150 * 1024 * 1024);
    expect(await allocate(1024, 60, () => true)).toBe(0);
  });

  it("is a step a script may name", () => {
    expect(findScript('```afk-script\n[{ "allocate": { "mib": 2300, "seconds": 120 } }]\n```')).toEqual([[{ allocate: { mib: 2300, seconds: 120 } }]]);
  });
});

describe("replay (AFK-2629)", () => {
  it("holds the smaller memory figure as its own, the cgroup's rest as page cache, and burns the CPU-seconds", () => {
    expect(replayTargets([10, 14093, 11958, 24])).toEqual({ anonMib: 11958, cacheMib: 2135, cores: 2.4 });
    expect(replayTargets([10, 1499, 552, 0.01])).toEqual({ anonMib: 552, cacheMib: 947, cores: 0.001 });
    // A pod whose cgroup wasn't read: its resident memory, and no cache.
    expect(replayTargets([10, null, 900, 5])).toEqual({ anonMib: 900, cacheMib: 0, cores: 0.5 });
    // Resident memory past the cgroup counts shared pages twice: the cgroup is what was held.
    expect(replayTargets([5, 400, 700, 0])).toEqual({ anonMib: 400, cacheMib: 0, cores: 0 });
  });

  it("plays a profile sample by sample: memory up and down, a cache cut to its cap, and the CPU at its rate", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "replay-"));
    try {
      // What the replay holds at each stop() call, past what its node held before it.
      const { done, held, seconds } = await inOwnNode<{ done: ReplayResult; held: number[]; seconds: number }>(
        `
        const { replay } = await import(process.env.CLI);
        gc();
        const before = process.memoryUsage().arrayBuffers;
        const held = [];
        const started = Date.now();
        const done = await replay(
          [
            [0.6, 400, 256, 0.9],
            [0.6, 128, 128, 0],
            [0.6, 64, 64, 0],
          ],
          { dir: process.env.DIR, baseMib: 0, cacheCapMib: 100, stop: () => (held.push(process.memoryUsage().arrayBuffers - before), false) },
        );
        console.log(JSON.stringify({ done, held, seconds: (Date.now() - started) / 1000 }));
      `,
        { DIR: dir },
      );
      expect(done.samples).toBe(3);
      expect(done.peakAnonMib).toBe(256);
      // 144 MiB of cache asked for, the cap holds it to 100, in whole 4 MiB blocks.
      expect(done.peakCacheMib).toBe(100);
      expect(done.cacheClipped).toBe(true);
      expect(Math.max(...held)).toBeGreaterThanOrEqual(250 * 1024 * 1024);
      expect(held.at(-1)!).toBeLessThan(200 * 1024 * 1024);
      // 1.5 cores for 0.6 s, give or take the slices.
      expect(done.cpuS).toBeGreaterThanOrEqual(0.6);
      expect(seconds).toBeGreaterThanOrEqual(1.7);
      // The cache file goes with the replay.
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits its delay holding nothing, and stops when told", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "replay-"));
    try {
      const started = Date.now();
      const done = await replay([[60, 512, 512, 60]], { dir, baseMib: 0, delay: 0.3, stop: () => Date.now() - started > 800 });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(done.samples).toBe(1);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a step a script may name", () => {
    expect(findScript('```afk-script\n[{ "replay": { "delay": 30, "samples": [[10, 2000, 1500, 4.5]] } }]\n```')).toEqual([[{ replay: { delay: 30, samples: [[10, 2000, 1500, 4.5]] } }]]);
  });
});

describe("findScript", () => {
  it("reads one turn's steps, or a turn per array", () => {
    expect(findScript('x\n```afk-script\n[{"say":"hi"}]\n```\n')).toEqual([[{ say: "hi" }]]);
    expect(findScript('```afk-script\n{"turns":[[{"say":"a"}],[{"tool":"end_session","input":{}}]]}\n```')).toEqual([
      [{ say: "a" }],
      [{ tool: "end_session", input: {} }],
    ]);
    expect(findScript("no script here")).toBeNull();
    expect(() => findScript('```afk-script\n{"steps":[]}\n```')).toThrow(/array of steps/);
  });

  it("closes a Do's todo where there is no script, and only speaks elsewhere", () => {
    const briefing = "You were started to do exactly one todo — FIX-16: Find the receipt. Your peers see you as `afk/do/FIX-16`";
    expect(doTodoRef(briefing)).toBe("FIX-16");
    expect(defaultScript(briefing)[0][1]).toEqual({ tool: "close_todo", input: { todo_id: "FIX-16", outcome: "done" } });
    expect(defaultScript(briefing)[0]).not.toContainEqual(expect.objectContaining({ rest: expect.anything() }));
    expect(defaultScript("an exploration")[0]).toHaveLength(2);
  });

  it("rests finished where anything but a Do has nothing left to run, so afk ends it (AFK-8187)", () => {
    const finished = { rest: { state: "finished", line: "Scripted session: nothing left to run" } };
    expect(defaultScript("A tech lead.")[0].at(-1)).toEqual(finished);
    expect(pastLastTurn("A tech lead.")).toEqual([{ say: "Scripted session: the script has no more turns." }, finished]);
    // A Do declares no rest: it closes its todo, or the park takes it.
    expect(pastLastTurn("You were started to do exactly one todo — FIX-16: Find the receipt.")).toEqual([{ say: "Scripted session: the script has no more turns." }]);
  });
});

describe("the shell step (AFK-4351)", () => {
  it("reads the ref a briefing names the session by, a Do's or an exploration's", () => {
    expect(selfRef("You were started to do exactly one todo — FIX-16: Find the receipt. Your peers see you as `afk/do/FIX-16`")).toBe("FIX-16");
    expect(selfRef("This exploration is FIX-70: a ref names a piece of intent. Your peers see you as `fixture/explore/product`")).toBe("FIX-70");
    expect(selfRef("an exploration")).toBeNull();
  });

  it("runs a command under sh to its exit, with its output and code", async () => {
    expect(await runShell('echo "$X"; echo err >&2; exit 3', { PATH: process.env.PATH, X: "out" }, tmpdir())).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
    expect(findScript('```afk-script\n[{ "shell": "git status" }]\n```')).toEqual([[{ shell: "git status" }]]);
  });
});

describe("the hook matcher the scripted CLI reads, acp-hooks.ts's (AFK-10489)", () => {
  it("reads a matcher as a real CLI does: every tool, names exactly, or a pattern anywhere in the name", () => {
    expect(hookMatches(undefined, "Bash")).toBe(true);
    expect(hookMatches("*", "mcp__playwright__browser_click")).toBe(true);
    expect(hookMatches("Bash", "Bash")).toBe(true);
    expect(hookMatches("Bash", "BashOutput")).toBe(false);
    expect(hookMatches("Write|Edit", "Edit")).toBe(true);
    expect(hookMatches("^Bash$", "Bash")).toBe(true);
    expect(hookMatches("^mcp__playwright__", "mcp__playwright__browser_navigate")).toBe(true);
    expect(hookMatches("^mcp__playwright__", "mcp__harness__close_todo")).toBe(false);
    // A matcher that is no pattern takes nothing, rather than breaking the turn.
    expect(hookMatches("(", "Bash")).toBe(false);
  });
});

describe("runsAgain (AFK-12414)", () => {
  it("runs the turn before again always, or only where the message lacks the words", () => {
    expect(runsAgain({}, "anything")).toBe(true);
    expect(runsAgain({ unless: "the answer" }, "A person pressed Revive")).toBe(true);
    expect(runsAgain({ unless: "the answer" }, "Q: the answer → Settled")).toBe(false);
  });
});

describe("blocksOf (AFK-4868)", () => {
  it("takes an MCP result's text and image blocks as the CLI's, in their order, and nothing else", () => {
    expect(
      blocksOf([{ type: "text", text: "a" }, { type: "image", data: "eA==", mimeType: "image/webp" }, { type: "image", data: 1, mimeType: "image/png" }, { type: "resource" }, null, { type: "text", text: "b" }]),
    ).toEqual([
      { type: "text", text: "a" },
      { type: "image", source: { type: "base64", media_type: "image/webp", data: "eA==" } },
      { type: "text", text: "b" },
    ]);
    expect(blocksOf("text")).toEqual([]);
    expect(blocksOf(undefined)).toEqual([]);
  });
});

describe("fromResults (AFK-3594)", () => {
  it("names what an earlier step of the turn made or heard, and leaves what names nothing", () => {
    const results = [{ ref: "FIX-60" }, "plain text", { answers: [{ answerId: "event:42" }] }];
    expect(
      fromResults({ item: "{{step:0:ref}}", at: "end", answer: "{{step:2:answers.0.answerId}}", nested: ["{{step:0:ref}}"] }, results),
    ).toEqual({ item: "FIX-60", at: "end", answer: "event:42", nested: ["FIX-60"] });
    expect(fromResults({ a: "{{step:1:ref}}", b: "{{step:9:x}}", c: "say {{step:0:ref}}" }, results)).toEqual({
      a: "{{step:1:ref}}",
      b: "{{step:9:x}}",
      c: "say {{step:0:ref}}",
    });
  });
});

describe("a scripted role answering whoever asked it (AFK-7220)", () => {
  it("reads {{asker}} as the ref a routed message opens on, and leaves it where none does", () => {
    const routed = "**JRN-12 asks you.** Its Do session is working JRN-12 …";
    expect(fromResults({ todo: "{{asker}}", n: ["{{asker}}"] }, [], routed)).toEqual({ todo: "JRN-12", n: ["JRN-12"] });
    expect(fromResults({ todo: "{{asker}}" }, [], "**JRN-3 asked you, and has been waiting.**")).toEqual({ todo: "JRN-3" });
    expect(fromResults({ todo: "{{asker}}" }, [], "Hello.")).toEqual({ todo: "{{asker}}" });
  });

  it("keys a script by words the prompt contains, after a whole prompt's key", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "keyed-contains-"));
    const file = path.join(dir, "scripts.json");
    writeFileSync(file, JSON.stringify({ "contains:Count the pods": [{ say: "counted" }], "Count the pods": [{ say: "whole" }], "contains:": [{ say: "never" }] }));
    expect(keyedScript('**JRN-12 asks you.** … "question": "Count the pods" …', file)).toEqual([[{ say: "counted" }]]);
    expect(keyedScript("Count the pods", file)).toEqual([[{ say: "whole" }]]);
    expect(keyedScript("Something else.", file)).toBeNull();
    // Read for a later message too, which a whole prompt's key never is.
    expect(containedScript("routed again: Count the pods", file)).toEqual([[{ say: "counted" }]]);
    expect(containedScript("Count the pod", file)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("keyedScript (AFK-1859)", () => {
  it("reads the script a seed keyed by the prompt's trimmed text, and nothing for another prompt or no file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "keyed-script-"));
    const file = path.join(dir, "scripts.json");
    writeFileSync(file, JSON.stringify({ "A guest wants to split the bill.": [{ say: "hi" }], "Two turns.": { turns: [[{ say: "a" }], [{ say: "b" }]] }, "Broken.": { steps: [] } }));
    expect(keyedScript("  A guest wants to split the bill.\n", file)).toEqual([[{ say: "hi" }]]);
    expect(keyedScript('<afk-message from="Sam Okafor" role="Admin">\nA guest wants to split the bill.\n</afk-message>', file)).toEqual([[{ say: "hi" }]]);
    expect(keyedScript("Two turns.", file)).toEqual([[{ say: "a" }], [{ say: "b" }]]);
    expect(keyedScript("Something else.", file)).toBeNull();
    expect(keyedScript("constructor", file)).toBeNull();
    expect(() => keyedScript("Broken.", file)).toThrow(/array of steps/);
    expect(keyedScript("A guest wants to split the bill.", path.join(dir, "none.json"))).toBeNull();
    expect(keyedScript("A guest wants to split the bill.", undefined)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the scripted CLI under the Agent SDK", () => {
  let dir: string;
  let server: http.Server;
  let url: string;
  const calls: { method: string; params: unknown; auth: string | undefined }[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "scripted-cli-"));
    // An HTTP MCP server as the runner's relay is: JSON for most methods, a
    // `tools/call` answered as an event stream.
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params: unknown };
        calls.push({ method: body.method, params: body.params, auth: req.headers.authorization });
        if (body.id === undefined) return void res.writeHead(202).end();
        if (body.method === "tools/call") {
          const name = (body.params as { name: string }).name;
          const result =
            name === "close_todo"
              ? { content: [{ type: "text", text: "Closed FIX-16" }] }
              : name === "read_todo"
                ? { content: [{ type: "text", text: JSON.stringify({ ref: "FIX-16", title: "Find the receipt" }) }] }
                : name === "read_design"
                  ? { content: [{ type: "text", text: "Fixture design" }, { type: "text", text: "index.html:" }, { type: "image", data: "aW1n", mimeType: "image/png" }] }
                : name === "withdraw_questions"
                  ? { content: [{ type: "text", text: JSON.stringify({ withdrawn: 1, outcomes: [] }) }] }
                : name === "ask_questions"
                  ? // Stored, as the hub answers a call through afk-tool (AFK-7504).
                    { content: [{ type: "text", text: STORED_LINE }, { type: "text", text: JSON.stringify({ answers: [], deferred: ["Keep the old export?"] }) }] }
                  : { content: [{ type: "text", text: "no such tool" }], isError: true };
          res.writeHead(200, { "content-type": "text/event-stream" });
          return void res.end(`: held\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`);
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "harness", version: "1" } } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/harness`;
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function run(
    system: string,
    prompts: string[],
    session: { sessionId?: string; resume?: string } = {},
    env: Record<string, string> = {},
    hooks?: Options["hooks"],
    expected = prompts.length,
    harness = true,
    more: Record<string, object> = {},
  ): Promise<SDKMessage[]> {
    const wrapper = path.join(dir, "claude");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${CLI}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const config = path.join(dir, "mcp.json");
    writeFileSync(config, JSON.stringify({ mcpServers: { ...(harness ? { harness: { type: "http", url, headers: { authorization: "Bearer t" } } } : {}), ...more } }));
    let release: () => void = () => {};
    const done = new Promise<void>((r) => (release = r));
    async function* input(): AsyncGenerator<SDKUserMessage> {
      for (const text of prompts) yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "" };
      await done;
    }
    const q = query({
      prompt: input(),
      options: { pathToClaudeCodeExecutable: wrapper, systemPrompt: { type: "preset", preset: "claude_code", append: system }, extraArgs: { "mcp-config": config }, env: { PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: path.join(dir, "config"), ...env }, cwd: dir, ...session, model: "haiku", permissionMode: "auto", ...(hooks ? { hooks } : {}) },
    });
    const out: SDKMessage[] = [];
    let results = 0;
    for await (const m of q) {
      out.push(m);
      if (m.type === "result" && ++results === expected) {
        release();
        break;
      }
    }
    q.close();
    return out;
  }

  it("runs a Do with no script to its close, through the session's MCP server, as an ordinary session", async () => {
    const out = await run("You were started to do exactly one todo — FIX-16: Find the receipt.", ["Start."]);
    expect(out.map((m) => m.type)).toEqual(["system", "system", "assistant", "assistant", "user", "result"]);
    // afk's init guard stops a session that isn't in the mode it asked for.
    expect(out[0]).toMatchObject({ subtype: "init", permissionMode: "auto", model: "haiku" });
    // Then the request a real CLI begins the turn with, which marks what it was told heard (AFK-9860).
    expect(out[1]).toMatchObject({ type: "system", subtype: "status", status: "requesting" });
    const use = (out[3] as { message: { content: { type: string; name: string; input: unknown }[] } }).message.content[0];
    expect(use).toMatchObject({ type: "tool_use", name: "mcp__harness__close_todo", input: { todo_id: "FIX-16", outcome: "done" } });
    expect(JSON.stringify(out[4])).toContain("Closed FIX-16");
    expect(out[5]).toMatchObject({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0 });
    expect(calls.find((c) => c.method === "tools/call")).toMatchObject({ params: { name: "close_todo" }, auth: "Bearer t" });
  }, 30_000);

  it("carries a tool result's pictures into its tool_result, as a real CLI does (AFK-4868)", async () => {
    const out = await run(`A Do.\n\`\`\`afk-script\n${JSON.stringify([{ tool: "read_design", input: { design: "d1" } }])}\n\`\`\``, ["Start."]);
    const user = out.find((m) => m.type === "user") as { message: { content: { type: string; content: unknown[] }[] } };
    expect(user.message.content[0]).toMatchObject({
      type: "tool_result",
      content: [
        { type: "text", text: "Fixture design" },
        { type: "text", text: "index.html:" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1n" } },
      ],
    });
  }, 30_000);

  it("calls a stdio server the config names on the process it starts, and hands its answer to the script (AFK-10489)", async () => {
    // A stdio MCP server as small as one gets: it says what it was called
    // with, and asks the CLI for its roots first, which the CLI refuses.
    const stub = path.join(dir, "stdio-server.mjs");
    const log = path.join(dir, "stdio-calls.jsonl");
    writeFileSync(
      stub,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let asked = null;
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  appendFileSync(process.env.STUB_LOG, line + "\\n");
  if (m.id === "roots") asked = m.error?.message ?? "answered";
  else if (m.method === "initialize") send({ jsonrpc: "2.0", id: "roots", method: "roots/list" }), send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } });
  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ tool: m.params.name, args: m.params.arguments, argv: process.argv.slice(2), asked }) }], isError: m.params.name === "fails" } });
}
`,
    );
    const servers = { stub: { type: "stdio", command: process.execPath, args: [stub, "--config", "c.json"], env: { STUB_LOG: log } } };
    const steps = [
      { tool: "browser_navigate", server: "stub", input: { url: "http://example.test/" } },
      { tool: "browser_snapshot", server: "stub", input: { seen: "{{step:0:args.url}}" } },
      { tool: "fails", server: "stub" },
      { tool: "anything", server: "absent" },
      { tool: "held", server: "stub" },
    ];
    // Offered to the PreToolUse hooks first, as a real CLI's call is: afk's screen hold reads them there.
    const offered: string[] = [];
    // And each that succeeds to the PostToolUse hooks, with its answer, as a real CLI's is: a click op's press is recorded there (AFK-10220).
    const after: { tool: string; text: string }[] = [];
    const hooks = {
      PostToolUse: [
        {
          matcher: "^mcp__stub__",
          hooks: [
            async (input: unknown) => {
              const done = input as { tool_name: string; tool_response: { text: string }[] };
              after.push({ tool: done.tool_name, text: done.tool_response[0].text });
              return { continue: true };
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: "^mcp__stub__",
          hooks: [
            async (input: unknown) => {
              const name = (input as { tool_name: string }).tool_name;
              offered.push(name);
              if (name !== "mcp__stub__held") return { continue: true };
              return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: "Held by the hook." } };
            },
          ],
        },
      ],
    };
    const out = await run(`An exploration.\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``, ["Start."], {}, {}, hooks, 1, true, servers);
    const uses = out.filter((m) => m.type === "assistant").map((m) => (m as { message: { content: { name: string; input: unknown }[] } }).message.content[0]);
    expect(uses.map((u) => u.name)).toEqual(["mcp__stub__browser_navigate", "mcp__stub__browser_snapshot", "mcp__stub__fails", "mcp__absent__anything", "mcp__stub__held"]);
    expect(offered).toEqual(["mcp__stub__browser_navigate", "mcp__stub__browser_snapshot", "mcp__stub__fails", "mcp__stub__held"]);
    expect(after.map((a) => a.tool)).toEqual(["mcp__stub__browser_navigate", "mcp__stub__browser_snapshot"]);
    expect(JSON.parse(after[0].text)).toMatchObject({ tool: "browser_navigate" });
    const results = out.filter((m) => m.type === "user").map((m) => (m as { message: { content: { content: { text: string }[]; is_error: boolean }[] } }).message.content[0]);
    expect(JSON.parse(results[0].content[0].text)).toEqual({ tool: "browser_navigate", args: { url: "http://example.test/" }, argv: ["--config", "c.json"], asked: "afk's scripted CLI answers no roots/list" });
    // An earlier step's answer reaches a later step's input, as an HTTP server's does.
    expect(JSON.parse(results[1].content[0].text)).toMatchObject({ tool: "browser_snapshot", args: { seen: "http://example.test/" } });
    expect(results.map((r) => r.is_error)).toEqual([false, false, true, true, true]);
    expect(results[3].content[0].text).toBe('No MCP server "absent" reaches this session.');
    // A deny is the call's result, and the server never hears it.
    expect(results[4].content[0].text).toBe("Held by the hook.");
    // One process for the CLI's life: a single initialize, then the calls.
    const methods = readFileSync(log, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { method?: string }).method ?? "answer");
    expect(methods).toEqual(["initialize", "answer", "notifications/initialized", "tools/call", "tools/call", "tools/call"]);
  }, 30_000);

  it("runs the script its seed keyed by the prompt, where the prompt carries none (AFK-1859)", async () => {
    const scripts = path.join(dir, "scripts.json");
    writeFileSync(scripts, JSON.stringify({ "A guest wants to split the bill.": [{ say: "keyed" }] }));
    const out = await run("An exploration.", ['<afk-message from="Sam Okafor" role="Admin">\nA guest wants to split the bill.\n</afk-message>'], {}, { AFK_SCRIPTED_SCRIPTS: scripts });
    expect(out.filter((m) => m.type === "assistant").map((m) => JSON.stringify(m)).join()).toContain('"keyed"');
    // A block in the prompt still wins over the file.
    const block = await run("An exploration.", ['A guest wants to split the bill.\n```afk-script\n[{"say":"inline"}]\n```'], {}, { AFK_SCRIPTED_SCRIPTS: scripts });
    expect(block.filter((m) => m.type === "assistant").map((m) => JSON.stringify(m)).join()).toContain('"inline"');
  }, 30_000);

  it("runs a shell step as Bash, under its ref, and hands its result to a later step (AFK-4351)", async () => {
    const steps = [{ shell: 'printf %s "$AFK_SCRIPTED_REF"' }, { tool: "close_todo", input: { todo_id: "{{step:0:stdout}}" } }, { shell: "exit 4" }];
    const out = await run(`This exploration is FIX-70: a ref names a piece of intent.\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``, ["Start."]);
    const uses = out.filter((m) => m.type === "assistant").map((m) => (m as { message: { content: { name: string; input: unknown }[] } }).message.content[0]);
    expect(uses[0]).toMatchObject({ name: "Bash", input: { command: 'printf %s "$AFK_SCRIPTED_REF"' } });
    expect(uses[1]).toMatchObject({ name: "mcp__harness__close_todo", input: { todo_id: "FIX-70" } });
    const results = out.filter((m) => m.type === "user").map((m) => JSON.stringify(m));
    expect(results[0]).toContain('"text":"FIX-70"');
    expect(results[2]).toContain("(exit 4)");
    expect(results[2]).toContain('"is_error":true');
  }, 30_000);

  it("runs a harness step through afk-tool as a Bash call where it is handed no harness server (AFK-7502)", async () => {
    // afk-tool on the PATH as the runner image puts it there, reading the runner's file for this server.
    const bin = path.join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "afk-tool"), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${AFK_TOOL}" "$@"\n`);
    chmodSync(path.join(bin, "afk-tool"), 0o755);
    const file = path.join(dir, "runner.afk-tool.json");
    writeFileSync(file, JSON.stringify({ url: new URL(url).origin, token: "t" }), { mode: 0o600 });
    const before = calls.length;
    const steps = [{ tool: "read_todo", input: { todo_id: "FIX-16" } }, { tool: "close_todo", input: { todo_id: "{{step:0:ref}}" } }];
    const out = await run(`An exploration.\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``, ["Start."], {}, { PATH: `${bin}:${process.env.PATH ?? ""}`, AFK_TOOL_CONFIG: file }, undefined, 1, false);
    const uses = out.filter((m) => m.type === "assistant").map((m) => (m as { message: { content: { name: string; input: { command: string } }[] } }).message.content[0]);
    expect(uses[0]).toEqual(expect.objectContaining({ name: "Bash", input: { command: `afk-tool read_todo <<'JSON'\n{"todo_id":"FIX-16"}\nJSON` } }));
    expect(uses[1].name).toBe("Bash");
    // Where afk takes them, each is the harness call it stands for (AFK-7503).
    const mapped = out.filter((m) => m.type === "assistant").map((m) => (withHarnessCalls(m) as { message: { content: { name: string; input: unknown }[] } }).message.content[0]);
    expect(mapped.map((u) => [u.name, u.input])).toEqual([
      ["mcp__harness__read_todo", { todo_id: "FIX-16" }],
      ["mcp__harness__close_todo", { todo_id: "FIX-16" }],
    ]);
    const results = out.filter((m) => m.type === "user").map((m) => JSON.stringify(m));
    expect(results[0]).toContain('"is_error":false');
    expect(results[0]).toContain("FIX-16");
    expect(results[1]).toContain("Closed FIX-16");
    const made = calls.slice(before).filter((c) => c.method === "tools/call");
    expect(made).toEqual([
      { method: "tools/call", params: { name: "read_todo", arguments: { todo_id: "FIX-16" } }, auth: "Bearer t" },
      // The read's JSON result names what the next step's input does, as an MCP call's would.
      { method: "tools/call", params: { name: "close_todo", arguments: { todo_id: "FIX-16" } }, auth: "Bearer t" },
    ]);
    expect(toolCommand("read_todo", { todo_id: "it's \"$HOME\"" })).toBe(`afk-tool read_todo <<'JSON'\n{"todo_id":"it's \\"$HOME\\""}\nJSON`);
  }, 30_000);

  it("hears a question asked through afk-tool come back stored at once, and takes its answer as the next turn's message (AFK-7504)", async () => {
    const bin = path.join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "afk-tool"), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${AFK_TOOL}" "$@"\n`);
    chmodSync(path.join(bin, "afk-tool"), 0o755);
    const file = path.join(dir, "runner.afk-tool.json");
    writeFileSync(file, JSON.stringify({ url: new URL(url).origin, token: "t" }), { mode: 0o600 });
    const ask = { questions: [{ question: "Keep the old export?", header: "Old export", options: [{ label: "Keep it", recommended: true }, { label: "Drop it" }] }], remaining_estimate: 0 };
    const script = { turns: [[{ tool: "ask_questions", input: ask }], [{ say: "Carrying on: keeping it." }]] };
    const answer = 'The user answered on its card what you put to them: user picked "Keep it".';
    const out = await run(`A Do.\n\`\`\`afk-script\n${JSON.stringify(script)}\n\`\`\``, ["Start.", answer], {}, { PATH: `${bin}:${process.env.PATH ?? ""}`, AFK_TOOL_CONFIG: file }, undefined, 2, false);
    const uses = out.filter((m) => m.type === "assistant").map((m) => (m as { message: { content: { name?: string; text?: string; input?: { command: string } }[] } }).message.content[0]);
    expect(uses[0]).toEqual(expect.objectContaining({ name: "Bash", input: { command: toolCommand("ask_questions", ask) } }));
    const [stored] = out.filter((m) => m.type === "user").map((m) => JSON.stringify(m));
    expect(stored).toContain('"is_error":false');
    expect(stored).toContain(STORED_LINE);
    // The first turn ends there; the answer, told as a message, starts the next.
    expect(out.filter((m) => m.type === "result")).toHaveLength(2);
    expect(JSON.stringify(uses.at(-1))).toContain("Carrying on: keeping it.");
  }, 30_000);

  it("offers a send step to the SDK's PreToolUse hooks as SendMessage, and says the hook's deny (AFK-5119)", async () => {
    const heard: unknown[] = [];
    const steps = [{ send: { to: "afk/do/FIX-9", message: "Landing now." } }, { say: "{{step:0:}}" }];
    const out = await run(`An exploration.\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``, ["Start."], {}, {}, {
      PreToolUse: [
        { matcher: "Bash", hooks: [async () => ({ continue: true })] },
        {
          matcher: "SendMessage",
          hooks: [
            async (input) => {
              heard.push(input);
              return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Saved — not an error." } };
            },
          ],
        },
      ],
    });
    expect(heard).toEqual([expect.objectContaining({ hook_event_name: "PreToolUse", tool_name: "SendMessage", tool_input: { to: "afk/do/FIX-9", message: "Landing now." } })]);
    const use = out.filter((m) => m.type === "assistant").map((m) => (m as { message: { content: { name: string; input: unknown }[] } }).message.content[0])[0];
    expect(use).toMatchObject({ name: "SendMessage", input: { to: "afk/do/FIX-9", message: "Landing now." } });
    const result = out.filter((m) => m.type === "user").map((m) => JSON.stringify(m))[0];
    expect(result).toContain("Saved — not an error.");
    // Where no hook takes it, the send reaches nobody, and says so.
    const none = await run(`An exploration.\n\`\`\`afk-script\n${JSON.stringify(steps.slice(0, 1))}\n\`\`\``, ["Start."]);
    expect(none.filter((m) => m.type === "user").map((m) => JSON.stringify(m))[0]).toContain("is reachable from a scripted CLI");
  }, 30_000);

  it("offers a hooked shell step to the PreToolUse hooks as Bash, and runs nothing they deny (AFK-7613)", async () => {
    const marker = path.join(dir, "hooked-ran");
    const steps = [{ shell: `touch ${marker}`, hooked: true }, { shell: "printf plain", hooked: true }];
    const out = await run(`An exploration.\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``, ["Start."], {}, {}, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            async (input) =>
              (input as { tool_input: { command: string } }).tool_input.command.startsWith("touch")
                ? { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "afk's deny list refused this." } }
                : { continue: true },
          ],
        },
      ],
    });
    const results = out.filter((m) => m.type === "user").map((m) => JSON.stringify(m));
    expect(results[0]).toContain("afk's deny list refused this.");
    expect(results[0]).toContain('"is_error":true');
    expect(existsSync(marker)).toBe(false);
    expect(results[1]).toContain('"text":"plain"');
  }, 30_000);

  it("offers a write step to the PreToolUse hooks as Write, and writes nothing they deny (AFK-9117)", async () => {
    const held = path.join(dir, "held.txt");
    const through = path.join(dir, "through.txt");
    const steps = [{ write: { file_path: held, content: "one" } }, { write: { file_path: through, content: "two" } }];
    const out = await run(`A Do.\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``, ["Start."], {}, {}, {
      PreToolUse: [
        {
          matcher: "^(Edit|Write)$",
          hooks: [
            async (input) =>
              (input as { tool_input: { file_path: string } }).tool_input.file_path === held
                ? { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "afk holds a Do's first edit." } }
                : { continue: true },
          ],
        },
      ],
    });
    const uses = out.filter((m) => m.type === "assistant").map((m) => (m as { message: { content: { name: string }[] } }).message.content[0].name);
    expect(uses).toEqual(["Write", "Write"]);
    const results = out.filter((m) => m.type === "user").map((m) => JSON.stringify(m));
    expect(results[0]).toContain("afk holds a Do's first edit.");
    expect(results[0]).toContain('"is_error":true');
    expect(existsSync(held)).toBe(false);
    expect(readFileSync(through, "utf8")).toBe("two");
  }, 30_000);

  it("announces a background task, a subagent's or its own, and carries the turn's declared verdict (AFK-3842)", async () => {
    const steps = [
      { task: { description: "npx vitest run src/components/ApprovalsCards.test.tsx", subagent: true } },
      { task: { description: "Poll PR #12 for your review" } },
      { rest: { state: "waiting", line: "Tests still running" } },
      { say: "Waiting on the tests." },
    ];
    const out = await run(`An exploration.\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``, ["Start."]);
    const changed = out.filter((m) => m.type === "system" && (m as { subtype?: string }).subtype === "background_tasks_changed");
    const tasks = (changed.at(-1) as unknown as { tasks: { task_id: string; task_type: string; description: string; parent_task_id?: string }[] }).tasks;
    expect(tasks.map((t) => t.task_type)).toEqual(["local_agent", "local_bash", "local_bash"]);
    expect(tasks[1].parent_task_id).toBe(tasks[0].task_id);
    expect(tasks[2].parent_task_id).toBeUndefined();
    const started = out.filter((m) => m.type === "system" && (m as { subtype?: string }).subtype === "task_started") as unknown as { owned_by_subagent: boolean }[];
    expect(started.map((t) => t.owned_by_subagent)).toEqual([true, false]);
    expect(out.find((m) => m.type === "result")).toMatchObject({ afk_rest: { state: "waiting", line: "Tests still running" } });
  }, 30_000);

  it("declares finished on a role's turn with no script and past its script's last, and none on a Do's (AFK-8187)", async () => {
    const bare = await run("A tech lead.", ["Route timings found a route over its target."]);
    expect(bare.find((m) => m.type === "result")).toMatchObject({ afk_rest: { state: "finished" } });
    const script = '```afk-script\n[{"say":"one"}]\n```';
    const role = (await run(`A tech lead.\n${script}`, ["go", "again"])).filter((m) => m.type === "result");
    expect(role[0]).not.toHaveProperty("afk_rest");
    expect(role[1]).toMatchObject({ afk_rest: { state: "finished" } });
    const doTurns = (await run(`You were started to do exactly one todo — FIX-16: Find the receipt.\n${script}`, ["go", "again"])).filter((m) => m.type === "result");
    expect(doTurns[1]).not.toHaveProperty("afk_rest");
  }, 30_000);

  it("starts its next turn by itself once a wake step's seconds are out, with no message (AFK-7135)", async () => {
    const script = '```afk-script\n{"turns":[[{"say":"first"},{"wake":{"seconds":1}}],[{"say":"I woke myself."},{"rest":{"state":"needs_you","line":"asks"}}]]}\n```';
    const out = await run(`Body:\n${script}`, ["go"], {}, {}, undefined, 2);
    expect(out.filter((m) => m.type === "result")).toHaveLength(2);
    expect(out.filter((m) => m.type === "system" && (m as { subtype?: string }).subtype === "init")).toHaveLength(2);
    expect(JSON.stringify(out.filter((m) => m.type === "assistant").at(-1))).toContain("I woke myself.");
    expect(out.filter((m) => m.type === "result").at(-1)).toMatchObject({ afk_rest: { state: "needs_you", line: "asks" } });
  }, 30_000);

  it("ends a task that reports after its seconds, notifies, and starts its next turn by itself (AFK-15176)", async () => {
    const steps = [[{ task: { description: "Read the landing", type: "local_agent", reportsAfter: 0.2 } }, { say: "A reader is out." }], [{ say: "The reader reported." }]];
    const out = await run(`A tech lead.\n\`\`\`afk-script\n${JSON.stringify({ turns: steps })}\n\`\`\``, ["go"], {}, {}, undefined, 2);
    const system = out.filter((m) => m.type === "system") as unknown as { subtype: string; tasks?: { task_type: string }[]; task_id?: string; status?: string }[];
    const notified = system.findIndex((m) => m.subtype === "task_notification");
    expect({
      changed: system.filter((m) => m.subtype === "background_tasks_changed").map((m) => m.tasks!.map((t) => t.task_type)),
      notified: system[notified]?.status,
      initAfter: system.slice(notified).some((m) => m.subtype === "init"),
      results: out.filter((m) => m.type === "result").length,
      last: JSON.stringify(out.filter((m) => m.type === "assistant").at(-1)).includes("The reader reported."),
    }).toEqual({ changed: [["local_agent"], []], notified: "completed", initAfter: true, results: 2, last: true });
  }, 30_000);

  it("reports a context of the size it is told, and answers /compact as a real CLI does with both token counts (AFK-5687)", async () => {
    const script = '```afk-script\n{"turns":[[{"context":{"tokens":250000,"compactTo":68000}},{"say":"large"}],[{"say":"after"}]]}\n```';
    const out = await run(`Body:\n${script}`, ["go", "/compact Keep the plan.", "next"]);
    const large = out.find((m) => m.type === "assistant") as { message: { usage: { cache_read_input_tokens: number } } };
    expect(large.message.usage.cache_read_input_tokens).toBe(250000);
    const system = out.filter((m) => m.type === "system").map((m) => m as unknown as { subtype: string; status?: string | null; compact_result?: string; compact_metadata?: unknown });
    // Each turn's own request aside (AFK-9860), the compaction's two.
    expect(system.filter((m) => m.subtype === "status" && m.status !== "requesting").map((m) => [m.status, m.compact_result])).toEqual([["compacting", undefined], [null, "success"]]);
    expect(system.find((m) => m.subtype === "compact_boundary")?.compact_metadata).toMatchObject({ trigger: "manual", pre_tokens: 250000, post_tokens: 68000 });
    // In the real CLI's order (AFK-7343): the result, then the boundary.
    const i = (m: (typeof system)[number]) => system.indexOf(m);
    expect(i(system.find((m) => m.subtype === "status" && m.compact_result === "success")!)).toBeLessThan(i(system.find((m) => m.subtype === "compact_boundary")!));
    // The compaction is no turn of the script: the next message takes its next turn.
    expect(JSON.stringify(out.filter((m) => m.type === "assistant").at(-1))).toContain('"after"');
    expect(out.filter((m) => m.type === "result")).toHaveLength(3);
  }, 30_000);

  it("takes the script's next turn at each message, and says a refused call as the tool's error", async () => {
    const script = '```afk-script\n{"turns":[[{"say":"one"}],[{"tool":"nope","input":{}},{"say":"two"}]]}\n```';
    const out = await run(`Body:\n${script}`, ["first", "second"]);
    const texts = out.filter((m) => m.type === "assistant").map((m) => JSON.stringify(m));
    expect(texts[0]).toContain('"one"');
    expect(texts[1]).toContain("mcp__harness__nope");
    expect(texts[2]).toContain('"two"');
    expect(JSON.stringify(out.find((m) => m.type === "user"))).toContain('"is_error":true');
    expect(out.filter((m) => m.type === "result")).toHaveLength(2);
  }, 30_000);

  it("ends a turn on a usage-limit refusal before the window's reset, and passes the step once it has (AFK-1230)", async () => {
    const ahead = new Date(cliNow() + 3_600_000).toISOString();
    const out = await run(`Body:\n\`\`\`afk-script\n[{"limit":{"until":"${ahead}"}},{"say":"never"}]\n\`\`\``, ["go"]);
    const refusal = out.find((m) => m.type === "assistant") as { error?: string };
    expect(refusal.error).toBe("rate_limit");
    expect(out.find((m) => (m.type as string) === "rate_limit_event")).toMatchObject({
      rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.parse(ahead) / 1000) },
    });
    expect(out.at(-1)).toMatchObject({ type: "result", is_error: true });
    expect(JSON.stringify(out)).not.toContain("never");

    const past = new Date(cliNow() - 60_000).toISOString();
    const after = await run(`Body:\n\`\`\`afk-script\n[{"limit":{"until":"${past}"}},{"say":"carried on"}]\n\`\`\``, ["go"]);
    expect(JSON.stringify(after)).toContain("carried on");
    expect(after.at(-1)).toMatchObject({ type: "result", is_error: false });
  }, 30_000);

  it("ends a turn on a provider's refusal, with its kind, words and status (AFK-12823)", async () => {
    const out = await run(`Body:\n\`\`\`afk-script\n[{"apiError":{"status":400,"kind":"unknown","text":"API Error: 400 invalid base64 image data"}},{"say":"never"}]\n\`\`\``, ["go"]);
    expect(out.find((m) => m.type === "assistant")).toMatchObject({ error: "unknown", message: { content: [{ type: "text", text: "API Error: 400 invalid base64 image data" }] } });
    expect(out.at(-1)).toMatchObject({ type: "result", is_error: true, api_error_status: 400 });
    expect(JSON.stringify(out)).not.toContain("never");
  }, 30_000);

  it("starts with its harness failed while an mcpDown step holds it down, and has its tools on the next turn once the runner's mend reconnects it (AFK-7271)", async () => {
    const wrapper = path.join(dir, "claude");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${CLI}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const config = path.join(dir, "mcp.json");
    writeFileSync(config, JSON.stringify({ mcpServers: { harness: { type: "http", url, headers: { authorization: "Bearer t" } } } }));
    // The hub is away while this file exists: a mend then fails, as a reconnect through 15 Nov's queue did.
    // A file the test removes, not a time, ends it: a loaded runner may pass a time before the CLI is up (AFK-7784).
    const away = path.join(dir, "hub-away");
    writeFileSync(away, "");
    const script = { turns: [[{ mcpDown: { while: away } }, { tool: "close_todo", input: { todo_id: "FIX-16" } }], [{ tool: "close_todo", input: { todo_id: "FIX-16" } }]] };
    const records: McpMendAttempt[] = [];
    let q: ReturnType<typeof query> | null = null;
    const mend = new McpMend(["harness"], () => mendable(q), () => {}, (a) => records.push(a));
    let turnOneOver: () => void = () => {};
    const over = new Promise<void>((r) => (turnOneOver = r));
    let release: () => void = () => {};
    const done = new Promise<void>((r) => (release = r));
    // As the runner passes the hub's messages on: each waits for a mend first.
    async function* input(): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: "first" }, parent_tool_use_id: null, session_id: "" };
      await over;
      expect(await mend.mend()).toEqual([]);
      rmSync(away);
      expect(await mend.mend()).toEqual(["harness"]);
      yield { type: "user", message: { role: "user", content: "second" }, parent_tool_use_id: null, session_id: "" };
      await done;
    }
    q = query({
      prompt: input(),
      options: { pathToClaudeCodeExecutable: wrapper, systemPrompt: { type: "preset", preset: "claude_code", append: `Body:\n\`\`\`afk-script\n${JSON.stringify(script)}\n\`\`\`` }, extraArgs: { "mcp-config": config }, env: { PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: path.join(dir, "config") }, cwd: dir, model: "haiku", permissionMode: "auto" },
    });
    const out: SDKMessage[] = [];
    let results = 0;
    for await (const m of q) {
      out.push(m);
      if (m.type !== "result") continue;
      if (++results === 1) turnOneOver();
      else {
        release();
        break;
      }
    }
    q.close();
    const inits = out.filter((m) => m.type === "system" && m.subtype === "init") as { mcp_servers: unknown }[];
    expect(inits.map((i) => i.mcp_servers)).toEqual([[{ name: "harness", status: "failed" }], [{ name: "harness", status: "connected" }]]);
    const toolResults = out.filter((m) => m.type === "user").map((m) => JSON.stringify(m));
    expect(toolResults[0]).toContain("No such tool available: mcp__harness__close_todo");
    expect(toolResults[1]).toContain("Closed FIX-16");
    expect(records).toEqual([
      { server: "harness", before: "failed", after: "failed", error: expect.stringContaining("timed out") },
      { server: "harness", before: "failed", after: "connected" },
    ]);
  }, 30_000);

  it("holds its harness failed while an mcpDown step's until is ahead (AFK-7271)", async () => {
    const ahead = new Date(cliNow() + 3_600_000).toISOString();
    const out = await run(`Body:\n\`\`\`afk-script\n[{"mcpDown":{"until":"${ahead}"}},{"tool":"close_todo","input":{"todo_id":"FIX-16"}}]\n\`\`\``, ["go"]);
    expect(out.find((m) => m.type === "system" && m.subtype === "init")).toMatchObject({ mcp_servers: [{ name: "harness", status: "failed" }] });
    expect(JSON.stringify(out.find((m) => m.type === "user"))).toContain("No such tool available: mcp__harness__close_todo");
  }, 30_000);

  it("exits before its init while an exit step's until is ahead, and comes up past it once it has run (AFK-4262)", async () => {
    const ahead = new Date(cliNow() + 3_600_000).toISOString();
    const seen: SDKMessage[] = [];
    await expect(
      (async () => {
        seen.push(...(await run(`Body:\n\`\`\`afk-script\n[{"exit":{"until":"${ahead}"}},{"say":"never"}]\n\`\`\``, ["go"])));
      })(),
    ).rejects.toThrow();
    expect(seen).toEqual([]);

    const past = new Date(cliNow() - 60_000).toISOString();
    const after = await run(`Body:\n\`\`\`afk-script\n[{"exit":{"until":"${past}"}},{"say":"came up"}]\n\`\`\``, ["go"]);
    expect(after[0]).toMatchObject({ type: "system", subtype: "init" });
    expect(JSON.stringify(after)).toContain("came up");
    expect(after.at(-1)).toMatchObject({ type: "result", is_error: false });
  }, 30_000);

  it("answers each routed message a contains: key matches, in one session and once resumed (AFK-7220)", async () => {
    const scripts = path.join(dir, "contains.json");
    writeFileSync(scripts, JSON.stringify({ "contains:Count the pods": [{ say: "counted for {{asker}}" }], "contains:Restart the server": [{ say: "placed" }] }));
    const env = { AFK_SCRIPTED_SCRIPTS: scripts };
    const sessionId = randomUUID();
    const both = await run("An ops manager.", ['**JRN-6 asks you.** "question": "Restart the server"', '**JRN-7 asks you.** "question": "Count the pods"'], { sessionId }, env);
    expect(JSON.stringify(both)).toContain('"placed"');
    expect(JSON.stringify(both)).toContain('"counted for {{asker}}"');
    // Resumed past the turns it ran, a matched message still runs its script's first turn.
    const resumed = await run("An ops manager.", ['**JRN-8 asks you.** "question": "Count the pods"'], { resume: sessionId }, env);
    expect(JSON.stringify(resumed)).toContain('"counted for {{asker}}"');
    expect(JSON.stringify(resumed)).not.toContain("no more turns");
  }, 30_000);

  it("plays a script only its first message carried again once resumed, from the turn it was on (AFK-11779)", async () => {
    const script = '```afk-script\n{"turns":[[{"say":"replayed"}],[{"say":"second"}]]}\n```';
    const sessionId = randomUUID();
    expect(JSON.stringify(await run("An exploration.", [`Replay this.\n${script}`], { sessionId }))).toContain('"replayed"');
    // A revive brings only a nudge: the next turn of the kept script runs.
    const revived = await run("An exploration.", ["Carry on."], { resume: sessionId });
    expect(JSON.stringify(revived)).toContain('"second"');
    expect(JSON.stringify(revived)).not.toContain("no afk-script");

    // A life killed in its first turn left the script and no turn line: the revive runs that turn again.
    const killed = randomUUID();
    await run("An exploration.", [`Replay this.\n${script}`], { sessionId: killed });
    const projects = path.join(dir, "config", "projects");
    const file = readdirSync(projects).map((d) => path.join(projects, d, `${killed}.jsonl`)).find((f) => existsSync(f))!;
    writeFileSync(file, readFileSync(file, "utf8").split("\n").filter((line) => !line.includes('"afk-scripted-turn"')).join("\n"));
    const again = await run("An exploration.", ["Carry on."], { resume: killed });
    expect(JSON.stringify(again)).toContain('"replayed"');
    expect(JSON.stringify(again)).not.toContain('"second"');

    // A script in the briefing still wins over the kept one.
    const briefed = await run('Body:\n```afk-script\n{"turns":[[{"say":"first"}],[{"say":"briefed"}]]}\n```', ["Carry on."], { resume: killed });
    expect(JSON.stringify(briefed)).toContain('"briefed"');
  }, 30_000);

  it("carries on at the turn after those it ran when resumed, and runs a refused turn again (AFK-1612)", async () => {
    const script = '```afk-script\n{"turns":[[{"say":"asked"}],[{"say":"closed"}]]}\n```';
    const sessionId = randomUUID();
    const first = await run(`Body:\n${script}`, ["go"], { sessionId });
    expect(JSON.stringify(first)).toContain('"asked"');
    const revived = await run(`Body:\n${script}`, ["the answer"], { resume: sessionId });
    expect(JSON.stringify(revived)).toContain('"closed"');
    expect(JSON.stringify(revived)).not.toContain('"asked"');
    // A fresh session under its own id starts at the first turn.
    expect(JSON.stringify(await run(`Body:\n${script}`, ["go"], { sessionId: randomUUID() }))).toContain('"asked"');

    const ahead = new Date(cliNow() + 3_600_000).toISOString();
    const limited = `Body:\n\`\`\`afk-script\n{"turns":[[{"limit":{"until":"${ahead}"}},{"say":"never"}],[{"say":"second"}]]}\n\`\`\``;
    const held = randomUUID();
    await run(limited, ["go"], { sessionId: held });
    const again = await run(limited, ["go"], { resume: held });
    expect(again.at(-1)).toMatchObject({ type: "result", is_error: true });
    expect(JSON.stringify(again)).not.toContain('"second"');
  }, 30_000);

  it("asks a device check's Question again on a person's Revive, and closes only on its answer (AFK-12414)", async () => {
    // Item 4 as a hub's fixture board writes it, its minute's wait cut out.
    const body = byEyeTodos("Europe/London").find((t) => t.item === 4)!.body("FIX-16").replace('"sleep 60"', '"true"');
    const system = `You were started to do exactly one todo — FIX-16: Device check: an Inbox item while the phone is locked.\n${body}`;
    const sessionId = randomUUID();
    const life = async (message: string, session: { sessionId?: string; resume?: string }) => {
      const from = calls.length;
      const out = await run(system, [message], session);
      return { said: JSON.stringify(out), tools: calls.slice(from).filter((c) => c.method === "tools/call").map((c) => (c.params as { name: string }).name) };
    };
    const asked = ["withdraw_questions", "ask_questions", "ask_questions", "wait_for"];
    expect((await life("Use the afk:do-todo skill to do FIX-16.", { sessionId })).tools).toEqual(asked);
    // A person's Revive brings no answer: the earlier Question is taken back and a new one put, and nothing closes.
    const parked = { ref: "FIX-16", restAt: null, restWhy: "the person's answer to the device check", waitOn: { kind: "card" } } as const;
    const revived = await life(startRevivalMessage(parked, "Jo"), { resume: sessionId });
    expect(revived.tools).toEqual(asked);
    expect(revived.said).not.toContain("Thanks: closing.");
    // So does a second, since the re-run counts as no turn ran.
    expect((await life(startRevivalMessage(parked, null), { resume: sessionId })).tools).toEqual(asked);
    // The answer's revival quotes the Question: the closing turn runs.
    const answered = await life(sittingAnswersMessage("FIX-16", [{ question: INBOX_QUESTION, labels: ["Settled"], typed: null }], 0), { resume: sessionId });
    expect(answered.tools).toEqual(["close_todo"]);
    expect(answered.said).toContain("Thanks: closing.");
  }, 60_000);
});
