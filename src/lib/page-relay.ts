import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { refusalOf, requestHeaders, responseHeaders } from "./page-relay-headers.ts";

/**
 * A leased simulator's way onto the Do's own pinned copy, or stg-hub under
 * its staging lease (AFK-11888), run by the session's runner in its pod. The
 * hub names the one origin from its own records, the runner opens this on
 * the pod's loopback, and the lease is given its port with `reach`, so
 * Safari on the simulator loads `http://127.0.0.1:<its Mac's port>/` and the
 * page comes from the origin as the Do's driver, as the Do's own browser
 * has it.
 *
 * The Security standard's terms (*Mac hosts*, AFK-11854): it sends only to
 * its one origin, through the runner's own gateway forwarder, which puts the
 * session's gateway token on the tunnel, and the gateway puts the driver in;
 * so no credential reaches this listener, and it holds none. It refuses a
 * CONNECT, a request naming an absolute URI, and one whose Host is anything
 * but its own loopback, so it is no open proxy and reaches no other afk
 * board. It takes a client's credentials off what it sends, and every
 * credential header off what it answers. It ends with `close`, which the hub
 * sends when the lease ends, and with the runner.
 *
 * Erasable TypeScript only, node's own modules: the runner runs it with
 * node's type stripping.
 */

/** Where the relay sends: its one origin, and the proxy it reaches it through, where there is one. */
export interface PageRelayTarget {
  /** The origin, scheme, host and port alone: `https://do-copy-….devsquad.example/`. */
  origin: string;
  /** The runner's gateway forwarder's proxy listener on loopback; null sends straight to the origin (a stand-in's). */
  proxy: { host: string; port: number } | null;
  /** The certificates to trust on the origin's TLS, the gateway's CA in a pod. */
  ca?: string | Buffer;
}

function refuse(res: http.ServerResponse, status: number, words: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "text/plain", connection: "close" });
  res.end(`afk page relay: ${words}\n`);
}

function refuseSocket(socket: net.Socket, status: string, words: string): void {
  if (socket.writableEnded || socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nafk page relay: ${words}\n`);
}

/** Whether a URL is an origin alone: no path, query or userinfo. */
function bareOrigin(u: URL): boolean {
  return `${u.origin}/` === u.href;
}

/** One relay, on the pod's loopback, for one lease and one origin. */
export class PageRelay {
  readonly port: number;
  readonly lease: string;
  private readonly server: http.Server;
  /** Its one origin. */
  readonly origin: URL;
  private readonly target: PageRelayTarget;
  private readonly sockets = new Set<net.Socket>();
  private closed = false;

  private constructor(server: http.Server, lease: string, target: PageRelayTarget) {
    this.server = server;
    this.lease = lease;
    this.target = target;
    this.origin = new URL(target.origin);
    this.port = (server.address() as net.AddressInfo).port;
  }

  /** Open one on 127.0.0.1, on a port the kernel picks. */
  static async open(lease: string, target: PageRelayTarget): Promise<PageRelay> {
    const origin = new URL(target.origin);
    if (origin.protocol !== "https:" && origin.protocol !== "http:") throw new Error("a relay's origin is http or https");
    if (!bareOrigin(origin)) throw new Error("a relay's origin is a scheme, host and port alone");
    let self: PageRelay | null = null;
    const server = http.createServer((req, res) => self!.request(req, res));
    server.on("connect", (_req: http.IncomingMessage, socket: net.Socket) => refuseSocket(socket, "405 Method Not Allowed", "it takes no CONNECT"));
    server.on("upgrade", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => self!.upgrade(req, socket, head));
    server.on("clientError", (_e, socket) => socket.destroy());
    server.on("connection", (s: net.Socket) => {
      self?.sockets.add(s);
      s.on("close", () => self?.sockets.delete(s));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    self = new PageRelay(server, lease, target);
    return self;
  }

  /** Whether it is still open onto `origin`. */
  serves(origin: string): boolean {
    return !this.closed && this.origin.origin === new URL(origin).origin;
  }

  /** Whether it has ended. */
  get ended(): boolean {
    return this.closed;
  }

  /** End it: the listener closes, and every connection open on it, an event stream's included, goes. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.server.close();
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  /** A socket to the origin: a tunnel through the proxy where there is one, TLS on it for https. */
  private async dial(): Promise<net.Socket> {
    const o = this.origin;
    const port = Number(o.port) || (o.protocol === "https:" ? 443 : 80);
    const host = o.hostname;
    let raw: net.Socket;
    if (this.target.proxy) {
      raw = await new Promise<net.Socket>((resolve, reject) => {
        const ask = http.request({ host: this.target.proxy!.host, port: this.target.proxy!.port, method: "CONNECT", path: `${host}:${port}`, headers: { host: `${host}:${port}` } });
        ask.once("connect", (r, socket) => {
          if (r.statusCode === 200) resolve(socket);
          else {
            socket.destroy();
            reject(new Error(`the gateway answered ${r.statusCode} for ${host}`));
          }
        });
        ask.once("error", reject);
        ask.end();
      });
    } else {
      raw = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect({ host, port }, () => resolve(s));
        s.once("error", reject);
      });
    }
    if (o.protocol !== "https:") return raw;
    return await new Promise<net.Socket>((resolve, reject) => {
      const s = tls.connect({ socket: raw, servername: host, ca: this.target.ca, ALPNProtocols: ["http/1.1"] }, () => resolve(s));
      s.once("error", reject);
    });
  }

  /** The request to the origin, on the socket `dial` made, TLS already on it where the origin is https: an agent of its own, so nothing dials anywhere else. */
  private outgoing(req: http.IncomingMessage, socket: net.Socket): http.ClientRequest {
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => socket;
    return http.request({
      host: this.origin.hostname,
      port: Number(this.origin.port) || (this.origin.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: req.url,
      headers: requestHeaders(req.rawHeaders, this.origin),
      setHost: false,
      agent,
    });
  }

  private request(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.closed) return refuse(res, 410, "its lease has ended");
    const why = refusalOf(req);
    if (why) return refuse(res, why.includes("CONNECT") ? 405 : 400, why);
    this.dial().then(
      (socket) => {
        if (this.closed) {
          socket.destroy();
          return refuse(res, 410, "its lease has ended");
        }
        const out = this.outgoing(req, socket);
        out.on("response", (r) => {
          res.writeHead(r.statusCode ?? 502, r.statusMessage, responseHeaders(r.headers, this.origin));
          // An event stream goes on as it comes, and an answer that breaks off upstream breaks the client's too.
          res.flushHeaders();
          r.once("close", () => {
            if (!r.complete) res.destroy();
          });
          r.pipe(res);
        });
        out.on("error", (e) => refuse(res, 502, `the origin could not be reached: ${e.message.slice(0, 200)}`));
        req.on("error", () => out.destroy());
        res.on("close", () => {
          if (!res.writableFinished) out.destroy();
        });
        req.pipe(out);
      },
      (e: Error) => refuse(res, 502, `the origin could not be reached: ${e.message.slice(0, 200)}`),
    );
  }

  /** A websocket's upgrade, sent on to the origin as a request is, and its 101 joined to the simulator's socket. */
  private upgrade(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    client.on("error", () => client.destroy());
    if (this.closed) return refuseSocket(client, "410 Gone", "its lease has ended");
    const why = refusalOf(req);
    if (why) return refuseSocket(client, "400 Bad Request", why);
    this.dial().then(
      (socket) => {
        const headers = requestHeaders(req.rawHeaders, this.origin);
        headers.connection = "Upgrade";
        headers.upgrade = req.headers.upgrade ?? "websocket";
        const out = this.outgoing(req, socket);
        for (const [k, v] of Object.entries(headers)) out.setHeader(k, v);
        out.on("upgrade", (r, up, upHead) => {
          const lines = [`HTTP/1.1 101 ${r.statusMessage ?? "Switching Protocols"}`];
          const h = responseHeaders(r.headers, this.origin);
          h.connection = "Upgrade";
          if (r.headers.upgrade) h.upgrade = r.headers.upgrade;
          for (const [k, v] of Object.entries(h)) for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
          client.write(`${lines.join("\r\n")}\r\n\r\n`);
          if (upHead.length) client.write(upHead);
          if (head.length) up.write(head);
          up.pipe(client);
          client.pipe(up);
          up.on("close", () => client.destroy());
          up.on("error", () => client.destroy());
          client.on("close", () => up.destroy());
        });
        out.on("response", (r) => {
          refuseSocket(client, `${r.statusCode ?? 502} ${r.statusMessage ?? ""}`.trim(), "the origin did not upgrade");
          r.resume();
        });
        out.on("error", () => refuseSocket(client, "502 Bad Gateway", "the origin could not be reached"));
        out.end();
      },
      () => refuseSocket(client, "502 Bad Gateway", "the origin could not be reached"),
    );
  }
}

/** The runner's relays, one per lease. */
export class PageRelays {
  private readonly relays = new Map<string, PageRelay>();
  private readonly target: (origin: string) => PageRelayTarget;

  // No parameter properties: the runner loads this with node's type stripping.
  constructor(target: (origin: string) => PageRelayTarget) {
    this.target = target;
  }

  /** Open the lease's relay onto `origin`, or end it with `close`; a lease's open relay onto another origin is ended first. */
  async ask(body: { lease?: unknown; origin?: unknown; close?: unknown }): Promise<{ port?: number; closed?: boolean; error?: string }> {
    if (typeof body.lease !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(body.lease)) return { error: "that is not a lease" };
    const had = this.relays.get(body.lease);
    if (body.close === true) {
      had?.close();
      this.relays.delete(body.lease);
      return { closed: !!had };
    }
    if (typeof body.origin !== "string") return { error: "a relay needs its origin" };
    if (had?.serves(body.origin)) return { port: had.port };
    had?.close();
    const relay = await PageRelay.open(body.lease, this.target(body.origin));
    this.relays.set(body.lease, relay);
    return { port: relay.port };
  }

  /** End every relay: the runner's going. */
  closeAll(): void {
    for (const r of this.relays.values()) r.close();
    this.relays.clear();
  }
}
