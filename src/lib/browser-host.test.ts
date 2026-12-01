import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { BrowserHost, hostable, serveBrowser } from "./browser-host";
import { standInBrowser, STAND_IN_PNG } from "./browser-host.fixture";

/*
 * A Kiro session's browser, started by its runner (AFK-10252), against a
 * stand-in Playwright MCP server: a real child over stdio, answering as
 * @playwright/mcp does, and saying back what each call reached it with.
 */

const dir = mkdtempSync(path.join(tmpdir(), "browser-host-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const SERVER = standInBrowser(dir);
const PNG = STAND_IN_PNG;

const hosts: BrowserHost[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.close();
});

function host(env: Record<string, string> = {}, extra: Partial<ConstructorParameters<typeof BrowserHost>[0]> = {}) {
  const h = new BrowserHost({
    server: { command: process.execPath, args: [SERVER], env: { FAKE_SEEN: "from the spec" } },
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", ...env },
    ...extra,
  });
  hosts.push(h);
  return h;
}

const text = (answer: unknown) => JSON.parse(((answer as { result: { content: { text: string }[] } }).result.content[0]).text);

describe("a Kiro session's browser, hosted by its runner (AFK-10252)", () => {
  it("starts the server, answers initialize itself, and passes calls under the caller's id, the filename taken out", async () => {
    const h = host();
    expect(await h.start()).toEqual({ up: true });
    const init = await h.request({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} });
    expect(init).toMatchObject({ id: 7, result: { serverInfo: { name: "Playwright" } } });
    expect(await h.request({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    const listed = await h.request({ jsonrpc: "2.0", id: "a", method: "tools/list" });
    expect((listed as { id: unknown; result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)).toEqual(["browser_navigate", "browser_snapshot", "browser_take_screenshot"]);
    expect(listed).toMatchObject({ id: "a" });
    const snap = await h.request({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "browser_snapshot", arguments: { filename: "/workspace/snap.md" } } });
    expect(snap).toMatchObject({ id: 9 });
    // One handshake whoever asks, the session's cwd, and the spec's env over the CLI's.
    expect(text(snap)).toMatchObject({ name: "browser_snapshot", args: {}, inits: 1, cwd: dir, env: "from the spec" });
    const shot = await h.request({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "browser_take_screenshot", arguments: {} } });
    expect((shot as { result: { content: unknown[] } }).result.content[1]).toEqual({ type: "image", data: PNG, mimeType: "image/png" });
  });

  it("says why where the command can't start, its server dies, or it never answers initialize", async () => {
    const missing = host({}, { server: { command: path.join(dir, "no-such-playwright-mcp") } });
    expect(await missing.start()).toEqual({ up: false, why: expect.stringMatching(/^\/.*no-such-playwright-mcp could not start: spawn .* ENOENT$/) });
    const died = host({ FAKE_MODE: "die" });
    expect(await died.start()).toEqual({ up: false, why: "its server ended with code 3; its last words: chromium: no such file" });
    const mute = host({ FAKE_MODE: "mute" }, { startMs: 300 });
    expect(await mute.start()).toEqual({ up: false, why: expect.stringMatching(/^its server didn't answer initialize: this session's browser didn't answer within 300 ms/) });
    // A call to a browser that isn't up says so, under the caller's id.
    expect(await missing.request({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_navigate", arguments: {} } })).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32603, message: expect.stringContaining("this session's browser isn't running: ") },
    });
  });

  it("answers a call its server ends during, then starts the server again for the next", async () => {
    const h = host();
    await h.start();
    const first = text(await h.request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_navigate", arguments: { url: "https://app.localhost" } } }));
    const ended = await h.request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_exit", arguments: {} } });
    expect(ended).toEqual({ jsonrpc: "2.0", id: 2, error: { code: -32603, message: "this session's browser ended: its server ended with code 1" } });
    const again = text(await h.request({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_navigate", arguments: {} } }));
    expect(again.pid).not.toBe(first.pid);
  });

  it("answers a call that outlasts the server's timeout with an error, and the server keeps serving", async () => {
    const h = host({}, { server: { command: process.execPath, args: [SERVER], timeout: 200 } });
    await h.start();
    expect(await h.request({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "browser_hang", arguments: {} } })).toEqual({
      jsonrpc: "2.0",
      id: 5,
      error: { code: -32603, message: "this session's browser didn't answer within 200 ms" },
    });
    expect(text(await h.request({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "browser_snapshot", arguments: {} } }))).toMatchObject({ name: "browser_snapshot" });
  });

  it("hosts only a stdio command", () => {
    expect(hostable({ type: "stdio", command: "npx", args: ["@playwright/mcp@0.0.83"] })).toBe(true);
    expect(hostable({ command: "/opt/afk/bin/playwright-mcp" })).toBe(true);
    expect(hostable({ type: "http", url: "http://127.0.0.1:1/mcp" })).toBe(false);
    expect(hostable(undefined)).toBe(false);
  });
});

describe("the hosted browser on the runner's loopback (AFK-10252)", () => {
  it("answers a list as JSON, a call as an event stream, and a notification with 202", async () => {
    const h = host();
    await h.start();
    const server = http.createServer((req, res) => void serveBrowser(h, req, res, 50));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/playwright`;
    const post = (body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const listed = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(listed.headers.get("content-type")).toBe("application/json");
      expect(((await listed.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(3);
      const called = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_navigate", arguments: { url: "https://app.localhost" } } });
      expect(called.headers.get("content-type")).toBe("text/event-stream");
      const data = (await called.text()).split("\n").find((l) => l.startsWith("data:"))!;
      expect(text(JSON.parse(data.slice(5)))).toMatchObject({ name: "browser_navigate", args: { url: "https://app.localhost" } });
      expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    } finally {
      server.close();
    }
  });
});
