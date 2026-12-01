import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { log } from "./log";
import { PodScreen } from "./pod-screen";
import { closeScreen, registerScreen, streamScreen, takeControl, type ViewerSocket } from "./screens";

/**
 * What a person types or pastes into a session's screen reaches the page
 * alone (AFK-10221, criterion 7): `inputCommand` turns it into the one CDP
 * call, afk's relay on the hub (`streamScreen`) passes it to the page, and
 * a pod's runner (`PodScreen`) joins it through message for message, and
 * none of them logs or keeps it. A fake Chrome stands in for the page's
 * debugging port; the cell agent's runner forwarder pipes the bytes between
 * runner and hub, unread (`forwardUpgrade` in `cell-agent/agent.mts`).
 */

const TYPED = "correct-horse-battery-staple";
const TARGET = "A1B2C3D4E5F60718A1B2C3D4E5F60718";
const SESSION = "4d1e7c61-0f2a-4b8e-9c3d-5a6b7c8d9e0f";

/** Every line anything wrote to a log while `run` ran: afk's log, the console, stdout and stderr. */
async function logged(run: () => Promise<void>): Promise<string> {
  const said: string[] = [];
  const keep = (...args: unknown[]) => void said.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a) ?? String(a))).join(" "));
  const spies = [
    ...(["info", "warn", "error", "debug"] as const).filter((m) => typeof (log as Record<string, unknown>)[m] === "function").map((m) => vi.spyOn(log, m as "info").mockImplementation(keep)),
    ...(["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(keep)),
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (keep(String(chunk)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (keep(String(chunk)), true)),
  ];
  try {
    await run();
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return said.join("\n");
}

/** A page's debugging port: `/json/list` naming one page, and its websocket, which keeps what it is sent. */
async function fakeChrome(): Promise<{ server: Server; port: number; heard: string[] }> {
  const heard: string[] = [];
  const server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ id: TARGET, type: "page", url: "https://stand-in.example.test/stand-in/sign-in", title: "Sign in", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${TARGET}` }]));
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws: WebSocket) => ws.on("message", (m) => heard.push(m.toString())));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as AddressInfo).port, heard };
}

/** A viewer's socket, as the side port hands `streamScreen` one: what it sends in, and what it was sent. */
function viewer() {
  const listeners: Record<string, ((...a: unknown[]) => void)[]> = {};
  const sent: unknown[] = [];
  const socket: ViewerSocket = {
    send: (data) => void sent.push(data),
    close: () => {},
    on: ((event: string, listener: (...a: unknown[]) => void) => void (listeners[event] ??= []).push(listener)) as ViewerSocket["on"],
  };
  return { socket, sent, type: (input: object) => listeners.message?.forEach((l) => l(Buffer.from(JSON.stringify(input)), false)) };
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};

const servers: Server[] = [];
afterEach(() => {
  closeScreen(SESSION);
  for (const s of servers.splice(0)) s.close();
});

describe("what a person types into a session's screen (AFK-10221, criterion 7)", () => {
  it("reaches the page through afk's relay on the hub, and nothing logs it", async () => {
    const chrome = await fakeChrome();
    servers.push(chrome.server);
    registerScreen(SESSION, chrome.port);
    takeControl(SESSION);
    const v = viewer();
    const said = await logged(async () => {
      await streamScreen(SESSION, TARGET, 800, v.socket);
      await until(() => v.sent.some((m) => typeof m === "string" && m.includes('"ready"')));
      v.type({ t: "text", text: TYPED });
      v.type({ t: "key", type: "keyDown", key: "Enter", code: "Enter", text: "\r", keyCode: 13 });
      await until(() => chrome.heard.some((m) => m.includes("dispatchKeyEvent")));
    });
    expect(chrome.heard.filter((m) => m.includes(TYPED)).map((m) => JSON.parse(m).method)).toEqual(["Input.insertText"]);
    expect(said).not.toContain(TYPED);
    expect(JSON.stringify(v.sent)).not.toContain(TYPED);
  });

  it("goes through a pod's runner to the page, message for message, and nothing logs it", async () => {
    const chrome = await fakeChrome();
    servers.push(chrome.server);
    // The hub's side port, as the door hands it a pod's pipe: it sends the person's typing down it.
    const hub = createServer();
    servers.push(hub);
    const wss = new WebSocketServer({ server: hub });
    wss.on("connection", (ws: WebSocket) => ws.send(JSON.stringify({ id: 9, method: "Input.insertText", params: { text: TYPED } })));
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const runnerSaid: string[] = [];
    const screen = new PodScreen(new URL(`http://127.0.0.1:${(hub.address() as AddressInfo).port}`), SESSION, "Bearer afkrun.test", (...a) => void runnerSaid.push(a.join(" ")), chrome.port);
    const said = await logged(async () => {
      expect(await screen.pipe({ stream: "stream-0001", target: TARGET })).toEqual({});
      await until(() => chrome.heard.length > 0);
      screen.closeAll();
    });
    expect(chrome.heard).toEqual([JSON.stringify({ id: 9, method: "Input.insertText", params: { text: TYPED } })]);
    expect(said).not.toContain(TYPED);
    expect(runnerSaid.join("\n")).not.toContain(TYPED);
  });
});
