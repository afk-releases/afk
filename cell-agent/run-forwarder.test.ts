import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freePorts, onFreePorts, PortTaken } from "./free-ports.fixture.ts";
import { RUN_FORWARDER, RUN_FORWARDER_SCRIPT } from "./templates.mts";

/*
 * The forwarder in a fenced check's or eval's pod (AFK-9774), its own script
 * run for real under node against a stand-in gateway of two listeners that
 * records what reaches it: each listener sends only to its own, with the
 * run's token as `Proxy-Authorization`, a client's own credentials kept only
 * through the proxy, and nothing it answers or prints holding the token.
 */

const TOKEN = "afkgw1.run-1.c1.p1.check.1700000000.1700003600.abcdef";
const BASIC = `Basic ${Buffer.from(`run-1:${TOKEN}`).toString("base64")}`;

interface Seen {
  listener: "proxy" | "model";
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

let seen: Seen[];
let servers: http.Server[];
let gateway: { proxy: number; model: number };
let at: { proxy: number; model: number };
let child: ChildProcess;
let output: string;

async function listen(s: http.Server): Promise<number> {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return (s.address() as net.AddressInfo).port;
}

/** An answer that breaks off after its headers and 1,000 bytes of a 100,000-byte body, its socket closed cleanly or reset (AFK-10598). */
function breakOff(url: string | undefined, res: http.ServerResponse): boolean {
  const how = /\/breaks\/(closes|resets)$/.exec(url ?? "")?.[1];
  if (!how) return false;
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "100000" });
  res.write(Buffer.alloc(1000), () => setTimeout(() => (how === "closes" ? res.socket?.end() : res.socket?.resetAndDestroy()), 20));
  return true;
}

function gatewayListener(listener: Seen["listener"]): http.Server {
  const s = http.createServer((req, res) => {
    seen.push({ listener, method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    req.resume();
    req.on("end", () => {
      if (breakOff(req.url, res)) return;
      if (req.url?.includes("refused")) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("afk: this host is not on the session's allow-list\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain", "x-from": listener });
      res.end(`${listener} ok\n`);
    });
  });
  if (listener === "proxy") {
    s.on("connect", (req: http.IncomingMessage, socket: net.Socket) => {
      seen.push({ listener, method: "CONNECT", url: req.url ?? "", headers: req.headers });
      if (req.url?.startsWith("refused.")) {
        socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      socket.on("data", (d: Buffer) => socket.write(d));
    });
  }
  return s;
}

/** The forwarder as its container runs it: `node -e`, the run's proxy URL in its env, its ports as arguments. */
async function start(proxyUrl: string | undefined, args: string[]): Promise<void> {
  output = "";
  child = spawn(process.execPath, ["-e", RUN_FORWARDER_SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? "", ...(proxyUrl === undefined ? {} : { [RUN_FORWARDER.env]: proxyUrl }) } as unknown as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (d: Buffer) => (output += d.toString("utf8")));
  child.stderr!.on("data", (d: Buffer) => (output += d.toString("utf8")));
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    child.once("close", done);
    const poll = setInterval(() => {
      if (output.includes("listening on")) {
        clearInterval(poll);
        child.off("close", done);
        resolve();
      }
    }, 20);
    child.once("close", () => clearInterval(poll));
  });
}

/*
 * The forwarder started and listening on `count` ports picked for it, with `after` behind them; it answers the
 * ports of the try that listened. A port a probe's close() frees is free to every process until the forwarder
 * binds it, so a server of another test file can take it first, and the forwarder then ends on its own
 * `afk forwarder: EADDRINUSE` line: that end alone picks again (AFK-10355, AFK-10378). Any other end fails the
 * setup with the exit and what the forwarder printed, so no end reads as a start.
 */
function startListening(proxyUrl: string, count: number, after: string[] = []): Promise<number[]> {
  return onFreePorts(count, async (ports) => {
    await start(proxyUrl, [...ports.map(String), ...after]);
    if (output.includes("listening on")) return ports;
    if (output === "afk forwarder: EADDRINUSE\n") throw new PortTaken(output);
    throw new Error(`the forwarder ended before listening, exit ${child.exitCode ?? child.signalCode}: ${JSON.stringify(output)}`);
  });
}

beforeEach(async () => {
  seen = [];
  servers = [gatewayListener("proxy"), gatewayListener("model")];
  gateway = { proxy: await listen(servers[0]), model: await listen(servers[1]) };
  const [proxy, model] = await startListening(`http://run-1:${TOKEN}@127.0.0.1:${gateway.proxy}`, 2, [String(gateway.model)]);
  at = { proxy, model };
});

afterEach(async () => {
  if (child.exitCode === null) {
    const ended = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await ended;
  }
  for (const s of servers) s.close();
});

function request(port: number, opts: http.RequestOptions & { body?: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, agent: false, ...opts }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

/** A read through the forwarder of an answer that may break: how it ended, and how much of its body came. Bounded by the test's own timeout alone. */
function readThrough(port: number, opts: http.RequestOptions): Promise<{ status: number; bytes: number; ended: "whole" | "broken" }> {
  return new Promise((resolve) => {
    let status = 0;
    let bytes = 0;
    const done = (ended: "whole" | "broken") => resolve({ status, bytes, ended });
    const req = http.request({ host: "127.0.0.1", port, agent: false, ...opts }, (res) => {
      status = res.statusCode ?? 0;
      res.on("data", (c: Buffer) => (bytes += c.length));
      res.on("end", () => done("whole"));
      res.on("aborted", () => done("broken"));
      res.on("error", () => done("broken"));
    });
    req.on("error", () => done("broken"));
    req.end();
  });
}

/** A raw CONNECT through the forwarder's proxy listener: the reply's head, and what the tunnel echoes of `send`. */
function connect(target: string, extra = "", send = ""): Promise<{ head: string; echoed: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(at.proxy, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${extra}\r\n`));
    let buf = "";
    let sent = false;
    socket.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buf.slice(0, end);
      const rest = buf.slice(end + 4);
      if (!head.includes(" 200 ") || !send) return void (socket.destroy(), resolve({ head, echoed: rest }));
      if (!sent) {
        sent = true;
        socket.write(send);
      }
      if (rest.length >= send.length) {
        socket.destroy();
        resolve({ head, echoed: rest });
      }
    });
    socket.on("error", reject);
    socket.on("end", () => resolve({ head: buf, echoed: "" }));
  });
}

describe("a fenced check's or eval's forwarder (AFK-9774)", () => {
  it("opens a CONNECT tunnel through the gateway's proxy on the run's token, in place of any the client sent", async () => {
    const r = await connect("registry.npmjs.org:443", "Proxy-Authorization: Basic Zm9vOmJhcg==\r\n", "hello");
    expect(r.head).toContain(" 200 ");
    expect(r.echoed).toBe("hello");
    expect(seen).toEqual([{ listener: "proxy", method: "CONNECT", url: "registry.npmjs.org:443", headers: expect.objectContaining({ "proxy-authorization": BASIC }) }]);
    // The gateway's refusal passes back as the gateway gave it.
    expect((await connect("refused.example.com:443")).head).toContain(" 403 ");
  });

  it("sends a plain-HTTP proxy request on with the client's own Authorization, which belongs to the host it names", async () => {
    const r = await request(at.proxy, { path: "http://deb.debian.org/debian/", headers: { authorization: "Bearer upstream", "proxy-authorization": "Basic x" } });
    expect(r).toMatchObject({ status: 200, text: "proxy ok\n" });
    expect(seen[0]).toMatchObject({ listener: "proxy", url: "http://deb.debian.org/debian/" });
    expect(seen[0].headers).toMatchObject({ authorization: "Bearer upstream", "proxy-authorization": BASIC });
  });

  it("sends the model listener's requests to the gateway's model listener alone, with the client's credentials dropped", async () => {
    const r = await request(at.model, { method: "POST", path: "/v1/messages", headers: { "x-api-key": "afk-gateway-placeholder-ANTHROPIC_API_KEY", authorization: "Bearer afk-gateway-placeholder-CLAUDE_CODE_OAUTH_TOKEN" }, body: "{}" });
    expect(r).toMatchObject({ status: 200, text: "model ok\n" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ listener: "model", method: "POST", url: "/v1/messages" });
    expect(seen[0].headers["proxy-authorization"]).toBe(BASIC);
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(seen[0].headers["x-api-key"]).toBeUndefined();
  });

  it("refuses in fixed words of its own, sending nothing on, and answers 502 when the gateway can't be reached", async () => {
    const origin = await request(at.proxy, { path: "/v1/messages" });
    expect(origin.status).toBe(400);
    expect((await connect("acme.test:443/x")).head).toContain(" 400 ");
    expect(seen).toEqual([]);
    for (const s of servers) s.close();
    await new Promise((r) => setTimeout(r, 50));
    const down = await request(at.proxy, { path: "http://deb.debian.org/" });
    expect(down).toMatchObject({ status: 502, text: "afk forwarder: the gateway could not be reached\n" });
    for (const r of [origin, down]) expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(output).not.toContain(TOKEN);
  });

  it("breaks the client's answer at once where the gateway's closes mid-body (AFK-10598)", async () => {
    expect(await readThrough(at.proxy, { path: "http://deb.debian.org/breaks/closes" })).toEqual({ status: 200, bytes: 1000, ended: "broken" });
  });

  it("breaks the client's answer at once where the gateway's resets after its headers (AFK-10598)", async () => {
    expect(await readThrough(at.model, { method: "POST", path: "/v1/messages/breaks/resets" })).toEqual({ status: 200, bytes: 1000, ended: "broken" });
  });

  it("listens on 127.0.0.1 alone, and only on the model port where it is given one", async () => {
    expect(output).toBe(`afk forwarder: listening on 127.0.0.1:${at.proxy} and :${at.model}, to 127.0.0.1\n`);
    child.kill("SIGTERM");
    const [check] = await startListening(`http://run-1:${TOKEN}@127.0.0.1:${gateway.proxy}`, 1);
    expect(output).toBe(`afk forwarder: listening on 127.0.0.1:${check}, to 127.0.0.1\n`);
    const addrs = await import("node:os").then((os) => Object.values(os.networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === "IPv4"));
    for (const a of addrs) await expect(request(check, { host: a!.address, path: "http://x/" })).rejects.toThrow();
  });

  it("ends on SIGTERM with 0, as a sidecar does when its check ends", async () => {
    const ended = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    child.kill("SIGTERM");
    expect(await ended).toBe(0);
  });

  it("refuses to start without the run's proxy URL, or one with no token, and never prints what it was given", async () => {
    child.kill("SIGTERM");
    for (const given of [undefined, "not a url", `http://127.0.0.1:${gateway.proxy}`]) {
      await start(given, (await freePorts(1)).map(String));
      expect(child.exitCode).toBe(1);
      expect(output).toBe("afk forwarder: the run's Secret names no proxy to forward to\n");
    }
  });
});
