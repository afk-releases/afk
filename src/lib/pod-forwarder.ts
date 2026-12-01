import http from "node:http";
import net from "node:net";
import { GATEWAY_PORTS, POD_FORWARDER, type RunnerBoot } from "./runner-protocol.ts";

/**
 * The forwarder in a pod's runner (AFK-9773, AFK-9772's record): three
 * listeners on the pod's loopback, one for each of the cell gateway's proxy,
 * model and Kiro telemetry listeners, each putting the session's gateway
 * token on what it sends there. So nothing the session starts holds the
 * token: its proxy variables, its model's base URL, its telemetry endpoint
 * and its browser's proxy name these listeners, with no userinfo and only
 * placeholders for credentials, and the gateway reads each request as it did
 * when the session sent the token itself.
 *
 * The Security lead's terms (AFK-9839): it listens on 127.0.0.1 alone; each
 * listener sends only to its one gateway listener, so no header, Host,
 * absolute URI or CONNECT target chooses where a credentialed request goes
 * beyond what the gateway's allow-list decides; and nothing it answers holds
 * the token: the gateway's replies pass unchanged, and its own are fixed
 * words. The runner it runs in is non-dumpable (`sealed.c`), so neither its
 * memory nor its environ is the session's to read.
 *
 * Erasable TypeScript only, with `.ts` imports: the runner runs it with
 * node's own type stripping.
 */

/**
 * The session's gateway token as a redaction rule (AFK-1000), from its boot's own field (AFK-9773): the runner and a
 * research pod take it out of everything they send afk by exact match, as they do the session's own token.
 */
export function gatewayRedactions(boot: Pick<RunnerBoot, "gateway">): [string, string][] {
  return boot.gateway?.token ? [[boot.gateway.token, "afk gateway token"]] : [];
}

/** The three listeners, by the gateway listener each forwards to. */
export type ForwarderPorts = { proxy: number; model: number; telemetry: number };

/** Where the forwarder sends: the gateway's host, as the cell agent names it to the pod (`AFK_GATEWAY`), and its ports. */
export interface ForwarderUpstream {
  host: string;
  ports: ForwarderPorts;
}

/** Headers a client's request never takes to the gateway: hop-by-hop ones, and on the model and telemetry listeners its own credentials. */
const HOP = ["proxy-authorization", "proxy-connection"];
const CREDENTIALS = ["authorization", "x-api-key"];

/** A CONNECT target the proxy listener takes: a host (or a bracketed IPv6 address) and a port, nothing else, so no CR or LF reaches the gateway. */
const CONNECT_TARGET = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):\d{1,5}$/;

function refuse(res: http.ServerResponse, status: number, words: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "text/plain", connection: "close" });
  res.end(`afk forwarder: ${words}\n`);
}

function refuseSocket(socket: net.Socket, status: string, words: string): void {
  if (socket.writableEnded || socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nafk forwarder: ${words}\n`);
}

/** The forwarder's three listeners, bound before the boot is read and armed with the token once it is. */
export class PodForwarder {
  readonly ports: ForwarderPorts;
  private servers: http.Server[];
  private upstream: ForwarderUpstream | null = null;
  /** `Basic` of the session's id and its token, the only copy the forwarder keeps. */
  private basic: string | null = null;
  private agent = new http.Agent({ keepAlive: true });

  private constructor(servers: { proxy: http.Server; model: http.Server; telemetry: http.Server }) {
    this.servers = [servers.proxy, servers.model, servers.telemetry];
    const port = (s: http.Server) => (s.address() as net.AddressInfo).port;
    this.ports = { proxy: port(servers.proxy), model: port(servers.model), telemetry: port(servers.telemetry) };
  }

  /** Bind the three listeners on 127.0.0.1, on ports the kernel picks, so none takes a port the session's own servers want. */
  static async listen(): Promise<PodForwarder> {
    let self: PodForwarder | null = null;
    const proxy = http.createServer((req, res) => self!.proxyRequest(req, res));
    proxy.on("connect", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => self!.connect(req, socket, head));
    const model = http.createServer((req, res) => self!.forward("model", req, res, req.url ?? "/"));
    const telemetry = http.createServer((req, res) => self!.forward("telemetry", req, res, req.url ?? "/"));
    for (const s of [proxy, model, telemetry]) {
      s.on("clientError", (_e, socket) => socket.destroy());
      await new Promise<void>((resolve, reject) => {
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => resolve());
      });
    }
    self = new PodForwarder({ proxy, model, telemetry });
    return self;
  }

  /**
   * What a boot names the forwarder by ({@link POD_FORWARDER} at each gateway
   * port), and what it becomes here: each listener's loopback address.
   */
  moves(): [string, string][] {
    return (Object.keys(GATEWAY_PORTS) as (keyof ForwarderPorts)[]).map((k) => [`${POD_FORWARDER}:${GATEWAY_PORTS[k]}`, `127.0.0.1:${this.ports[k]}`]);
  }

  /** Start forwarding, for this session, with its token, to its gateway. Until then each listener answers 503. */
  arm(upstream: ForwarderUpstream, session: string, token: string): void {
    this.upstream = upstream;
    this.basic = `Basic ${Buffer.from(`${session}:${token}`).toString("base64")}`;
  }

  close(): void {
    for (const s of this.servers) s.close();
    this.agent.destroy();
  }

  /** The client's headers less those it never sends on, and the session's own `Proxy-Authorization`. */
  private headersFor(raw: string[], drop: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < raw.length; i += 2) if (!drop.includes(raw[i].toLowerCase())) out.push(raw[i], raw[i + 1]);
    out.push("Proxy-Authorization", this.basic!);
    return out;
  }

  private forward(listener: keyof ForwarderPorts, req: http.IncomingMessage, res: http.ServerResponse, target: string): void {
    const up = this.upstream;
    if (!up || !this.basic) return refuse(res, 503, "the session's gateway isn't set up yet");
    // A client's own Authorization belongs to the host it names, through the
    // proxy; on the model and telemetry listeners the gateway puts in the
    // account's, so a client's goes nowhere.
    const drop = listener === "proxy" ? HOP : [...HOP, ...CREDENTIALS];
    const out = http.request({
      host: up.host,
      port: up.ports[listener],
      method: req.method,
      path: target,
      headers: this.headersFor(req.rawHeaders, drop),
      setHost: false,
      agent: this.agent,
    });
    out.on("response", (r) => {
      res.writeHead(r.statusCode ?? 502, r.statusMessage, r.rawHeaders);
      // An answer that breaks off upstream breaks the client's too (AFK-10598): pipe alone would leave it open.
      r.once("close", () => {
        if (!r.complete) res.destroy();
      });
      r.pipe(res);
    });
    out.on("error", () => refuse(res, 502, "the gateway could not be reached"));
    req.on("error", () => out.destroy());
    res.on("close", () => {
      if (!res.writableFinished) out.destroy();
    });
    req.pipe(out);
  }

  /** A plain-HTTP proxy request: an absolute `http://` URI, sent to the gateway's proxy listener alone. */
  private proxyRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? "";
    if (!/^http:\/\//i.test(url)) return refuse(res, 400, "a proxy request names an absolute http:// URI; https goes by CONNECT");
    this.forward("proxy", req, res, url);
  }

  /** A CONNECT: the tunnel is the gateway proxy's, asked for with the session's token, and its reply passes back unchanged. */
  private connect(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    client.on("error", () => client.destroy());
    const up = this.upstream;
    if (!up || !this.basic) return refuseSocket(client, "503 Service Unavailable", "the session's gateway isn't set up yet");
    const target = req.url ?? "";
    if (!CONNECT_TARGET.test(target)) return refuseSocket(client, "400 Bad Request", "a CONNECT names host:port");
    const basic = this.basic;
    let open = false;
    const gateway = net.connect({ host: up.host, port: up.ports.proxy }, () => {
      open = true;
      gateway.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${basic}\r\n\r\n`);
      if (head.length) gateway.write(head);
      gateway.pipe(client);
      client.pipe(gateway);
    });
    // Once the tunnel is open the client's bytes are its own: an error there ends it, with nothing written into it.
    gateway.on("error", () => (open ? client.destroy() : refuseSocket(client, "502 Bad Gateway", "the gateway could not be reached")));
    gateway.on("close", () => client.destroy());
    client.on("close", () => gateway.destroy());
  }
}
