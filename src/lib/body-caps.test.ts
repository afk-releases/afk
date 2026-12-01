import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { getCloneableBody } from "next/dist/server/body-streams";
import { afterAll, describe, expect, it } from "vitest";
import { bodyCapOf, holdToCap, pathOf, startBodyCaps } from "./body-caps";
import { APPIUM_BODY_MAX, ASK_TICK_BODY_MAX, JOIN_BODY_MAX, MACHINE_BODY_MAX, PROXY_BODY_MAX, RUNNER_EVENTS_MAX, RUNNER_MCP_MAX } from "./capped-body";
import { TRANSCRIPT_MAX_BYTES } from "./cells/transcripts";
import { RECORDING_MAX_BYTES } from "./recording-bundle";

/**
 * AFK-8119: a streamed machine route's body is held to the route's own cap
 * before Next's proxy copies it, so afk-hub never holds more of one request
 * than that cap (Security standard, The fence › Routes).
 */

const ID = "0b9c4c1e-8a4e-4c55-9d1c-3f1e2a9b7c10";

describe("which cap a request is held to", () => {
  it("gives each streamed machine route its own cap", () => {
    expect(bodyCapOf("POST", `/api/runner/${ID}/events`)).toBe(RUNNER_EVENTS_MAX);
    expect(bodyCapOf("POST", `/api/runner/${ID}/mcp/afk`)).toBe(RUNNER_MCP_MAX);
    expect(bodyCapOf("PUT", `/api/runner/${ID}/transcript`)).toBe(TRANSCRIPT_MAX_BYTES);
    expect(bodyCapOf("POST", "/api/cells/agent/recording/abc")).toBe(RECORDING_MAX_BYTES);
    expect(bodyCapOf("POST", "/api/macs/jobs/j1/appium/session/x/element")).toBe(APPIUM_BODY_MAX);
    expect(bodyCapOf("DELETE", "/api/macs/jobs/j1/appium")).toBe(APPIUM_BODY_MAX);
  });

  it("holds every other machine path, and anything by the machines' door, to the small cap", () => {
    expect(bodyCapOf("POST", `/api/runner/${ID}/hello`)).toBe(MACHINE_BODY_MAX);
    // A route that takes no body still has the proxy copy one, unless held here.
    expect(bodyCapOf("POST", "/api/macs/jobs/j1/files/build")).toBe(MACHINE_BODY_MAX);
    expect(bodyCapOf("POST", `/api/runner/${ID}/nothing-here`)).toBe(MACHINE_BODY_MAX);
    expect(bodyCapOf("POST", "/api/todos", "machines")).toBe(MACHINE_BODY_MAX);
    expect(bodyCapOf("POST", "/api/cells/join", "join")).toBe(JOIN_BODY_MAX);
  });

  it("holds a person's tick of an ask's step to the cap on what a command printed (AFK-10868)", () => {
    expect(bodyCapOf("POST", "/api/todos/AFK-12/tick")).toBe(ASK_TICK_BODY_MAX);
    expect(bodyCapOf("POST", "/api/todos/AFK-12/tick", "people")).toBe(ASK_TICK_BODY_MAX);
    expect(bodyCapOf("POST", "/api/todos/AFK-12/tick/")).toBe(ASK_TICK_BODY_MAX);
    expect(bodyCapOf("PATCH", "/api/todos/AFK-12")).toBeNull();
  });

  it("leaves git its own cap, a person's request the proxy's, and a GET alone", () => {
    expect(bodyCapOf("POST", "/git/afk/afk.git/git-receive-pack", "machines")).toBe(PROXY_BODY_MAX);
    expect(bodyCapOf("POST", "/api/todos", "people")).toBeNull();
    expect(bodyCapOf("POST", "/api/todos")).toBeNull();
    expect(bodyCapOf("GET", `/api/runner/${ID}/transcript`)).toBeNull();
  });

  it("reads the path as Next routes it, so a spelling of a streamed route is held all the same", () => {
    expect(pathOf(`/api/runner/${ID}/events?x=1`)).toBe(`/api/runner/${ID}/events`);
    expect(bodyCapOf("POST", `/api/runner/${ID}/%65vents`)).toBe(RUNNER_EVENTS_MAX);
    expect(bodyCapOf("POST", `//api/runner/${ID}//events/`)).toBe(RUNNER_EVENTS_MAX);
    expect(bodyCapOf("post", `/api/runner/${ID}/events`)).toBe(RUNNER_EVENTS_MAX);
  });
});

/** A server that copies each body as Next's proxy does, before its route runs, and says how much it held. */
function nextLike(hold: (req: IncomingMessage, res: ServerResponse) => boolean) {
  const seen = { routes: 0, held: 0, failed: 0 };
  const server = http.createServer(async (req, res) => {
    if (hold(req, res)) return;
    const body = getCloneableBody(req, PROXY_BODY_MAX);
    const copy = body.cloneBodyStream();
    let held = 0;
    copy.on("data", (c: Buffer) => (held += c.length));
    try {
      await body.finalize();
    } catch {
      seen.held = Math.max(seen.held, held);
      seen.failed++;
      return;
    }
    seen.held = Math.max(seen.held, held);
    seen.routes++;
    if (!res.headersSent) res.end(String(held));
  });
  return { server, seen };
}

/**
 * Send `bytes`, chunked unless `declare` says a length, and read the answer's status.
 *
 * The connection is kept alive: a caller that says `connection: close` has it
 * closed once a 413 has gone, while it is still sending, and its next write
 * could fail on the reset before it read the answer (AFK-8261). Once answered
 * it sends no more, and a failure after the answer changes nothing.
 */
async function send(port: number, path: string, bytes: number, declare?: number): Promise<number> {
  const agent = new http.Agent({ keepAlive: true });
  try {
    return await new Promise<number>((resolve, reject) => {
      let answered = false;
      const req = http.request(
        { host: "127.0.0.1", port, path, method: "POST", agent, headers: declare === undefined ? {} : { "content-length": String(declare) } },
        (res) => {
          answered = true;
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", (e) => answered || reject(e));
      const chunk = Buffer.alloc(64 * 1024, 32);
      let sent = 0;
      const more = () => {
        while (sent < bytes) {
          if (answered) return;
          const n = Math.min(chunk.length, bytes - sent);
          sent += n;
          if (!req.write(n === chunk.length ? chunk : chunk.subarray(0, n))) return void req.once("drain", more);
        }
        req.end();
      };
      more();
    });
  } finally {
    agent.destroy();
  }
}

describe("holding a request to its cap", () => {
  const servers: http.Server[] = [];
  afterAll(() => servers.forEach((s) => s.close()));
  const listen = async (s: http.Server) => {
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return (s.address() as AddressInfo).port;
  };
  const CAP = 1024 * 1024;

  it("lets a body within the cap through whole", async () => {
    const { server, seen } = nextLike((req, res) => holdToCap(req, res, CAP));
    const port = await listen(server);
    expect(await send(port, "/x", CAP)).toBe(200);
    expect(seen).toMatchObject({ routes: 1, held: CAP });
  });

  it("refuses a declared length past the cap before anything copies it", async () => {
    const { server, seen } = nextLike((req, res) => holdToCap(req, res, CAP));
    const port = await listen(server);
    // Headers alone, saying far more than the cap: the answer comes without a byte of body sent.
    const status = await new Promise<string>((resolve) => {
      const s = connect(port, "127.0.0.1", () => s.write(`POST /x HTTP/1.1\r\nhost: x\r\ncontent-length: ${300 * 1024 ** 2}\r\n\r\n`));
      s.on("error", () => {});
      s.once("data", (d) => (resolve(d.toString()), s.destroy()));
    });
    expect(status.split("\r\n")[0]).toBe("HTTP/1.1 413 Payload Too Large");
    // The cap, for a caller that reads it, as a runner does its transcript's (AFK-8988).
    expect(JSON.parse(status.slice(status.indexOf("\r\n\r\n") + 4))).toEqual({ error: `a body here is at most ${CAP} bytes`, most: CAP });
    expect(seen).toMatchObject({ routes: 0, held: 0 });
  });

  it("cuts a chunked body once past the cap, answering 413, with no more than the cap copied", async () => {
    const { server, seen } = nextLike((req, res) => holdToCap(req, res, CAP));
    const port = await listen(server);
    expect(await send(port, "/x", 20 * CAP).catch(() => 0)).toBe(413);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.routes).toBe(0);
    expect(seen.failed).toBe(1);
    expect(seen.held).toBeLessThanOrEqual(CAP);
  });
});

describe("a refused caller that goes on sending", () => {
  it("is dropped, then its connection is closed once the linger is up", async () => {
    let held = 0;
    const server = http.createServer((req, res) => {
      if (holdToCap(req, res, 1024, 200)) return;
      req.on("data", (c: Buffer) => (held += c.length));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const s = connect((server.address() as AddressInfo).port, "127.0.0.1");
    let answer = "";
    s.on("data", (d) => (answer += d.toString()));
    // The server closes on a caller still sending, so the close can come as a reset (AFK-8231).
    s.on("error", () => {});
    const closed = new Promise<void>((r) => s.once("close", () => r()));
    s.write("POST /x HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\n");
    // Keeps sending, past the cap and on, never ending its body.
    const tick = setInterval(() => s.writable && s.write("1000\r\n" + "x".repeat(4096) + "\r\n"), 10);
    await closed;
    clearInterval(tick);
    server.close();
    expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 413 Payload Too Large");
    expect(held).toBeLessThanOrEqual(1024);
  });
});

describe("the hook on the board's server", () => {
  const port = process.env.PORT;
  let server: http.Server;
  afterAll(() => {
    server?.close();
    process.env.PORT = port;
  });

  it("holds a runner's events to their cap before the proxy copies them, and leaves a small body alone", async () => {
    const next = nextLike(() => false);
    server = next.server;
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = (server.address() as AddressInfo).port;
    process.env.PORT = String(at);
    startBodyCaps();
    expect(await send(at, `/api/runner/${ID}/events`, 1024)).toBe(200);
    expect(await send(at, `/api/runner/${ID}/events`, RUNNER_EVENTS_MAX + 1, RUNNER_EVENTS_MAX + 1)).toBe(413);
    expect(next.seen.routes).toBe(1);
    expect(await send(at, `/api/runner/${ID}/events`, RUNNER_EVENTS_MAX + 4 * 1024 ** 2).catch((e) => String(e))).toBe(413);
    await new Promise((r) => setTimeout(r, 50));
    expect(next.seen.failed).toBe(1);
    expect(next.seen.held).toBeLessThanOrEqual(RUNNER_EVENTS_MAX);
  });

  it("holds an ask's tick to 64 KB before the proxy copies it: a declared length unread, a longer body cut (AFK-10868)", async () => {
    const at = (server.address() as AddressInfo).port;
    const tick = "/api/todos/AFK-12/tick";
    expect(await send(at, tick, 1024)).toBe(200);
    expect(await send(at, tick, ASK_TICK_BODY_MAX + 1, ASK_TICK_BODY_MAX + 1)).toBe(413);
    expect(await send(at, tick, ASK_TICK_BODY_MAX + 512 * 1024).catch((e) => String(e))).toBe(413);
  });
});
