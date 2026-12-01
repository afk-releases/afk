import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { podPages } from "./pod-screen";

/**
 * A scripted turn driving the session's own browser for real (AFK-10489):
 * the scripted CLI under the Agent SDK, its `playwright` server the
 * `@playwright/mcp` a pod's runner image carries, started on stdio as a
 * pod's `--mcp-config` names it, with a debugging port as the pod's config
 * gives Chromium. The page it opens is listed on that port, which is what a
 * pod's runner reports to the hub for the session's Screens. Skipped where
 * no `@playwright/mcp` or no browser is installed, as in the lander's
 * container; `AFK_PLAYWRIGHT_MCP` names another cli.js, whose browsers
 * `PLAYWRIGHT_BROWSERS_PATH` names.
 */

const CLI = path.resolve(__dirname, "../../runner/claude-scripted.mjs");
// The runner image's pair, whose browsers are the build its @playwright/mcp asks for, unlike the toolchain's.
const MCP = process.env.AFK_PLAYWRIGHT_MCP ?? "/opt/afk/app/node_modules/@playwright/mcp/cli.js";
const BROWSERS = (process.env.AFK_PLAYWRIGHT_MCP && process.env.PLAYWRIGHT_BROWSERS_PATH) || "/opt/afk/ms-playwright";

/** The debugging port the one Chromium profile under `dir` says its browser bound, from the first line of its DevToolsActivePort. */
function cdpPortIn(dir: string): number {
  const [profile, ...more] = readdirSync(dir).filter((f) => existsSync(path.join(dir, f, "DevToolsActivePort")));
  if (!profile || more.length) throw new Error(`not one Chromium profile with a DevToolsActivePort under ${dir}: ${readdirSync(dir).join(", ")}`);
  return Number(readFileSync(path.join(dir, profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
}

describe.skipIf(!existsSync(MCP) || !existsSync(BROWSERS))("a scripted turn in the session's own browser (AFK-10489)", () => {
  let dir: string;
  let site: http.Server;
  let page: string;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "scripted-browser-"));
    site = http.createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<title>Receipt</title><h1>Find the receipt</h1>"));
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    page = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  });

  afterAll(() => {
    site.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("navigates and snapshots through the stdio Playwright server, and the page is listed for Screens", async () => {
    const config = path.join(dir, "playwright-mcp.json");
    // Chromium binds its debugging port itself, where the pod's is POD_CDP_PORT, which this pod's own browser may hold:
    // a port a probe picked and freed is any process's until Chromium binds it (AFK-11448). Chromium writes the port it
    // bound to DevToolsActivePort in its profile, which Playwright makes under the server's TMPDIR, the case's own.
    writeFileSync(config, JSON.stringify({ browser: { browserName: "chromium", launchOptions: { args: ["--remote-debugging-port=0"] } } }));
    const profiles = path.join(dir, "tmp");
    mkdirSync(profiles);
    const playwright = { type: "stdio", command: process.execPath, args: [MCP, "--isolated", "--headless", "--idle-timeout", "0", "--config", config], env: { PLAYWRIGHT_BROWSERS_PATH: BROWSERS, TMPDIR: profiles } };
    const mcp = path.join(dir, "mcp.json");
    writeFileSync(mcp, JSON.stringify({ mcpServers: { playwright } }));
    const wrapper = path.join(dir, "claude");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${CLI}" "$@"\n`);
    chmodSync(wrapper, 0o755);

    const steps = [
      { tool: "browser_navigate", server: "playwright", input: { url: page } },
      { tool: "browser_snapshot", server: "playwright" },
    ];
    const system = `An exploration.\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``;
    let release: () => void = () => {};
    const done = new Promise<void>((r) => (release = r));
    async function* input(): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: "Start." }, parent_tool_use_id: null, session_id: "" };
      await done;
    }
    const q = query({
      prompt: input(),
      options: { pathToClaudeCodeExecutable: wrapper, systemPrompt: { type: "preset", preset: "claude_code", append: system }, extraArgs: { "mcp-config": mcp }, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir, CLAUDE_CONFIG_DIR: path.join(dir, "config") }, cwd: dir, model: "haiku", permissionMode: "auto" },
    });
    const out: SDKMessage[] = [];
    let listed: Awaited<ReturnType<typeof podPages>> = null;
    for await (const m of q) {
      out.push(m);
      if (m.type !== "result") continue;
      // The page as the runner lists it, read while the CLI and its browser are still up: leaving the loop ends them.
      listed = await podPages(cdpPortIn(profiles));
      break;
    }
    release();
    q.close();

    const uses = out.filter((m) => m.type === "assistant").map((m) => (m as { message: { content: { name: string }[] } }).message.content[0].name);
    expect(uses).toEqual(["mcp__playwright__browser_navigate", "mcp__playwright__browser_snapshot"]);
    const results = out.filter((m) => m.type === "user").map((m) => (m as { message: { content: { content: { text: string }[]; is_error: boolean }[] } }).message.content[0]);
    expect(results[0].is_error).toBe(false);
    expect(results[0].content[0].text).toContain(page);
    expect(results[1].is_error).toBe(false);
    expect(results[1].content[0].text).toContain('heading "Find the receipt"');
    expect(listed).toEqual(expect.arrayContaining([expect.objectContaining({ type: "page", url: page, title: "Receipt" })]));
  }, 90_000);
});
