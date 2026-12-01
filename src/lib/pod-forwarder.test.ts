import http from "node:http";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { gatewayRedactions, PodForwarder } from "./pod-forwarder";
import { makeRules, redactText } from "./redaction";
import { GATEWAY_PORTS } from "./runner-protocol";
import { refusedLoopbackPort } from "../../cell-agent/free-ports.fixture.ts";

/*
 * The forwarder in a pod's runner (AFK-9773), against a stand-in gateway of
 * three listeners that records what reaches it: each listener sends only to
 * its own, with the session's token as `Proxy-Authorization` and the
 * client's own credentials as the record's section 2 says, and nothing it
 * answers holds the token. `gateway-forwarder.envoy.test.ts` drives it into
 * a rendered gateway on a real Envoy.
 */

const TOKEN = "afkgw2.s1.c.p.do.a.1.2.sig";
const BASIC = `Basic ${Buffer.from(`s1:${TOKEN}`).toString("base64")}`;

interface Seen {
  listener: "proxy" | "model" | "telemetry";
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let seen: Seen[];
let servers: http.Server[];
let ports: { proxy: number; model: number; telemetry: number };
let forwarder: PodForwarder;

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
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ listener, method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      if (breakOff(req.url, res)) return;
      if (req.url?.includes("refused")) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("afk: this host is not on the session's allow-list\n");
        return;
      }
      if (listener === "model") {
        // A streamed answer, in parts, as the model listener passes an SSE stream on.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: message_start\ndata: {}\n\n");
        setTimeout(() => res.end("event: message_stop\ndata: {}\n\n"), 20);
        return;
      }
      res.writeHead(200, { "content-type": "text/plain", "x-from": listener });
      res.end(`${listener} ok\n`);
    });
  });
  if (listener === "proxy") {
    s.on("connect", (req: http.IncomingMessage, socket: net.Socket) => {
      seen.push({ listener, method: "CONNECT", url: req.url ?? "", headers: req.headers, body: "" });
      if (req.url?.startsWith("refused.")) {
        socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      // The tunnel echoes what it is sent, standing in for the host behind it.
      socket.on("data", (d: Buffer) => socket.write(d));
    });
  }
  return s;
}

beforeEach(async () => {
  seen = [];
  servers = [gatewayListener("proxy"), gatewayListener("model"), gatewayListener("telemetry")];
  ports = { proxy: await listen(servers[0]), model: await listen(servers[1]), telemetry: await listen(servers[2]) };
  forwarder = await PodForwarder.listen();
});

afterEach(() => {
  forwarder.close();
  for (const s of servers) s.close();
});

const arm = () => forwarder.arm({ host: "127.0.0.1", ports }, "s1", TOKEN);

function request(port: number, opts: http.RequestOptions & { body?: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; parts: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, agent: false, ...opts }, (res) => {
      let text = "";
      let parts = 0;
      res.on("data", (c: Buffer) => ((text += c.toString("utf8")), parts++));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text, parts }));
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
    const socket = net.connect(forwarder.ports.proxy, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${extra}\r\n`));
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

describe("a pod's forwarder (AFK-9773)", () => {
  it("listens on 127.0.0.1 alone, on ports the kernel picks, and names them in place of the boot's placeholders", () => {
    for (const p of Object.values(forwarder.ports)) expect(p).toBeGreaterThan(0);
    expect(new Set(Object.values(forwarder.ports)).size).toBe(3);
    expect(forwarder.moves()).toEqual([
      [`afk-pod-forwarder.invalid:${GATEWAY_PORTS.proxy}`, `127.0.0.1:${forwarder.ports.proxy}`],
      [`afk-pod-forwarder.invalid:${GATEWAY_PORTS.model}`, `127.0.0.1:${forwarder.ports.model}`],
      [`afk-pod-forwarder.invalid:${GATEWAY_PORTS.telemetry}`, `127.0.0.1:${forwarder.ports.telemetry}`],
    ]);
  });

  it("answers 503 and sends nothing until it is armed", async () => {
    expect((await request(forwarder.ports.model, { path: "/v1/messages", method: "POST", body: "{}" })).status).toBe(503);
    expect((await connect("example.test:443")).head).toMatch(/^HTTP\/1\.1 503 /);
    expect(seen).toEqual([]);
  });

  it("asks the gateway's proxy for a tunnel with the session's token, in place of any the client sent, and passes the tunnel through", async () => {
    arm();
    const out = await connect("registry.example.test:443", "Proxy-Authorization: Basic Y2xpZW50OnRyaWVk\r\n", "hello through the tunnel");
    expect(out.head).toMatch(/^HTTP\/1\.1 200 /);
    expect(out.echoed).toBe("hello through the tunnel");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ listener: "proxy", method: "CONNECT", url: "registry.example.test:443" });
    expect(seen[0].headers["proxy-authorization"]).toBe(BASIC);
  });

  it("passes the gateway's refusal of a tunnel back unchanged", async () => {
    arm();
    expect((await connect("refused.example.test:443")).head).toMatch(/^HTTP\/1\.1 403 Forbidden/);
  });

  it("refuses a CONNECT target that isn't host:port before anything reaches the gateway", async () => {
    arm();
    for (const target of ["example.test", "example.test:443/x", "user@example.test:443", "example.test:44a"]) {
      expect((await connect(target)).head, target).toMatch(/^HTTP\/1\.1 400 /);
    }
    expect(seen).toEqual([]);
  });

  it("sends a plain-HTTP proxy request to the gateway's proxy with the session's token, keeping the client's own Authorization", async () => {
    arm();
    const out = await request(forwarder.ports.proxy, {
      path: "http://deb.example.test/debian/",
      headers: { host: "deb.example.test", authorization: "Bearer the-hosts-own", "proxy-authorization": "Basic c3RvbGVuOg==" },
    });
    expect(out.status).toBe(200);
    expect(out.text).toBe("proxy ok\n");
    expect(seen[0]).toMatchObject({ listener: "proxy", method: "GET", url: "http://deb.example.test/debian/" });
    expect(seen[0].headers["proxy-authorization"]).toBe(BASIC);
    expect(seen[0].headers.authorization).toBe("Bearer the-hosts-own");
    expect(seen[0].headers.host).toBe("deb.example.test");
  });

  it("refuses an origin-form request on the proxy listener rather than send it to the gateway itself", async () => {
    arm();
    expect((await request(forwarder.ports.proxy, { path: "/api" })).status).toBe(400);
    expect(seen).toEqual([]);
  });

  it("streams a model answer from the gateway's model listener, sending the session's token and none of the client's credentials", async () => {
    arm();
    const body = JSON.stringify({ model: "m", stream: true });
    const out = await request(forwarder.ports.model, {
      path: "/v1/messages?beta=true",
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "afk-gateway-placeholder-ANTHROPIC_API_KEY", authorization: "Bearer afk-gateway-placeholder-CLAUDE_CODE_OAUTH_TOKEN" },
      body,
    });
    expect(out.status).toBe(200);
    expect(out.headers["content-type"]).toBe("text/event-stream");
    expect(out.text).toBe("event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n");
    expect(out.parts).toBeGreaterThanOrEqual(2);
    expect(seen[0]).toMatchObject({ listener: "model", method: "POST", url: "/v1/messages?beta=true", body });
    expect(seen[0].headers["proxy-authorization"]).toBe(BASIC);
    expect(seen[0].headers["x-api-key"]).toBeUndefined();
    expect(seen[0].headers.authorization).toBeUndefined();
  });

  it("breaks a model stream at once where the gateway's closes mid-body (AFK-10598)", async () => {
    arm();
    expect(await readThrough(forwarder.ports.model, { method: "POST", path: "/v1/messages/breaks/closes" })).toEqual({ status: 200, bytes: 1000, ended: "broken" });
  });

  it("breaks a proxied answer at once where the gateway's resets after its headers (AFK-10598)", async () => {
    arm();
    expect(await readThrough(forwarder.ports.proxy, { path: "http://deb.debian.org/breaks/resets" })).toEqual({ status: 200, bytes: 1000, ended: "broken" });
  });

  it("sends a Kiro engine's telemetry to the gateway's telemetry listener with the session's token", async () => {
    arm();
    const out = await request(forwarder.ports.telemetry, { path: "/v1/metrics", method: "POST", headers: { "content-type": "application/x-protobuf" }, body: "otlp" });
    expect(out.status).toBe(200);
    expect(out.headers["x-from"]).toBe("telemetry");
    expect(seen[0]).toMatchObject({ listener: "telemetry", method: "POST", url: "/v1/metrics", body: "otlp" });
    expect(seen[0].headers["proxy-authorization"]).toBe(BASIC);
  });

  it("answers in fixed words, never the token, where the gateway can't be reached", async () => {
    // A port nothing listens on, held for the case, where one the kernel gave and took back is any process's (AFK-11448).
    const { port: dead, close } = await refusedLoopbackPort();
    onTestFinished(close);
    forwarder.arm({ host: "127.0.0.1", ports: { proxy: dead, model: dead, telemetry: dead } }, "s1", TOKEN);
    const replies = [
      await request(forwarder.ports.model, { path: "/v1/messages", method: "POST", body: "{}" }),
      await request(forwarder.ports.telemetry, { path: "/v1/traces", method: "POST", body: "x" }),
      await request(forwarder.ports.proxy, { path: "http://example.test/" }),
    ];
    for (const r of replies) {
      expect(r.status).toBe(502);
      expect(r.text).toBe("afk forwarder: the gateway could not be reached\n");
    }
    const tunnel = await connect("example.test:443");
    expect(tunnel.head).toMatch(/^HTTP\/1\.1 502 /);
    for (const text of [...replies.map((r) => JSON.stringify(r)), tunnel.head]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(Buffer.from(`s1:${TOKEN}`).toString("base64"));
    }
  });

  it("is taken out of what the runner sends afk by exact match, from the boot's own field (AFK-9773)", () => {
    const rules = makeRules([["afkrun.session", "afk session token"], ...gatewayRedactions({ gateway: { token: TOKEN } })]);
    const out = redactText(`env said nothing, but a file held ${TOKEN} and so did ${TOKEN}x`, rules, { patterns: false });
    expect(out.text).not.toContain(TOKEN);
    expect(out.text).toContain("[redacted: afk gateway token");
    expect(gatewayRedactions({})).toEqual([]);
  });
});
