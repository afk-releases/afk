import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { PodShells, podShell, type PodPty } from "./pod-shell";
import { channelFromPath } from "./pty-server";
import {
  acceptShellPipe,
  attachSessionShell,
  closeSessionShell,
  isSessionShell,
  openSessionShell,
  resetSessionShells,
  SESSION_SHELL_NOTE,
  sessionShells,
  setSessionShellDeps,
} from "./session-shells";

const SESSION = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";

/** A pty that echoes what it's sent, prefixed, and says its size; `exit` ends it. */
class FakePty implements PodPty {
  data: ((d: Buffer) => void)[] = [];
  exits: ((e: { exitCode: number; signal?: number }) => void)[] = [];
  sizes: [number, number][] = [];
  killed = false;
  constructor(public file: string, public cwd: string, public env: Record<string, string>) {}
  onData(cb: (d: Buffer) => void) {
    this.data.push(cb);
    setTimeout(() => cb(Buffer.from("$ ")), 5);
  }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void) {
    this.exits.push(cb);
  }
  write(d: string | Buffer) {
    const text = d.toString();
    if (text === "exit\r") {
      for (const cb of this.exits) cb({ exitCode: 7 });
      return;
    }
    for (const cb of this.data) cb(Buffer.from(`echo:${text}`));
  }
  resize(cols: number, rows: number) {
    this.sizes.push([cols, rows]);
  }
  kill() {
    this.killed = true;
  }
}

/** The hub's side port, as far as a pod's shell pipe goes: the token and the session it names, then `acceptShellPipe`. */
function sidePort(): Promise<{ server: Server; url: URL; auths: string[] }> {
  const auths: string[] = [];
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const channel = channelFromPath((req.url ?? "").replace(/^\/ws/, ""));
    auths.push(String(req.headers.authorization));
    if (channel?.kind !== "runner-pty" || req.headers.authorization !== "Bearer tok") {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => acceptShellPipe(channel.sessionId, channel.stream, ws));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), auths })),
  );
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("a person's shell in a cell session's pod (AFK-964)", () => {
  let port: Awaited<ReturnType<typeof sidePort>>;
  let ptys: FakePty[];
  let pod: PodShells;

  beforeEach(async () => {
    resetSessionShells();
    port = await sidePort();
    ptys = [];
    pod = new PodShells(
      port.url,
      SESSION,
      "Bearer tok",
      { cwd: () => "/", env: () => ({ PATH: "/usr/bin", MISE: "1" }) },
      () => {},
      async (file, _args, opts) => {
        const pty = new FakePty(file, opts.cwd, opts.env);
        ptys.push(pty);
        return pty;
      },
    );
    setSessionShellDeps({ link: async (id) => (id === SESSION ? { openShell: (stream, cols, rows) => pod.pipe({ stream, cols, rows }) } : null), waitMs: 2000 });
  });

  afterEach(() => {
    setSessionShellDeps(null);
    pod.closeAll();
    port.server.close();
  });

  it("opens in the session's pod through its runner's pipe, with the session's token and environment", async () => {
    const shell = await openSessionShell("person:ada", SESSION, "AFK-964");
    expect(shell).toMatchObject({ label: "AFK-964", note: SESSION_SHELL_NOTE, cwd: `session:${SESSION}`, exited: null, placed: null, placing: false });
    expect(port.auths).toEqual(["Bearer tok"]);
    expect(ptys).toHaveLength(1);
    expect(ptys[0].env).toMatchObject({ MISE: "1", TERM: "xterm-256color" });
    expect(isSessionShell("person:ada", shell.id)).toBe(true);
    expect(sessionShells("person:ada").map((s) => s.id)).toEqual([shell.id]);
  });

  it("is the opener's alone", async () => {
    const shell = await openSessionShell("person:ada", SESSION, "AFK-964");
    expect(isSessionShell("person:tom", shell.id)).toBe(false);
    expect(sessionShells("person:tom")).toEqual([]);
    expect(await closeSessionShell("person:tom", shell.id)).toBe(false);
  });

  it("carries keystrokes, output and resize both ways, and replays the scrollback to a browser that attaches later", async () => {
    const shell = await openSessionShell("person:ada", SESSION, "AFK-964");
    const viewer = await browser(shell.id);
    await until(() => viewer.text().includes("$ "));
    viewer.ws.send(Buffer.from("ls\r"));
    await until(() => viewer.text().includes("echo:ls\r"));
    viewer.ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
    await until(() => ptys[0].sizes.some(([c, r]) => c === 120 && r === 40));
    viewer.ws.close();
    const later = await browser(shell.id);
    await until(() => later.messages.some((m) => m === '{"type":"replayed"}'));
    expect(later.text()).toContain("echo:ls\r");
    later.ws.close();
  });

  it("says the shell exited when it ends in the pod, and keeps its tab", async () => {
    const shell = await openSessionShell("person:ada", SESSION, "AFK-964");
    const viewer = await browser(shell.id);
    await until(() => viewer.text().includes("$ "));
    viewer.ws.send(Buffer.from("exit\r"));
    await until(() => sessionShells("person:ada")[0]?.exited !== null);
    expect(sessionShells("person:ada")[0].exited?.code).toBe(7);
    await until(() => pod.open() === 0);
    viewer.ws.close();
  });

  it("ends the shell in the pod when its tab is closed", async () => {
    const shell = await openSessionShell("person:ada", SESSION, "AFK-964");
    expect(await closeSessionShell("person:ada", shell.id)).toBe(true);
    await until(() => ptys[0].killed);
    expect(sessionShells("person:ada")).toEqual([]);
  });

  it("refuses a session with no live pod, naming it, since the drawer shows that above whichever tab is open", async () => {
    await expect(openSessionShell("person:ada", "11111111-2222-3333-4444-555555555555", "FIX-39")).rejects.toThrow(/^FIX-39 has no live pod/);
  });

  it("says why when the runner can't start one", async () => {
    setSessionShellDeps({ link: async () => ({ openShell: async () => ({ error: "its runner is not a pod's" }) }), waitMs: 2000 });
    await expect(openSessionShell("person:ada", SESSION, "x")).rejects.toThrow(/^x's pod would not open a terminal: its runner is not a pod's/);
  });

  it("closes a pipe nobody waits on, or one another session's runner dialled", async () => {
    let asked = "";
    setSessionShellDeps({
      link: async () => ({
        openShell: async (stream) => {
          asked = stream;
          return {};
        },
      }),
      waitMs: 300,
    });
    const opening = openSessionShell("person:ada", SESSION, "x");
    await until(() => asked !== "");
    const closed: number[] = [];
    const fake = { close: (code: number) => closed.push(code) } as unknown as WebSocket;
    expect(acceptShellPipe("11111111-2222-3333-4444-555555555555", asked, fake)).toBe(false);
    expect(acceptShellPipe(SESSION, "not-a-stream-anyone-asked", fake)).toBe(false);
    expect(closed).toEqual([4404, 4404]);
    await expect(opening).rejects.toThrow(/^x's pod did not open a terminal in time/);
  });

  /** A browser on one of ada's session shells, as the side port attaches it. */
  async function browser(id: string): Promise<{ ws: WebSocket; messages: string[]; text: () => string }> {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => attachSessionShell("person:ada", id, ws));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const chunks: Buffer[] = [];
    const messages: string[] = [];
    ws.on("message", (d, isBinary) => (isBinary ? chunks.push(d as Buffer) : messages.push(d.toString())));
    ws.on("close", () => server.close());
    await new Promise((r) => ws.on("open", r));
    return { ws, messages, text: () => Buffer.concat(chunks).toString() };
  }
});

describe("the pod's login shell", () => {
  it("is bash where the image has it, else sh", () => {
    expect(podShell((p) => p === "/bin/bash")).toBe("/bin/bash");
    expect(podShell((p) => p === "/usr/bin/bash")).toBe("/usr/bin/bash");
    expect(podShell(() => false)).toBe("/bin/sh");
  });
});
