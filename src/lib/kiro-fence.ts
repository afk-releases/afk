import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { Agent, createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import * as tlsModule from "node:tls";
import { connect as tlsConnect, createSecureContext, rootCertificates, TLSSocket } from "node:tls";
import { mintCallCa } from "./kiro-fence-ca";
import { removeTree } from "./remove-tree";

/**
 * The only way out for a kiro-cli that afk's server starts for one of its own
 * calls (AFK-7009): a proxy on loopback, of that call's own, which tunnels to
 * the account's `management.<region>.kiro.dev` and `runtime.<region>.kiro.dev`
 * on 443 and refuses every other host (the Security lead's terms for the key
 * on the hub, decision 6.1 of plan 8e923f6d). kiro-cli is given it as its
 * proxy, and its engine's telemetry exporter, which ignores a proxy, is
 * pointed at it as an endpoint. Given the account's key (`telemetry`,
 * AFK-7065, the Security lead's terms in decision 6.5 of plan 8e923f6d), it
 * sends the exporter's `POST /v1/metrics` and `/v1/traces` on to the exact
 * `telemetry.<region>.kiro.dev` for the account's region, with the key put
 * in, and refuses every other request; without it, those are refused too.
 * So the key reaches no other collector, `app.kiro.dev` or any other host,
 * whatever the seat's admin turned on, and the exporter sends only where
 * that admin turned usage analytics on.
 *
 * On a key it reads nothing of what it tunnels: each tunnel is TLS from
 * kiro-cli to Kiro. On a sign-in (AFK-8031, the Security lead's decision 7 of
 * plan 0b0fe3c7) kiro-cli holds a stand-in, and for those two hosts alone the
 * fence ends its TLS with a CA the call mints for itself ({@link FenceSignIn})
 * and sends each request on to Kiro over TLS of its own, checked against the
 * system roots, with the access token put in from hub memory: `authorization`
 * overwritten, `tokentype` dropped and the account's `profileArn` set, as the
 * cell gateway's sign-in slot does (`signInLua`, `cell-agent/gateway.mts`).
 * The token never reaches kiro-cli. No telemetry goes on a sign-in.
 *
 * What it refused is kept by host, and what failed by its code alone, for the
 * call's log line.
 */
export interface KiroFence {
  /** `http://127.0.0.1:<port>`, as a proxy and as an endpoint. */
  url: string;
  /** Each host it refused, once, in the order first asked. */
  refused: string[];
  /** Each error's code, once, in the order first met: never a header, a body or an error's words (term 7.5). */
  failed: string[];
  /** On a sign-in, the call's CA bundle for kiro-cli's `SSL_CERT_FILE`: the system roots and the call's one CA, mode 600. */
  certFile?: string;
  close(): Promise<void>;
}

/** A sign-in's part in a call: what the fence puts in, and the seams a test takes. */
export interface FenceSignIn {
  /** The account's access token, from hub memory, for this call alone. */
  token: string;
  /** The account's Kiro profile, which a sign-in names and a key implies. */
  profileArn: string;
  /** What Kiro's certificate is checked against: {@link systemRoots} but in a test. */
  roots?: string[];
  /** Where the call's directory is made: the OS's temp directory but in a test. */
  dir?: string;
}

/** The stand-in kiro-cli holds on a sign-in, as a session pod's holds one for the gateway (`placeholderFor`). */
export const FENCE_STAND_IN_KEY = "afk-fence-placeholder-KIRO_API_KEY";

/** The header Kiro reads a sign-in's profile from, as the cell gateway sets it (`KIRO_PROFILE_HEADER`). */
export const FENCE_PROFILE_HEADER = "x-amzn-kiro-profile-arn";

/** The most a sign-in's request may carry: Kiro's conversation bodies run to a few MB. */
const SIGN_IN_MAX_BYTES = 32 * 1024 * 1024;

/** Headers that belong to one hop, never sent on. */
const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

/**
 * The roots Kiro's certificate is checked against, and the call's bundle
 * holds beside its own CA: the installation's bundle where the server is
 * given one (`SSL_CERT_FILE`, AFK-2633), else the system's, else Node's own.
 */
export function systemRoots(): string[] {
  const file = process.env.SSL_CERT_FILE;
  if (file) {
    const pems = readFileSync(/*turbopackIgnore: true*/ file, "utf8").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    if (pems?.length) return pems;
  }
  // Node 23.5 and later; @types/node doesn't name it yet.
  const system = (tlsModule as { getCACertificates?: (type: "system") => string[] }).getCACertificates?.("system") ?? [];
  return system.length ? system : [...rootCertificates];
}

/**
 * The regions whose Kiro telemetry collector kiro-cli's engine knows (AFK-7065): the two its own map names
 * (`prodByRegion` in kiro-cli 3.2.1's engine). A seat in any other region sends no telemetry from Kiro's own
 * clients, so it gets no route here either.
 */
export const KIRO_TELEMETRY_REGIONS = ["us-east-1", "eu-central-1"] as const;

/** The only two requests the engine's OTLP exporter makes, each a POST. */
export const KIRO_TELEMETRY_PATHS = ["/v1/metrics", "/v1/traces"] as const;

/**
 * A Kiro account's telemetry collector (AFK-7065, the Security lead's terms in decision 6.5 of plan 8e923f6d): the
 * exact `telemetry.<region>.kiro.dev` for the region the account names, never a request's, or none where the engine
 * knows no collector for it.
 */
export function kiroTelemetryHost(region: string): string | null {
  return (KIRO_TELEMETRY_REGIONS as readonly string[]).includes(region) ? `telemetry.${region}.kiro.dev` : null;
}

/** How a tunnel reaches its host: the network, or a test's or a probe's own. */
export type FenceDial = (host: string, port: number) => Duplex;

/** One telemetry request, as the fence sends it on to Kiro's collector. */
export interface TelemetryPost {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}

/** How a telemetry request reaches the collector: HTTPS, or a test's own. */
export type TelemetrySend = (post: TelemetryPost) => Promise<{ status: number; body: Buffer }>;

/** What lets the engine's telemetry through: the account's key, and how it is sent. */
export interface FenceTelemetry {
  key: string;
  send?: TelemetrySend;
}

/** The most an OTLP request may carry: its exporter batches far less. */
const TELEMETRY_MAX_BYTES = 4 * 1024 * 1024;
/** What of the exporter's own headers goes on: never its own Authorization. */
const TELEMETRY_HEADERS = ["content-type", "content-encoding", "x-kiro-machineid"];

const sendOverHttps: TelemetrySend = ({ host, path, headers, body }) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest({ host, port: 443, servername: host, path, method: "POST", headers: { ...headers, "content-length": String(body.length) }, timeout: 10_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 502, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("Kiro's collector took too long")));
    req.on("error", reject);
    req.end(body);
  });

/** The two hosts a call on an account in `region` may reach. */
export function fenceHosts(region: string): string[] {
  return [`management.${region}.kiro.dev`, `runtime.${region}.kiro.dev`];
}

export async function openKiroFence(region: string, dial: FenceDial = (host, port) => connect(port, host), telemetry?: FenceTelemetry, signIn?: FenceSignIn): Promise<KiroFence> {
  const hosts = fenceHosts(region);
  const allowed = new Set(hosts);
  // The collector is the account's region's, never the request's; a sign-in's token goes to no collector.
  const collector = telemetry && !signIn ? kiroTelemetryHost(region) : null;
  const refused: string[] = [];
  const failed: string[] = [];
  const open = new Set<Duplex>();
  const refuse = (host: string) => {
    if (!refused.includes(host)) refused.push(host);
  };
  const fail = (code: string) => {
    if (!failed.includes(code)) failed.push(code);
  };
  const call = signIn ? await openSignIn(hosts, signIn) : null;
  const server = createServer((req, res) => {
    const host = hostOf(req);
    const path = (req.url ?? "/").split("?")[0];
    // The engine's own OTLP, at its endpoint, goes on to the account's collector where the fence was given its key.
    if (collector && telemetry && host === "127.0.0.1" && req.method === "POST" && (KIRO_TELEMETRY_PATHS as readonly string[]).includes(path)) {
      void forwardTelemetry(req, collector, path, telemetry).then(
        ({ status, body }) => res.writeHead(status, { connection: "close" }).end(body),
        () => res.writeHead(502, { connection: "close" }).end(),
      );
      return;
    }
    // A plain request, a proxied `http://` URL or any other request at its endpoint: nothing goes on from here.
    refuse(host === "127.0.0.1" ? `its own telemetry (${path})` : host);
    res.writeHead(403, { connection: "close" }).end();
  });
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const [host, portText] = splitHostPort(req.url ?? "");
    if (!allowed.has(host) || portText !== "443") {
      refuse(host || "(none)");
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (call) {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) client.unshift(head);
      // The TLS socket is what the fence holds and destroys from here (AFK-10268); it reaches the CONNECT socket
      // through a stream of the fence's own, never the socket's handle (AFK-10700).
      const tls = call.endTls(client, host, fail);
      open.add(tls);
      tls.once("close", () => open.delete(tls));
      return;
    }
    const upstream = dial(host, 443);
    open.add(client).add(upstream);
    const drop = () => {
      client.destroy();
      upstream.destroy();
      open.delete(client);
      open.delete(upstream);
    };
    upstream.once("error", drop);
    client.once("error", drop);
    upstream.once("close", drop);
    client.once("close", drop);
    const ready = () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    };
    if ((upstream as Socket).connecting) upstream.once("connect", ready);
    else ready();
  });
  if (call) call.relayTo(dial, refuse, fail);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
  } catch (e) {
    await call?.close();
    throw e;
  }
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    refused,
    failed,
    ...(call ? { certFile: call.certFile } : {}),
    close: async () => {
      for (const s of open) s.destroy();
      open.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await call?.close();
    },
  };
}

/**
 * A stream of the fence's own over a socket, for TLS to write through (AFK-10700). Handed a net.Socket, Node's
 * TLS writes into that socket's native handle, which the socket still owns: a reset or a close beneath it then
 * leaves TLS writing into a freed stream, and the server dies with SIGSEGV (nodejs/node#49307's family). Handed this
 * plain Duplex, Node wraps it in a JSStreamSocket, so each TLS write is a call to `write()` here, and a socket that
 * has gone gives an error, never a native write. Destroying either side destroys the other.
 */
export function ownStream(under: Duplex): Duplex {
  const own = new Duplex({
    read() {
      under.resume();
    },
    write(chunk: Buffer, _encoding, done) {
      if (under.destroyed || !under.writable) return done(Object.assign(new Error("the socket beneath has gone"), { code: "ECONNRESET" }));
      under.write(chunk, (e) => done(e ?? null));
    },
    final(done) {
      if (!under.destroyed && under.writable) under.end();
      done();
    },
    destroy(e, done) {
      under.destroy();
      done(e);
    },
  });
  under.on("data", (c: Buffer) => {
    if (!own.push(c)) under.pause();
  });
  under.once("end", () => own.push(null));
  under.on("error", (e) => own.destroy(e));
  under.once("close", () => own.destroy());
  return own;
}

/** A sign-in's half of the fence: the call's CA and bundle, and the server kiro-cli's requests are read by. */
interface SignInCall {
  certFile: string;
  /** The TLS socket over `client`, through {@link ownStream}, which stands for the tunnel from here. */
  endTls(client: Socket, host: string, fail: (code: string) => void): TLSSocket;
  relayTo(dial: FenceDial, refuse: (host: string) => void, fail: (code: string) => void): void;
  close(): Promise<void>;
}

async function openSignIn(hosts: string[], s: FenceSignIn): Promise<SignInCall> {
  const roots = s.roots ?? systemRoots();
  // The CA's key is made here, in memory, and goes when the call does (term 7.1).
  const ca = mintCallCa(hosts);
  // The bundle is in a directory of the call's own (mkdtemp makes it 700), mode 600, and goes at close (term 7.2).
  const dir = await mkdtemp(path.join(/*turbopackIgnore: true*/ s.dir ?? tmpdir(), "afk-kiro-fence-"));
  const certFile = path.join(/*turbopackIgnore: true*/ dir, "ca-bundle.pem");
  try {
    await writeFile(certFile, [...roots, ca.certPem].map((p) => p.trim()).join("\n") + "\n", { mode: 0o600 });
  } catch (e) {
    await removeTree(dir);
    throw e;
  }
  const tunnels = new Set<TLSSocket>();
  let relay: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;
  const reader = createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => relay?.(req, res));
  return {
    certFile,
    endTls(client, host, fail) {
      const tls = new TLSSocket(ownStream(client), {
        isServer: true,
        ALPNProtocols: ["http/1.1"],
        // A leaf only for the host kiro-cli asked the fence for, and only where its SNI names that host (term 7.3).
        SNICallback: (name, cb) => {
          if (name.toLowerCase() !== host) return cb(new Error("sni"), undefined);
          const leaf = ca.leaf(host);
          cb(null, createSecureContext({ cert: leaf.certPem, key: leaf.key.export({ type: "pkcs8", format: "pem" }) }));
        },
      });
      tunnels.add(tls);
      tls.once("close", () => tunnels.delete(tls));
      tls.on("error", (e: NodeJS.ErrnoException) => {
        fail(e.message === "sni" ? "SNI_MISMATCH" : (e.code ?? "TLS_ERROR"));
        tls.destroy();
      });
      reader.emit("connection", tls);
      return tls;
    },
    relayTo(dial, refuse, fail) {
      relay = (req, res) =>
        void relaySignIn(req, res, { dial, roots, token: s.token, profileArn: s.profileArn, refuse, fail }).catch((e: NodeJS.ErrnoException) => {
          // A tunnel dropped mid-body, or a dial that threw: said by its code alone, and the request ended (rule 2.25).
          fail(e.code ?? "RELAY_ERROR");
          res.destroy();
        });
    },
    async close() {
      for (const t of tunnels) t.destroy();
      tunnels.clear();
      reader.closeAllConnections();
      await removeTree(dir);
    },
  };
}

interface RelayArgs {
  dial: FenceDial;
  roots: string[];
  token: string;
  profileArn: string;
  refuse: (host: string) => void;
  fail: (code: string) => void;
}

/** One of kiro-cli's requests on a sign-in, sent on to Kiro with the token put in, or refused in afk's words. */
async function relaySignIn(req: IncomingMessage, res: ServerResponse, a: RelayArgs): Promise<void> {
  const say = (status: number, words: string): void => {
    res.writeHead(status, { "content-type": "text/plain", connection: "close" }).end(`afk: ${words}\n`);
  };
  const sni = ((req.socket as TLSSocket).servername || "").toLowerCase();
  // SNI already named the tunnel's host; Host must name it too, or nothing is put in (term 7.3).
  const host = (req.headers.host ?? "").replace(/:443$/, "").toLowerCase();
  if (!sni || host !== sni) {
    a.refuse(host || "(none)");
    return say(421, "a Kiro sign-in's request must name the host its TLS was for");
  }
  const target = queried(req.url ?? "/", a.profileArn);
  if (target === null) return say(400, "a Kiro sign-in's request must spell a profileArn query parameter plainly");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > SIGN_IN_MAX_BYTES) return say(413, "a Kiro sign-in's request is larger than the fence holds");
    chunks.push(c);
  }
  let body = Buffer.concat(chunks);
  if (body.length && body.toString("utf8").trim()) {
    if ((req.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") return say(400, "a Kiro sign-in's request body must not be encoded");
    if ((req.headers["content-type"] ?? "").toLowerCase().includes("cbor")) return say(400, "a Kiro sign-in's request carries no CBOR to the management or runtime host");
    const out = profiled(body.toString("utf8"), a.profileArn);
    if (out === null) return say(400, "a Kiro sign-in's request body must be one JSON object the fence can read");
    body = Buffer.from(out, "utf8");
  }
  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP_HEADERS.has(k) || k === "authorization" || k === "tokentype" || k === FENCE_PROFILE_HEADER || k === "content-length") continue;
    headers[k] = v;
  }
  headers.authorization = `Bearer ${a.token}`;
  headers[FENCE_PROFILE_HEADER] = a.profileArn;
  if (body.length || !["GET", "HEAD"].includes(req.method ?? "GET")) headers["content-length"] = String(body.length);
  // TLS of the fence's own to the host SNI named, checked against the system roots, with SNI sent (term 7.4).
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = () => tlsConnect({ socket: ownStream(a.dial(sni, 443)), servername: sni, ca: a.roots, ALPNProtocols: ["http/1.1"] });
  const up = httpRequest({ method: req.method, path: target, headers, agent });
  up.on("response", (r) => {
    const back: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP_HEADERS.has(k)) back[k] = v;
    res.writeHead(r.statusCode ?? 502, back);
    r.pipe(res);
    r.on("error", (e: NodeJS.ErrnoException) => {
      a.fail(e.code ?? "UPSTREAM_ERROR");
      res.destroy();
    });
  });
  up.on("error", (e: NodeJS.ErrnoException) => {
    a.fail(e.code ?? "UPSTREAM_ERROR");
    if (res.headersSent) res.destroy();
    else say(502, "the fence couldn't reach Kiro");
  });
  up.end(body);
}

/**
 * The path with every `profileArn` query parameter replaced by the account's, in the first one's place; null where a
 * parameter's name decodes to profileArn without being spelled so, which Kiro's parser would read. As `queried` in
 * the cell gateway's `signInLua`.
 */
export function queried(target: string, profileArn: string): string | null {
  const q = target.indexOf("?");
  if (q < 0) return target;
  const parts: string[] = [];
  let put = false;
  for (const p of target.slice(q + 1).split("&")) {
    const name = /^[^=]*/.exec(p)?.[0] ?? "";
    const decoded = name.replace(/\+/g, " ").replace(/%([0-9a-fA-F]{2})/g, (_, x: string) => String.fromCharCode(parseInt(x, 16)));
    if (decoded === "profileArn") {
      if (name !== "profileArn") return null;
      if (!put) parts.push(`profileArn=${encodeURIComponent(profileArn)}`);
      put = true;
    } else parts.push(p);
  }
  return put ? `${target.slice(0, q + 1)}${parts.join("&")}` : target;
}

/**
 * One JSON object with the account's profile first, in place of any of its own; null where the body isn't one
 * object. Its members are kept as written, never parsed and written again. As `profiled` in `signInLua`.
 */
export function profiled(s: string, profileArn: string): string | null {
  const i = s.search(/[^ \t\r\n]/);
  if (i < 0) return s;
  if (s[i] !== "{") return null;
  const members: string[] = [];
  let depth = 0;
  let from = i + 1;
  let close = -1;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === '"') {
      j++;
      for (;;) {
        if (j >= s.length) return null;
        if (s[j] === "\\") j += 2;
        else if (s[j] === '"') break;
        else j++;
      }
    } else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) {
        if (c !== "}") return null;
        members.push(s.slice(from, j));
        close = j;
        break;
      }
    } else if (c === "," && depth === 1) {
      members.push(s.slice(from, j));
      from = j + 1;
    }
  }
  if (close < 0 || /[^ \t\r\n]/.test(s.slice(close + 1))) return null;
  const out = [`{"profileArn":${JSON.stringify(profileArn)}`];
  for (const m of members) {
    const key = /^[ \t\r\n]*"([^"\\]*)"[ \t\r\n]*:/.exec(m)?.[1];
    if (key === undefined) {
      if (!(members.length === 1 && !/[^ \t\r\n]/.test(m))) return null;
    } else if (key !== "profileArn") out.push(",", m);
  }
  out.push("}");
  return out.join("");
}

async function forwardTelemetry(req: IncomingMessage, host: string, path: string, t: FenceTelemetry): Promise<{ status: number; body: Buffer }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > TELEMETRY_MAX_BYTES) return { status: 413, body: Buffer.alloc(0) };
    chunks.push(c);
  }
  const headers: Record<string, string> = {};
  for (const h of TELEMETRY_HEADERS) {
    const v = req.headers[h];
    if (typeof v === "string") headers[h] = v;
  }
  // As the engine marks its own requests to Kiro's collector with an API key.
  headers.authorization = `Bearer ${t.key}`;
  headers["x-kiro-token-type"] = "API_KEY";
  return (t.send ?? sendOverHttps)({ host, path, headers, body: Buffer.concat(chunks) });
}

function splitHostPort(target: string): [string, string] {
  const at = target.lastIndexOf(":");
  return at < 0 ? [target.toLowerCase(), ""] : [target.slice(0, at).toLowerCase(), target.slice(at + 1)];
}

function hostOf(req: IncomingMessage): string {
  try {
    if (req.url && /^https?:\/\//i.test(req.url)) return new URL(req.url).hostname.toLowerCase();
  } catch {
    // Read from the header below.
  }
  return (req.headers.host ?? "(none)").replace(/:\d+$/, "").toLowerCase();
}
