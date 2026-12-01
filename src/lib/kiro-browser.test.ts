import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserHost, serveBrowser } from "./browser-host";
import { standInBrowser } from "./browser-host.fixture";
import { kiroQuery, kiroSteering, type EngineProcess, type KiroOptions } from "./kiro-engine";
import { kiroBrowserNote, type KiroBrowser } from "./kiro-tools";

/*
 * A Kiro session's browser where its runner hosts it (AFK-10252), driven end
 * to end against the scripted ACP agent, which stands in for kiro-cli, and a
 * stand-in Playwright MCP server behind a real `BrowserHost`, served on a
 * loopback as the runner serves it. Under an org whose MCP registry names
 * none of afk's servers, the agent drops every server it is handed, so the
 * browser answers only by the route afk's own tools take there: afk-tool.
 */

const AGENT = path.resolve(import.meta.dirname, "../../runner/kiro-scripted.mjs");
const AFK_TOOL = path.resolve(import.meta.dirname, "../../runner/afk-tool.mjs");
const dirs: string[] = [];
const closing: (() => void)[] = [];
afterEach(() => {
  for (const c of closing.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A session's place, its afk-tool on its PATH, and a loopback serving the hosted browser as the runner's does. */
/** A stand-in Playwright MCP server, in a directory of its own. */
function standIn() {
  const d = mkdtempSync(path.join(tmpdir(), "stand-in-"));
  dirs.push(d);
  return { command: process.execPath, args: [standInBrowser(d)] };
}

async function place(server: { command: string; args?: string[] }, served: boolean) {
  const root = mkdtempSync(path.join(tmpdir(), "kiro-browser-"));
  dirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  const bin = path.join(root, "bin");
  for (const d of [home, cwd, bin]) mkdirSync(d);
  writeFileSync(path.join(bin, "afk-tool"), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${AFK_TOOL}" "$@"\n`, { mode: 0o755 });
  const host = new BrowserHost({ server, cwd, env: { PATH: process.env.PATH ?? "" } });
  const state = await host.start();
  const heard: string[] = [];
  const loopback = http.createServer((req, res) => {
    heard.push(req.url ?? "");
    if (req.url === "/mcp/playwright") return void serveBrowser(host, req, res, 50);
    // afk's own tools, as the hub would list them: one.
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "read_todo", description: "Read one todo.", inputSchema: { type: "object" } }] } }));
  });
  await new Promise<void>((r) => loopback.listen(0, "127.0.0.1", r));
  closing.push(() => {
    loopback.close();
    host.close();
  });
  const url = `http://127.0.0.1:${(loopback.address() as AddressInfo).port}`;
  const file = path.join(root, "runner.afk-tool.json");
  writeFileSync(file, JSON.stringify({ url, token: "t", ...(served && state.up ? { browser: true } : {}) }), { mode: 0o600 });
  return { root, home, cwd, bin, file, url, state, heard };
}

const scripted = (env: Record<string, string>) => (_command: string, args: string[], o: { cwd: string; env: Record<string, string> }) =>
  spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, ...args], { cwd: o.cwd, env: { ...o.env, ...env } as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;

type Msg = Record<string, unknown>;

/** One turn of a script, run to its end: every message. */
async function drive(options: KiroOptions, browser: KiroBrowser | undefined, env: Record<string, string> = {}) {
  let done = false;
  const prompt = {
    [Symbol.asyncIterator]: () => ({
      next: () => (done ? Promise.resolve({ value: undefined, done: true }) : ((done = true), Promise.resolve({ value: { type: "user", message: { role: "user", content: "go" } }, done: false }))),
    }),
  };
  const q = kiroQuery({ prompt, options, browser, engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: 0.04 }, spawn: scripted(env) });
  const messages: Msg[] = [];
  for await (const m of q) messages.push(m as Msg);
  return messages;
}

const script = (steps: unknown[]) => `Your briefing.\n\n\`\`\`afk-script\n${JSON.stringify({ turns: [steps] })}\n\`\`\`\n`;
const of = (messages: Msg[], type: string) => messages.filter((m) => m.type === type);
const firstBlock = (m: Msg) => ((m.message as Msg).content as Msg[])[0];

/** What each session/new the agent took carried as steering, from its store. */
function openedSteering(home: string): { name: string; content: string }[][] {
  const out: { name: string; content: string }[][] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "opened.jsonl") for (const line of readFileSync(p, "utf8").split("\n").filter(Boolean)) out.push(JSON.parse(line).steering);
    }
  };
  if (existsSync(home)) walk(home);
  return out;
}

const BROWSING = [
  { tool: "browser_navigate", server: "playwright", input: { url: "https://app.localhost" } },
  { tool: "browser_snapshot", server: "playwright", input: { filename: "snap.md" } },
  { tool: "browser_take_screenshot", server: "playwright", input: {} },
];

describe("a Kiro session's browser under an org that allows MCP only from its registry (AFK-10252)", () => {
  it("answers browser_navigate, browser_snapshot and browser_take_screenshot through afk-tool, read as the Playwright calls they are", async () => {
    const p = await place(standIn(), true);
    expect(p.state).toEqual({ up: true });
    const options: KiroOptions = {
      cwd: p.cwd,
      env: { HOME: p.home, PATH: `${p.bin}:${process.env.PATH ?? ""}`, AFK_TOOL_CONFIG: p.file, AFK_SCRATCH: p.root },
      // Every server a by-command session is handed, which the registry drops anyway: none.
      mcpServers: {},
      systemPrompt: script(BROWSING),
      canUseTool: async () => ({ behavior: "allow" }),
    };
    const messages = await drive(options, { how: "command" }, { AFK_SCRIPTED_ACP_MCP: "registry" });
    const calls = of(messages, "assistant").map(firstBlock);
    expect(calls.map((b) => [b.name, b.via])).toEqual([
      ["mcp__playwright__browser_navigate", "afk-tool"],
      ["mcp__playwright__browser_snapshot", "afk-tool"],
      ["mcp__playwright__browser_take_screenshot", "afk-tool"],
    ]);
    const results = of(messages, "user").map(firstBlock);
    expect(results.map((r) => r.is_error)).toEqual([false, false, false]);
    expect(JSON.stringify(results[0].content)).toContain('\\"url\\":\\"https://app.localhost\\"');
    // The snapshot's filename never reaches the server, so its content comes back.
    expect(JSON.stringify(results[1].content)).toContain('\\"args\\":{}');
    // The screenshot is a file in the session's scratch, named for its read tool to open.
    const shot = JSON.stringify(results[2].content);
    expect(shot).toContain("Took the viewport screenshot");
    const file = /image: (\S+\.png) \(image\/png/.exec(shot)?.[1];
    expect(file && readFileSync(file).subarray(0, 4).toString("hex")).toBe("89504e47");
    expect(p.heard.every((u) => u === "/mcp/playwright")).toBe(true);
    // Its steering said how.
    const [steering] = openedSteering(p.home);
    expect(steering.find((s) => s.name === "afk-browser")?.content).toMatch(/^Your browser's tools are reached with afk-tool too/);
  });

  it("lists the browser's tools after afk's where the runner serves it, and refuses one where it doesn't", async () => {
    const p = await place(standIn(), true);
    const { main } = (await import("../../runner/afk-tool.mjs")) as { main: (argv: string[], io: object) => Promise<number> };
    const list = async () => {
      let out = "";
      await main(["list"], { env: { AFK_TOOL_CONFIG: p.file }, out: (s: string) => (out += s) });
      return out.trim().split("\n").map((l) => l.split("\t")[0]);
    };
    expect(await list()).toEqual(["read_todo", "browser_navigate", "browser_snapshot", "browser_take_screenshot"]);
    writeFileSync(p.file, JSON.stringify({ ...JSON.parse(readFileSync(p.file, "utf8")), browser: false }));
    expect(await list()).toEqual(["read_todo"]);
    await expect(main(["browser_navigate"], { env: { AFK_TOOL_CONFIG: p.file }, stdin: async () => "{}", out: () => {} })).rejects.toThrow(
      "this session's browser isn't served through afk-tool: call its tools as MCP tools where they are listed, and where none are, the session has no browser",
    );
    expect(p.heard.filter((u) => u === "/mcp/playwright")).toHaveLength(1);
  });

  it("is told why where its browser can't start, and its steering offers no browser tool", async () => {
    const p = await place({ command: path.join(tmpdir(), "no-such-playwright-mcp") }, true);
    expect(p.state.up).toBe(false);
    const why = (p.state as { why: string }).why;
    await drive(
      { cwd: p.cwd, env: { HOME: p.home, PATH: process.env.PATH ?? "" }, mcpServers: {}, systemPrompt: script([{ say: "ok" }]), canUseTool: async () => ({ behavior: "allow" }) },
      { how: "none", why },
    );
    const [steering] = openedSteering(p.home);
    const note = steering.find((s) => s.name === "afk-browser")?.content ?? "";
    expect(note).toContain(`This session has no browser: afk could not start it (${why}).`);
    expect(note).toMatch(/no-such-playwright-mcp could not start: spawn .* ENOENT/);
  });
});

describe("the afk-browser steering (AFK-10252)", () => {
  it("tells a by-command session to reach its browser with afk-tool, and a session with none why, in these words", () => {
    expect(kiroBrowserNote({ how: "command" })).toBe(
      [
        "Your browser's tools are reached with afk-tool too, as afk's own are, never as MCP tools:",
        "- `afk-tool list` lists them beside afk's, each named browser_<tool>, and `afk-tool help browser_navigate` gives a tool's arguments.",
        "- Wherever the briefing or a skill names mcp__playwright__<tool>, call afk-tool <tool> with its input as one JSON object in a quoted heredoc:",
        "",
        "    afk-tool browser_navigate <<'JSON'",
        '    {"url": "https://app.localhost"}',
        "    JSON",
        "",
        "- A screenshot comes back as a file whose path afk-tool prints: open it with read_file to see it, and to show it to a person.",
        "- A person may take control of the browser from afk's session screen; your call then waits until they hand it back.",
      ].join("\n"),
    );
    expect(kiroBrowserNote({ how: "none", why: "npx could not start" })).toBe(
      [
        "This session has no browser: afk could not start it (npx could not start).",
        "- No browser tool is served here, mcp__playwright__<tool> and browser_<tool> included, so don't look for one.",
        "- Where the work needs a browser, say so and why, in your answer or on a question card, rather than working round it.",
      ].join("\n"),
    );
    expect(kiroBrowserNote({ how: "mcp" })).toBeNull();
  });

  it("goes after the tool note where the session reaches its browser by command or has none, and not where it is an MCP server", () => {
    const names = (browser?: KiroBrowser) => kiroSteering({ systemPrompt: { append: "The briefing." } }, [], browser).map((s) => s.name);
    expect(names({ how: "command" })).toEqual(["afk-briefing", "afk-tool-names", "afk-browser"]);
    expect(names({ how: "none", why: "x" })).toEqual(["afk-briefing", "afk-tool-names", "afk-browser"]);
    expect(names({ how: "mcp" })).toEqual(["afk-briefing", "afk-tool-names"]);
    expect(names()).toEqual(["afk-briefing", "afk-tool-names"]);
  });
});
