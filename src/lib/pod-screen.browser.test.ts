import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { stillsBrowsers } from "./design-render";
import { PodScreen, podPages } from "./pod-screen";
import { acceptCdpPipe, closeScreen, listScreens, notePodPages, registerScreen, streamScreen, takeControl, type ViewerSocket } from "./screens";

/**
 * A pod's browser shown for real (AFK-963): a headless Chrome stands in for
 * the pod's, a `PodScreen` for its runner, and a websocket server for the
 * hub's side port behind the door, which hands each pipe to `acceptCdpPipe`.
 * The viewer is afk's own `streamScreen`, so frames come from Chrome through
 * the runner's pipe, and the user's typing goes back only once they have
 * control. The cell agent's forwarder and the door are AFK-965's pipe, proved
 * there. Skipped where no browser is installed, as in the lander's container.
 */

const SESSION = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
const TOKEN = "afkrun.test-token";

const runner = vi.hoisted(() => ({ screen: null as null | { pipe: (o: { stream: string; target: string }) => Promise<object> } }));
vi.mock("./runner-link", () => ({
  liveLink: (id: string) =>
    id === SESSION && runner.screen
      ? { pull: true, openScreen: (stream: string, target: string) => runner.screen!.pipe({ stream, target }) }
      : undefined,
}));

const browser = stillsBrowsers().find((p) => !p.includes("Google Chrome.app"));

describe.skipIf(!browser)("a pod's browser, piped through its runner (AFK-963)", () => {
  let chrome: ChildProcess;
  let profile: string;
  let cdpPort: number;
  let hub: Server;
  let pipes = 0;

  beforeAll(async () => {
    profile = mkdtempSync(path.join(os.tmpdir(), "afk-pod-screen-"));
    // Chrome binds port 0 and writes the port it took to DevToolsActivePort in its profile, as ChromeDriver reads it,
    // so no other process can take it first (AFK-10378).
    chrome = spawn(browser!, ["--headless", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--window-size=800,600", "data:text/html,<title>Pod page</title><input id=i autofocus>"], { cwd: profile, stdio: "ignore" });
    const active = path.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 100 && !existsSync(active); i++) await new Promise((r) => setTimeout(r, 100));
    if (!existsSync(active)) throw new Error(`Chrome wrote no ${active} in 10 s`);
    cdpPort = Number(readFileSync(active, "utf8").split("\n")[0]);
    for (let i = 0; i < 100 && !(await podPages(cdpPort))?.some((p) => p.type === "page"); i++) await new Promise((r) => setTimeout(r, 100));

    // The hub's side port, as the door hands it a pod's pipe: `/ws` stripped, the bearer checked.
    hub = createServer();
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    hub.on("upgrade", (req, socket, head) => {
      const m = /^\/ws\/runner\/([0-9a-f-]{36})\/cdp\/([A-Za-z0-9_-]+)$/.exec(req.url ?? "");
      if (!m || req.headers.authorization !== `Bearer ${TOKEN}`) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      wss.handleUpgrade(req, socket, head, (ws) => {
        pipes++;
        acceptCdpPipe(m[1], m[2], ws);
      });
    });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const port = (hub.address() as { port: number }).port;
    runner.screen = new PodScreen(new URL(`http://127.0.0.1:${port}`), SESSION, `Bearer ${TOKEN}`, () => {}, cdpPort);
  }, 20_000);

  afterAll(async () => {
    closeScreen(SESSION);
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise((r) => chrome.once("exit", r));
      chrome.kill();
      await exited;
    }
    hub?.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("lists the pod's pages from its hello, streams one to a viewer, and takes typing only under control", async () => {
    // The runner's hello: what its Chrome lists.
    registerScreen(SESSION, null);
    notePodPages(SESSION, await podPages(cdpPort));
    const screens = await listScreens(SESSION);
    const shown = screens.find((s) => s.kind === "browser");
    expect(shown?.kind).toBe("browser");
    const page = shown!.kind === "browser" ? shown!.pages[0] : undefined;
    expect(page).toBeDefined();

    // A viewer, as the side port's `/screen` channel gives streamScreen one.
    const said: Array<{ type?: string }> = [];
    let frames = 0;
    const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
    let closed = false;
    const viewer: ViewerSocket = {
      send: (data) => {
        if (typeof data === "string") said.push(JSON.parse(data));
        else frames++;
      },
      close: () => {
        if (closed) return;
        closed = true;
        for (const h of handlers.close ?? []) h();
      },
      on: (event: string, listener: (...a: unknown[]) => void) => void (handlers[event] ??= []).push(listener),
    } as ViewerSocket;
    const input = (msg: object) => {
      for (const h of handlers.message ?? []) h(Buffer.from(JSON.stringify(msg)), false);
    };

    await streamScreen(SESSION, page!.id, 600, viewer);
    expect(said[0]).toEqual({ type: "ready" });
    expect(pipes).toBe(1);
    for (let i = 0; i < 100 && frames === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(frames).toBeGreaterThan(0);
    expect(said.some((m) => m.type === "frame")).toBe(true);

    // Watching is the default: typing reaches the page only under control.
    input({ t: "text", text: "ignored" });
    takeControl(SESSION);
    input({ t: "text", text: "typed by the user" });
    const value = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${cdpPort}/devtools/page/${page!.id}`);
      await new Promise((r) => ws.once("open", r));
      const reply = new Promise<string>((resolve) => ws.on("message", (raw) => {
        const m = JSON.parse(String(raw)) as { id?: number; result?: { result?: { value?: string } } };
        if (m.id === 1) resolve(m.result?.result?.value ?? "");
      }));
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "document.getElementById('i').value" } }));
      const v = await reply;
      ws.close();
      return v;
    };
    let typed = "";
    for (let i = 0; i < 50 && typed !== "typed by the user"; i++) {
      typed = await value();
      if (typed !== "typed by the user") await new Promise((r) => setTimeout(r, 100));
    }
    expect(typed).toBe("typed by the user");

    // The viewer leaves, and the runner's pipe goes with it.
    viewer.close();
    for (let i = 0; i < 50 && runner.screen && (runner.screen as PodScreen).open() > 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect((runner.screen as PodScreen).open()).toBe(0);
  }, 30_000);

  it("tells a viewer the page is gone where the pod's runner can't open it", async () => {
    notePodPages(SESSION, [{ id: "ABCDEF0123456789ABCDEF0123456789", type: "page", url: "about:blank", title: "Gone" }]);
    const said: Array<{ type?: string }> = [];
    const viewer = { send: (d: string) => said.push(JSON.parse(d)), close: () => {}, on: () => {} } as unknown as ViewerSocket;
    await streamScreen(SESSION, "ABCDEF0123456789ABCDEF0123456789", 600, viewer);
    expect(said).toEqual([{ type: "gone" }]);
  }, 20_000);

  it("closes a pipe nobody is waiting on", () => {
    const closes: number[] = [];
    acceptCdpPipe(SESSION, "AbCd_-0123456789", { close: (code: number) => closes.push(code) } as never);
    expect(closes).toEqual([4404]);
  });
});
