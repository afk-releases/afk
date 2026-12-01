import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { PageRelay, PageRelays } from "./page-relay";
import { cookieForRelay, locationForRelay, refusalOf } from "./page-relay-headers";

/**
 * A simulator lease's page relay (AFK-11888) against a stand-in origin, the
 * way the runner runs it: through a stand-in for its gateway forwarder's
 * proxy listener, which records each CONNECT as the gateway would see it.
 * Each refusal the Security standard's *Mac hosts* names for it (AFK-11854)
 * is held here.
 */

const closers: (() => void)[] = [];
/** The stand-in origin's name, which only the stand-in proxy resolves. */
const ORIGIN_HOST = "copy.invalid";
afterEach(() => {
  for (const c of closers.splice(0)) c();
});

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

/** A stand-in origin: a page, an API that echoes what it was sent, an event stream, a redirect, a cookie and a websocket. */
async function standInOrigin(): Promise<{ port: number; seen: Seen[]; streams: http.ServerResponse[] }> {
  const seen: Seen[] = [];
  const streams: http.ServerResponse[] = [];
  type Route = (req: http.IncomingMessage, res: http.ServerResponse) => void;
  const routes: Record<string, Route> = {
    "/": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": ["afk=1; Domain=copy.example; Path=/; Secure; HttpOnly; SameSite=None"] });
      res.end("<!doctype html><title>Fixture</title>");
    },
    "/api/echo": (req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json", authorization: "Bearer driver-token", "proxy-authenticate": "Basic", "www-authenticate": "Bearer" });
        res.end(JSON.stringify({ body, origin: req.headers.origin ?? null }));
      });
    },
    "/api/stream": (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write("data: first\n\n");
      streams.push(res);
    },
    // An event stream whose origin goes away mid-stream.
    "/api/cut": (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n", () => setTimeout(() => req.socket.destroy(), 50));
    },
    // A page whose origin resets its connection after its headers.
    "/api/reset": (req, res) => {
      res.writeHead(200, { "content-type": "text/html", "content-length": "1000" });
      res.write("<!doctype html>", () => setTimeout(() => req.socket.resetAndDestroy(), 50));
    },
    "/away": (req, res) => {
      res.writeHead(302, { location: `http://${req.headers.host}/p/fixture?x=1` });
      res.end();
    },
  };
  const notFound: Route = (_req, res) => {
    res.writeHead(404);
    res.end();
  };
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers });
    (routes[req.url!] ?? notFound)(req, res);
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ method: "UPGRADE", url: req.url!, headers: req.headers });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n");
    socket.on("data", (d: Buffer) => socket.write(Buffer.concat([Buffer.from("echo:"), d])));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: (server.address() as net.AddressInfo).port, seen, streams };
}

/** A stand-in for the runner's gateway forwarder: CONNECTs only, each recorded with its headers, then piped through. */
async function standInProxy(): Promise<{ port: number; connects: Seen[] }> {
  const connects: Seen[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(400);
    res.end();
  });
  server.on("connect", (req: http.IncomingMessage, client: net.Socket) => {
    connects.push({ method: req.method!, url: req.url!, headers: req.headers });
    // The origin's name resolves nowhere but here, as a copy's host answers only through the gateway.
    const [host, port] = req.url!.split(":");
    const up = net.connect({ host: host === ORIGIN_HOST ? "127.0.0.1" : host, port: Number(port) }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.pipe(client);
      client.pipe(up);
    });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: (server.address() as net.AddressInfo).port, connects };
}

async function aRelay() {
  const origin = await standInOrigin();
  const proxy = await standInProxy();
  const relay = await PageRelay.open("lease-1", { origin: `http://${ORIGIN_HOST}:${origin.port}`, proxy: { host: "127.0.0.1", port: proxy.port } });
  closers.push(() => relay.close());
  return { relay, origin, proxy };
}

/** One request to the relay as the simulator makes it: raw, so nothing on the way rewrites it. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: "127.0.0.1", port }, () => s.write(text));
    let got = "";
    s.on("data", (d) => (got += d));
    s.on("end", () => resolve(got));
    s.on("close", () => resolve(got));
    s.on("error", reject);
  });
}

/** A request to the relay as an HTTP client sends it: GET with no body unless `as` says otherwise. */
function get(port: number, path: string, as: { headers?: Record<string, string>; method?: string; body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const { headers = {}, method = "GET", body } = as;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** How a response through the relay ended: whole, or broken off, with what came before. */
function ending(port: number, path: string): Promise<{ complete: boolean; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("close", () => resolve({ complete: res.complete, body }));
    });
    req.on("error", reject);
  });
}

describe("a page relay passes the simulator's pages through to its one origin (AFK-11888)", () => {
  it("loads a page, through the gateway's proxy, with the origin's own Host", async () => {
    const { relay, origin, proxy } = await aRelay();
    const page = await get(relay.port, "/");
    expect({ status: page.status, body: page.body, connects: proxy.connects.map((c) => c.url), host: origin.seen[0].headers.host }).toEqual({
      status: 200,
      body: "<!doctype html><title>Fixture</title>",
      connects: [`${ORIGIN_HOST}:${origin.port}`],
      host: `${ORIGIN_HOST}:${origin.port}`,
    });
  });

  it("passes an API call's body, with an Origin naming the relay made the origin's and any other kept", async () => {
    const { relay, origin } = await aRelay();
    const r = await get(relay.port, "/api/echo", { headers: { origin: `http://127.0.0.1:${relay.port}`, "content-type": "application/json" }, method: "POST", body: '{"a":1}' });
    // Another site's page posting through the relay keeps its own Origin, so the board refuses it as cross-site.
    const foreign = await get(relay.port, "/api/echo", { headers: { origin: "https://elsewhere.example" }, method: "POST", body: "x" });
    expect([JSON.parse(r.body), JSON.parse(foreign.body).origin]).toEqual([{ body: '{"a":1}', origin: `http://${ORIGIN_HOST}:${origin.port}` }, "https://elsewhere.example"]);
  });

  it("streams an event stream as it comes, before the origin ends it", async () => {
    const { relay, origin } = await aRelay();
    const first = await new Promise<string>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: relay.port, path: "/api/stream", agent: false }, (res) => {
        expect(res.headers["content-type"]).toBe("text/event-stream");
        res.once("data", (d) => {
          resolve(String(d));
          req.destroy();
        });
      });
      req.on("error", reject);
    });
    expect(first).toBe("data: first\n\n");
    expect(origin.streams).toHaveLength(1);
  });

  it("joins a websocket's upgrade to the origin's", async () => {
    const { relay } = await aRelay();
    const s = net.connect({ host: "127.0.0.1", port: relay.port });
    await once(s, "connect");
    s.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${relay.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    let got = "";
    s.on("data", (d) => (got += d));
    await expect.poll(() => got).toContain("101");
    s.write("ping");
    await expect.poll(() => got).toContain("echo:ping");
    s.destroy();
  });

  it("breaks the simulator's answer where the origin's breaks after its headers, mid-stream or by a reset", async () => {
    const { relay } = await aRelay();
    expect([await ending(relay.port, "/api/cut"), await ending(relay.port, "/api/reset")]).toEqual([
      { complete: false, body: "data: first\n\n" },
      { complete: false, body: "<!doctype html>" },
    ]);
  });

  it("keeps a redirect onto its origin on the relay, and a cookie the simulator's loopback takes", async () => {
    const { relay } = await aRelay();
    const seen = [
      (await get(relay.port, "/away")).headers.location,
      (await get(relay.port, "/")).headers["set-cookie"],
      locationForRelay("https://elsewhere.example/x", new URL("https://copy.example")),
      cookieForRelay("a=b; secure; domain=.copy.example"),
    ];
    expect(seen).toEqual(["/p/fixture?x=1", ["afk=1; Path=/; HttpOnly; SameSite=Lax"], "https://elsewhere.example/x", "a=b"]);
  });
});

describe("a page relay is no open proxy, and passes no credential (AFK-11854's terms)", () => {
  it("refuses a CONNECT, to another host or its origin alike, and sends nothing on", async () => {
    const { relay, origin, proxy } = await aRelay();
    for (const target of ["other-board.example:443", `${ORIGIN_HOST}:${origin.port}`]) {
      const answer = await raw(relay.port, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      expect(answer).toMatch(/^HTTP\/1.1 405/);
      expect(answer).toContain("it takes no CONNECT");
    }
    expect(proxy.connects).toEqual([]);
  });

  it("refuses an absolute URI naming another host, or another afk board, and a Host naming one", async () => {
    const { relay, proxy, origin } = await aRelay();
    const absolute = await raw(relay.port, `GET http://stg.board.example/ HTTP/1.1\r\nHost: stg.board.example\r\n\r\n`);
    expect(absolute).toMatch(/^HTTP\/1.1 400/);
    expect(absolute).toContain("never an absolute URI");
    const hosted = await raw(relay.port, `GET / HTTP/1.1\r\nHost: other-board.example\r\nConnection: close\r\n\r\n`);
    expect(hosted).toMatch(/^HTTP\/1.1 400/);
    expect(hosted).toContain("never another host");
    const upgrade = await raw(relay.port, `GET /ws HTTP/1.1\r\nHost: other-board.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    expect(upgrade).toMatch(/^HTTP\/1.1 400/);
    expect(proxy.connects).toEqual([]);
    expect(origin.seen).toEqual([]);
    expect(refusalOf({ method: "GET", url: "//evil.example/", headers: { host: "127.0.0.1:1" } })).toContain("absolute");
    expect(refusalOf({ method: "GET", url: "/", headers: { host: "localhost:5000" } })).toBeNull();
  });

  it("sends every request to its one origin, whatever path is asked", async () => {
    const { relay, origin, proxy } = await aRelay();
    await get(relay.port, "/api/echo?to=other-board.example", { method: "POST", body: "x" });
    await get(relay.port, "/nowhere");
    expect(new Set(proxy.connects.map((c) => c.url))).toEqual(new Set([`${ORIGIN_HOST}:${origin.port}`]));
  });

  it("sends no credential of its own, and none the simulator sent, to the proxy or the origin", async () => {
    const { relay, origin, proxy } = await aRelay();
    await get(relay.port, "/api/echo", { headers: { authorization: "Bearer from-the-simulator", "proxy-authorization": "Basic c2Vzc2lvbjp0b2tlbg==" }, method: "POST", body: "x" });
    for (const c of proxy.connects) expect(Object.keys(c.headers)).not.toContain("proxy-authorization");
    for (const s of origin.seen) {
      expect(s.headers.authorization).toBeUndefined();
      expect(s.headers["proxy-authorization"]).toBeUndefined();
    }
  });

  it("passes back no credential header the origin answers with", async () => {
    const { relay } = await aRelay();
    const r = await get(relay.port, "/api/echo", { method: "POST", body: "x" });
    expect(r.headers.authorization).toBeUndefined();
    expect(r.headers["proxy-authenticate"]).toBeUndefined();
    expect(r.headers["www-authenticate"]).toBe("Bearer");
  });
});

describe("a page relay ends with its lease (AFK-11854's terms)", () => {
  it("refuses a request after it is closed, and cuts an event stream still open", async () => {
    const { relay } = await aRelay();
    const cut = new Promise<void>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: relay.port, path: "/api/stream", agent: false }, (res) => {
        res.once("data", () => relay.close());
        res.on("close", () => resolve());
      });
      req.on("error", () => resolve());
      setTimeout(() => reject(new Error("the stream outlived its relay")), 5_000);
    });
    await cut;
    expect(relay.ended).toBe(true);
    await expect(get(relay.port, "/")).rejects.toThrow(/ECONNREFUSED/);
  });

  it("is opened and ended by lease in the runner, and refuses a lease that is no lease", async () => {
    const origin = await standInOrigin();
    const relays = new PageRelays((o) => ({ origin: o, proxy: null }));
    closers.push(() => relays.closeAll());
    const opened = await relays.ask({ lease: "lease-1", origin: `http://127.0.0.1:${origin.port}` });
    expect(opened.port).toBeGreaterThan(0);
    expect(await relays.ask({ lease: "lease-1", origin: `http://127.0.0.1:${origin.port}` })).toEqual(opened);
    expect((await get(opened.port!, "/")).status).toBe(200);
    expect(await relays.ask({ lease: "lease-1", close: true })).toEqual({ closed: true });
    await expect(get(opened.port!, "/")).rejects.toThrow(/ECONNREFUSED/);
    expect(await relays.ask({ lease: "../x", origin: "http://127.0.0.1:1" })).toEqual({ error: "that is not a lease" });
    expect(await relays.ask({ lease: "lease-2" })).toEqual({ error: "a relay needs its origin" });
    await expect(relays.ask({ lease: "lease-3", origin: "https://copy.example/p/fixture" })).rejects.toThrow("scheme, host and port alone");
  });
});
