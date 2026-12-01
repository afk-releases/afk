import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { connect as h2Connect } from "node:http2";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect } from "node:tls";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { certKey, GATEWAY, gatewaySizes, noCloudCellBody, parseLogLine, renderGateway, REVOKED_FILE, signInFullWords, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { kiroEntries } from "../src/lib/gateway/orders.ts";
import { placeholderFor } from "../src/lib/gateway/launch.ts";
import { kiroTelemetryHost } from "../src/lib/kiro-fence.ts";

/*
 * AFK-6740: the gateway's own Envoy putting a Kiro account's key in. The
 * whole config `renderGateway` writes runs as it is, the proxy's token check
 * and the account's inspecting listeners included, with only its ports and
 * directories moved here, a test CA's certificates for Kiro's hosts, and the
 * upstream of each Kiro host a stand-in that records what reached it. It
 * shows a session on the Kiro account getting the key in place of the
 * Authorization kiro-cli sent, and a research token naming it the same
 * (AFK-7049); a token naming another account, and an eval token naming the
 * Kiro account, refused both hosts;
 * telemetry, Cognito and download hosts refused; and no Authorization in
 * the access log. The cloud config's two posts on app.kiro.dev are let
 * through with the key, and every other call there refused (AFK-7095).
 * And (AFK-7065) the telemetry listener sending a session's or research's
 * OTLP POSTs on to the account's collector with the key put in, and
 * refusing every other token, method and path.
 *
 * And (AFK-8028) a second Kiro account on its holder's sign-in: its access
 * token in, `tokentype` dropped, and its profile set in the
 * `x-amzn-kiro-profile-arn` header and in each JSON body, overwriting any
 * the request carried, a duplicate's or a nested one's included; a body the
 * gateway can't read as one JSON object refused, and CBOR taken only on the
 * cloud config's posts, as one plain map with no profileArn, a chunked key's
 * included; an encoded body refused; and its telemetry sent with no token-type mark.
 *
 * And (AFK-10541) the cloud config's posts on a sign-in as kiro-cli itself
 * sends them: the profile in `x-kiro-profile-arn` beside `x-kiro-idp:
 * AWSIdC`, for a profile in us-east-1, the one region app.kiro.dev serves;
 * and for a profile in any other region, those posts answered by the
 * gateway as Kiro's cloud config off, with nothing sent upstream.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const REGION = "eu-central-1";
const MANAGEMENT = `management.${REGION}.kiro.dev`;
const RUNTIME = `runtime.${REGION}.kiro.dev`;
const COLLECTOR = kiroTelemetryHost(REGION)!;
/** Kiro's cloud config (AFK-7095): its two posts alone. */
const APP = "app.kiro.dev";
const MANIFEST = "/service/KiroWebBearerService/operation/GetResolvedConfigManifest";
const SLOT = "c1-kiro-slot";
const REAL = "Bearer ksk_fixture_not_a_real_key_0123456789";
const STAND_IN = placeholderFor("KIRO_API_KEY");
/** The sign-in account's slot (AFK-8028): an hour's access token, and the profile Kiro listed at sign-in. */
const SIGNIN_SLOT = "c1-kiro-signin-slot";
const ACCESS = "Bearer aoaFixtureNotARealAccessToken0123456789";
const PROFILE = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/STANDINSIGNIN";
/** A second sign-in, on a profile in us-east-1, whose cloud config app.kiro.dev serves (AFK-10541). */
const US_SLOT = "c1-kiro-signin-us-slot";
const US_ACCESS = "Bearer aoaFixtureNotARealUsAccessToken0123456789";
const US_PROFILE = "arn:aws:codewhisperer:us-east-1:000000000000:profile/STANDINSIGNINUS";

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
let proxyPort = 0;
let telemetryPort = 0;
let ca = "";
let key: KeyObject;
const seen: { host: string; path: string; headers: IncomingHttpHeaders; body: string }[] = [];
afterAll(() => {
  envoy?.kill();
  upstream?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let last: unknown = null;
    const got = await what().catch((e) => void (last = e));
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`timed out: ${String(last)}\n${out.slice(-3000)}`);
    await sleep(250);
  }
}

/** A session's token naming its account (AFK-2758), as the hub signs it. */
function token(session: string, job: string, account: string): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = `afkgw2.${session}.c1.p1.${job}.${account}.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

/** A CONNECT through the proxy, as kiro-cli's HTTPS_PROXY makes it: the status, and the tunnel where it was let through. */
function connect(t: string, host: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const req = request({
      agent: false,
      host: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: `${host}:443`,
      headers: { host: `${host}:443`, "proxy-authorization": `Basic ${Buffer.from(`afk:${t}`).toString("base64")}` },
    });
    req.on("connect", (res, socket) => resolve({ status: res.statusCode!, socket }));
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode!, socket: res.socket });
    });
    req.on("error", reject);
    req.end();
  });
}

/** kiro-cli's call on a Kiro host, through the tunnel, carrying its own Authorization: the status the gateway or the host answered. */
async function call(t: string, host: string, method = "POST", at = "/GetProfile"): Promise<number> {
  const { status, socket } = await connect(t, host);
  if (status !== 200) {
    socket.destroy();
    return status;
  }
  // The request written by hand over TLS in the tunnel, so no proxy setting of this process's and no resolver touches it.
  return new Promise((resolve, reject) => {
    const tls = tlsConnect({ socket, servername: host, ca, ALPNProtocols: ["http/1.1"] }, () => {
      tls.write(
        [`${method} ${at} HTTP/1.1`, `host: ${host}`, `authorization: Bearer ${STAND_IN}`, "tokentype: API_KEY", "content-type: application/json", "content-length: 2", "connection: close", "", "{}"].join("\r\n"),
      );
    });
    let text = "";
    tls.on("data", (d) => (text += d));
    tls.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)));
    tls.on("error", reject);
  });
}

/** A request kiro-cli makes on a Kiro host over HTTP/1.1, its headers and body as given: the status and what came back. */
async function send(t: string, host: string, o: { method?: string; at?: string; headers?: Record<string, string>; body?: string | Buffer }): Promise<{ status: number; text: string }> {
  const { status, socket } = await connect(t, host);
  if (status !== 200) {
    socket.destroy();
    return { status, text: "" };
  }
  const body = typeof o.body === "string" ? Buffer.from(o.body) : (o.body ?? Buffer.alloc(0));
  const headers = { host, authorization: `Bearer ${STAND_IN}`, tokentype: "API_KEY", ...(o.headers ?? {}), "content-length": String(body.length), connection: "close" };
  return new Promise((resolve, reject) => {
    const tls = tlsConnect({ socket, servername: host, ca, ALPNProtocols: ["http/1.1"] }, () => {
      tls.write([`${o.method ?? "POST"} ${o.at ?? "/"} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n"));
      tls.write(body);
    });
    let text = "";
    tls.on("data", (d) => (text += d));
    tls.on("end", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0), text }));
    tls.on("error", reject);
  });
}

/** The same over HTTP/2, as kiro-cli's client speaks where TLS offers it, with no content-length. */
async function sendH2(t: string, host: string, body: string): Promise<number> {
  const { status, socket } = await connect(t, host);
  if (status !== 200) {
    socket.destroy();
    return status;
  }
  const tls = await new Promise<import("node:tls").TLSSocket>((resolve, reject) => {
    const s = tlsConnect({ socket, servername: host, ca, ALPNProtocols: ["h2"] }, () => resolve(s));
    s.on("error", reject);
  });
  const session = h2Connect(`https://${host}`, { createConnection: () => tls });
  try {
    return await new Promise<number>((resolve, reject) => {
      const req = session.request({ ":method": "POST", ":path": "/GenerateAssistantResponse", authorization: `Bearer ${STAND_IN}`, tokentype: "API_KEY", "content-type": "application/x-amz-json-1.0" });
      req.on("response", (h) => {
        req.resume();
        req.on("end", () => resolve(Number(h[":status"])));
      });
      req.on("error", reject);
      req.end(body);
    });
  } finally {
    session.close();
  }
}

/** The engine's OTLP exporter's request to its endpoint, the telemetry listener, with the session's token as its bearer. */
function otlp(t: string | null, path: string, method = "POST", host = "afk-cell-gateway", extra: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const body = method === "GET" ? "" : '{"resourceMetrics":[]}';
    const req = request(
      {
        agent: false,
        host: "127.0.0.1",
        port: telemetryPort,
        method,
        path,
        headers: { host, "content-type": "application/json", "x-kiro-machineid": "machine-1", ...extra, ...(t ? { authorization: `Bearer ${t}` } : {}), "content-length": String(body.length) },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode!);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe.skipIf(!runnable)("the gateway's Envoy puts a Kiro account's key in (AFK-6740)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-kiro-envoy-"));
    upstream = createServer((req, res) => {
      let body = "";
      req.setEncoding("latin1");
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ host: req.headers.host ?? "", path: req.url ?? "", headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    const upPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    // A test CA, and each Kiro host's certificate from it, as cert-manager would issue afk's CA's.
    const certs = path.join(dir, "certs");
    mkdirSync(certs);
    const ssl = (...args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, stdio: "pipe" });
      if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
    };
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
    ca = readFileSync(path.join(dir, "ca.crt"), "utf8");
    for (const host of [MANAGEMENT, RUNTIME, APP]) {
      const k = path.join(certs, `${certKey(host)}.key`);
      ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", k, "-out", "leaf.csr", "-subj", `/CN=${host}`);
      writeFileSync(path.join(dir, "san.ext"), `subjectAltName=DNS:${host}\n`);
      ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", path.join(certs, `${certKey(host)}.crt`), "-days", "1", "-extfile", "san.ext");
    }

    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    key = pair.privateKey;
    const orders: GatewayOrders = {
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: [],
      credentials: [],
      clients: [
        {
          id: "c1",
          model: null,
          products: [
            { id: "p1", open: false, entries: [] },
            { id: "p1", job: "research", open: true, entries: [] },
            { id: "p1", job: "eval", open: false, entries: [] },
          ],
          accounts: [{ account: "acct-api", header: "x-api-key", credential: "c1-claude-api" }],
          kiro: [
            { account: "acct-kiro", entries: kiroEntries(REGION, SLOT), telemetry: { host: COLLECTOR, credential: SLOT } },
            { account: "acct-signin", entries: kiroEntries(REGION, SIGNIN_SLOT, PROFILE), telemetry: { host: COLLECTOR, credential: SIGNIN_SLOT, signIn: true } },
            // Its region's hosts are this file's, so only app.kiro.dev reads its profile's region.
            { account: "acct-signin-us", entries: kiroEntries(REGION, US_SLOT, US_PROFILE), telemetry: { host: COLLECTOR, credential: US_SLOT, signIn: true } },
          ],
        },
      ],
    };
    const r = renderGateway(orders, new Set([MANAGEMENT, RUNTIME, APP]), new Set([SLOT, SIGNIN_SLOT, US_SLOT, "c1-claude-api"]));
    expect(r.routing.kiro).toEqual([`${APP}:443`, `${MANAGEMENT}:443`, `${RUNTIME}:443`]);
    const config = path.join(dir, "config");
    const creds = path.join(dir, "creds");
    mkdirSync(config);
    mkdirSync(creds);
    writeFileSync(path.join(creds, SLOT), REAL);
    writeFileSync(path.join(creds, SIGNIN_SLOT), ACCESS);
    writeFileSync(path.join(creds, US_SLOT), US_ACCESS);
    writeFileSync(path.join(creds, "c1-claude-api"), "sk-ant-api-not-a-key");
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    let next = base;
    // The revocations (AFK-7821) beside the config, where the Lua's path to them is moved.
    for (const [name, text] of Object.entries({ ...r.files, [REVOKED_FILE]: r.revoked })) {
      if (!name.endsWith(".yaml")) {
        writeFileSync(path.join(config, name), text);
        continue;
      }
      const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.credentials, creds).replaceAll(GATEWAY.certificates, certs).replaceAll(GATEWAY.revoked, config));
      const walk = (o: any): void => {
        if (!o || typeof o !== "object") return;
        if (o.socket_address?.port_value !== undefined) {
          if (o.socket_address.port_value === GATEWAY.proxyPort) proxyPort = next;
          if (o.socket_address.port_value === GATEWAY.telemetryPort) telemetryPort = next;
          o.socket_address.port_value = next++;
        }
        for (const x of Object.values(o)) walk(x);
      };
      walk(v);
      if (name === "envoy.yaml") ownHeap(v);
      if (name === "cds.yaml") {
        // Kiro's hosts, here: the stand-in, over plain HTTP.
        v.resources = v.resources.map((c: any) =>
          c.name.startsWith("up-") && c.name.includes("kiro")
            ? {
                "@type": c["@type"],
                name: c.name,
                connect_timeout: "2s",
                // Named as the real one's endpoint, so a route's host rewrite reads as it would there.
                load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { hostname: c.transport_socket.typed_config.sni, address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] },
              }
            : c,
        );
      }
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    // One worker, so every tunnel shares its pools, as overlapping ones on a busy replica do (AFK-5358).
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    await until(async () => ((await call(token("s0", "do", "acct-kiro"), MANAGEMENT)) === 200 ? true : undefined), 30_000);
  }, 60_000);

  it("overwrites the Authorization kiro-cli sent with the account's key, on both its hosts, for a token naming the account", { timeout: 30_000 }, async () => {
    const at = seen.length;
    expect(await call(token("s1", "do", "acct-kiro"), MANAGEMENT)).toBe(200);
    expect(await call(token("s1", "do", "acct-kiro"), RUNTIME)).toBe(200);
    const got = seen.slice(at);
    expect(got.map((s) => s.path)).toEqual(["/GetProfile", "/GetProfile"]);
    for (const s of got) {
      // One Authorization, the key's: the stand-in kiro-cli sent never passes through, and nothing of afk's own does.
      expect(s.headers.authorization).toBe(REAL);
      expect(JSON.stringify(s.headers)).not.toContain(STAND_IN);
      expect(s.headers["proxy-authorization"]).toBeUndefined();
      expect(s.headers["x-afk-account"]).toBeUndefined();
      expect(s.headers.tokentype).toBe("API_KEY");
    }
  });

  it("puts the key in for a research token naming the Kiro account, overwriting the Authorization kiro-cli sent (AFK-7049)", { timeout: 30_000 }, async () => {
    const at = seen.length;
    expect(await call(token("s3", "research", "acct-kiro"), MANAGEMENT)).toBe(200);
    expect(await call(token("s3", "research", "acct-kiro"), RUNTIME)).toBe(200);
    const got = seen.slice(at);
    expect(got).toHaveLength(2);
    for (const s of got) {
      expect(s.headers.authorization).toBe(REAL);
      expect(JSON.stringify(s.headers)).not.toContain(STAND_IN);
    }
  });

  it("refuses a token naming another account, a research token naming none, and an eval token naming the Kiro account", { timeout: 30_000 }, async () => {
    const at = seen.length;
    for (const host of [MANAGEMENT, RUNTIME]) {
      expect(await call(token("s2", "do", "acct-api"), host)).toBe(403);
      expect(await call(token("s5", "research", "acct-api"), host)).toBe(403);
      expect(await call(token("s4", "eval", "acct-kiro"), host)).toBe(403);
    }
    expect(seen.length).toBe(at);
  });

  it("refuses the Kiro session telemetry, Cognito, download and every other Kiro host", { timeout: 30_000 }, async () => {
    const t = token("s5", "do", "acct-kiro");
    for (const host of [
      `telemetry.${REGION}.kiro.dev`,
      "telemetry.us-east-1.kiro.dev",
      "cognito-identity.us-east-1.amazonaws.com",
      `cognito-identity.${REGION}.amazonaws.com`,
      "prod.download.cli.kiro.dev",
      "desktop-release.q.us-east-1.amazonaws.com",
      "management.us-east-1.kiro.dev",
      "runtime.us-east-1.kiro.dev",
      "management.us-gov-east-1.kiro.dev",
    ]) {
      expect(await call(t, host), host).toBe(403);
    }
  });

  it("sends a session's and research's OTLP POSTs on to the account's collector with its key (AFK-7065)", { timeout: 30_000 }, async () => {
    const at = seen.length;
    expect(await otlp(token("s7", "do", "acct-kiro"), "/v1/metrics")).toBe(200);
    expect(await otlp(token("s7", "do", "acct-kiro"), "/v1/traces")).toBe(200);
    expect(await otlp(token("s8", "research", "acct-kiro"), "/v1/metrics")).toBe(200);
    const got = seen.slice(at);
    expect(got.map((s) => [s.host, s.path])).toEqual([
      [COLLECTOR, "/v1/metrics"],
      [COLLECTOR, "/v1/traces"],
      [COLLECTOR, "/v1/metrics"],
    ]);
    for (const s of got) {
      // The key in place of the session's token, marked as the engine marks it, its machine id kept, and nothing of afk's.
      expect(s.headers.authorization).toBe(REAL);
      expect(s.headers["x-kiro-token-type"]).toBe("API_KEY");
      expect(s.headers["x-kiro-machineid"]).toBe("machine-1");
      expect(JSON.stringify(s.headers)).not.toContain("afkgw2.");
      for (const h of ["x-afk-session", "x-afk-account", "x-afk-client", "x-afk-job"]) expect(s.headers[h]).toBeUndefined();
    }
  });

  it("refuses the telemetry listener to any other token, method or path (AFK-7065)", { timeout: 30_000 }, async () => {
    const at = seen.length;
    expect(await otlp(null, "/v1/metrics")).toBe(401);
    expect(await otlp(token("s9", "do", "acct-api"), "/v1/metrics")).toBe(403);
    expect(await otlp(token("s9", "eval", "acct-kiro"), "/v1/metrics")).toBe(403);
    expect(await otlp(token("s9", "check", "acct-kiro"), "/v1/metrics")).toBe(401);
    expect(await otlp(token("s9", "do", "acct-kiro"), "/v1/logs")).toBe(403);
    expect(await otlp(token("s9", "do", "acct-kiro"), "/v1/metrics", "GET")).toBe(403);
    expect(await otlp(token("s9", "do", "acct-kiro"), "/GetProfile")).toBe(403);
    // A Host the request names is not where it goes: the account's collector, or nowhere.
    expect(await otlp(token("s9", "do", "acct-kiro"), "/v1/metrics", "POST", "telemetry.us-east-1.kiro.dev")).toBe(200);
    expect(seen.slice(at).map((s) => s.host)).toEqual([COLLECTOR]);
  });

  it("passes the cloud config's two posts on app.kiro.dev with the key, and refuses every other call there and every other token (AFK-7095)", { timeout: 30_000 }, async () => {
    const at = seen.length;
    const t = token("s7", "do", "acct-kiro");
    expect(await call(t, APP, "POST", MANIFEST)).toBe(200);
    expect(await call(t, APP, "POST", "/service/KiroWebBearerService/operation/GetResolvedConfigContents")).toBe(200);
    const got = seen.slice(at);
    expect(got.map((s) => s.path)).toEqual([MANIFEST, "/service/KiroWebBearerService/operation/GetResolvedConfigContents"]);
    for (const s of got) expect(s.headers.authorization).toBe(REAL);
    const before = seen.length;
    expect(await call(t, APP, "GET", MANIFEST)).toBe(403);
    expect(await call(t, APP, "POST", "/service/KiroWebBearerService/operation/ListMemoryChanges")).toBe(403);
    expect(await call(t, APP, "POST", "/service/KiroWebBearerService/operation/GetUserSettings")).toBe(403);
    expect(await call(token("s8", "research", "acct-kiro"), APP, "POST", MANIFEST)).toBe(403);
    expect(await call(token("s9", "eval", "acct-kiro"), APP, "POST", MANIFEST)).toBe(403);
    expect(await call(token("s10", "do", "acct-api"), APP, "POST", MANIFEST)).toBe(403);
    expect(seen.length).toBe(before);
  });

  it("puts a sign-in's access token in on both its hosts, drops tokentype, and sets its profile in header and body, overwriting the request's (AFK-8028)", { timeout: 30_000 }, async () => {
    const t = token("s20", "do", "acct-signin");
    const body = JSON.stringify({ conversationState: { profileArn: "nested-kept", history: [{ a: "}{,\"profileArn\":" }] }, profileArn: "arn:aws:codewhisperer:us-east-1:111111111111:profile/THEIRS", n: 1 });
    for (const host of [MANAGEMENT, RUNTIME]) {
      const at = seen.length;
      const r = await send(t, host, { at: "/GenerateAssistantResponse", headers: { "content-type": "application/x-amz-json-1.0", "x-amzn-kiro-profile-arn": "arn:aws:codewhisperer:us-east-1:111111111111:profile/THEIRS" }, body });
      expect(r.status, r.text).toBe(200);
      const [s] = seen.slice(at);
      expect(s.headers.authorization).toBe(ACCESS);
      expect(s.headers.tokentype).toBeUndefined();
      expect(s.headers["x-amzn-kiro-profile-arn"]).toBe(PROFILE);
      expect(JSON.stringify(s.headers)).not.toContain(STAND_IN);
      expect(Number(s.headers["content-length"])).toBe(Buffer.byteLength(s.body));
      const got = JSON.parse(s.body);
      expect(got.profileArn).toBe(PROFILE);
      // Only the top level is the request's own profile: what sits inside, and every other member, stays as it was.
      expect(got.conversationState).toEqual(JSON.parse(body).conversationState);
      expect(got.n).toBe(1);
      expect(s.body).not.toContain("THEIRS");
    }
  });

  it("overwrites a duplicate profileArn, and sets one where the body had none or was empty (AFK-8028)", { timeout: 30_000 }, async () => {
    const t = token("s21", "do", "acct-signin");
    const at = seen.length;
    expect((await send(t, RUNTIME, { headers: { "content-type": "application/json" }, body: '{"profileArn":"a", "x":[1,{"y":2}] ,"profileArn" : "b"}' })).status).toBe(200);
    expect((await send(t, RUNTIME, { headers: { "content-type": "application/json" }, body: " { } " })).status).toBe(200);
    expect((await send(t, MANAGEMENT, { headers: { "content-type": "application/json" }, body: "" })).status).toBe(200);
    expect((await send(t, MANAGEMENT, { method: "GET", at: "/ListAvailableModels" })).status).toBe(200);
    const got = seen.slice(at);
    expect(got.map((s) => s.body)).toEqual([`{"profileArn":"${PROFILE}", "x":[1,{"y":2}] }`, `{"profileArn":"${PROFILE}"}`, "", ""]);
    for (const s of got) {
      expect(s.headers["x-amzn-kiro-profile-arn"]).toBe(PROFILE);
      expect(s.headers.tokentype).toBeUndefined();
      expect(s.headers.authorization).toBe(ACCESS);
    }
  });

  it("replaces a sign-in's profileArn query parameter with the account's, and refuses one spelled with an escape (AFK-8028)", { timeout: 30_000 }, async () => {
    const t = token("s25", "do", "acct-signin");
    const at = seen.length;
    expect((await send(t, MANAGEMENT, { method: "GET", at: "/ListAvailableModels?origin=CLI&profileArn=theirs&profileArn=again&x=1" })).status).toBe(200);
    expect((await send(t, MANAGEMENT, { method: "GET", at: "/ListAvailableModels?origin=CLI" })).status).toBe(200);
    for (const at of ["/ListAvailableModels?profile%41rn=theirs", "/ListAvailableModels?x=1&profileAr%6e=theirs", "/ListAvailableModels?%70rofileArn=theirs"]) {
      const r = await send(t, MANAGEMENT, { method: "GET", at });
      expect(r.status, at).toBe(400);
    }
    const got = seen.slice(at);
    expect(got.map((s) => s.path)).toEqual([`/ListAvailableModels?origin=CLI&profileArn=${encodeURIComponent(PROFILE)}&x=1`, "/ListAvailableModels?origin=CLI"]);
  });

  it("refuses a sign-in's body it can't read as one JSON object, an escaped key's and CBOR's off the cloud config included (AFK-8028)", { timeout: 30_000 }, async () => {
    const t = token("s22", "do", "acct-signin");
    const at = seen.length;
    for (const body of [
      '{"profile\\u0041rn":"arn:aws:codewhisperer:us-east-1:111111111111:profile/THEIRS"}',
      '{"a":1}{"profileArn":"b"}',
      '[{"profileArn":"b"}]',
      '{"a":1,}',
      '{"a":"unclosed}',
      '{"a":[1}',
      "profileArn=b",
    ]) {
      const r = await send(t, RUNTIME, { headers: { "content-type": "application/json" }, body });
      expect(r.status, body).toBe(400);
      expect(r.text).toContain("afk: a Kiro sign-in's request body must be one JSON object");
    }
    expect((await send(t, RUNTIME, { headers: { "content-type": "application/cbor" }, body: Buffer.from([0xa1, 0x61, 0x61, 0x01]) })).status).toBe(400);
    expect(seen.length).toBe(at);
  });

  it("takes a sign-in's CBOR post to the cloud config with kiro-cli's own headers alone, and its JSON there rewritten (AFK-8028, AFK-10541)", { timeout: 30_000 }, async () => {
    const t = token("s23", "do", "acct-signin-us");
    const cbor = Buffer.from([0xa1, 0x64, ...Buffer.from("name"), 0x61, 0x78]);
    const theirs = Buffer.from([0xa1, 0x6a, ...Buffer.from("profileArn"), 0x61, 0x78]);
    // Values the walk steps over: an indefinite array, a nested map, a tag and a double.
    const rich = Buffer.from([0xa2, 0x64, ...Buffer.from("name"), 0x9f, 0x01, 0xa1, 0x61, 0x6b, 0xc1, 0x00, 0xff, 0x61, 0x6e, 0xfb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0]);
    const at = seen.length;
    expect((await send(t, APP, { at: MANIFEST, headers: { "content-type": "application/cbor", "smithy-protocol": "rpc-v2-cbor" }, body: cbor })).status).toBe(200);
    expect((await send(t, APP, { at: MANIFEST, headers: { "content-type": "application/cbor", "content-encoding": "identity" }, body: rich })).status).toBe(200);
    // A profileArn of the request's is refused however the CBOR spells it, as is anything the walk can't read.
    const chunked = Buffer.from([0xa1, 0x7f, 0x67, ...Buffer.from("profile"), 0x63, ...Buffer.from("Arn"), 0xff, 0x61, 0x78]);
    const second = Buffer.from([0xa2, 0x64, ...Buffer.from("name"), 0x61, 0x78, 0x6a, ...Buffer.from("profileArn"), 0x61, 0x78]);
    for (const [label, body] of [
      ["key", theirs],
      ["chunked key", chunked],
      ["second key", second],
      ["indefinite map", Buffer.from([0xbf, 0x64, ...Buffer.from("name"), 0x61, 0x78, 0xff])],
      ["tagged key", Buffer.from([0xa1, 0xc0, 0x64, ...Buffer.from("name"), 0x61, 0x78])],
      ["trailing", Buffer.concat([cbor, Buffer.from([0x00])])],
      ["short", cbor.subarray(0, cbor.length - 1)],
      ["JSON", Buffer.from('{"profileArn":"theirs"}')],
    ] as const) {
      expect((await send(t, APP, { at: MANIFEST, headers: { "content-type": "application/cbor" }, body })).status, label).toBe(400);
    }
    // An encoded body is refused before it's read, CBOR's and JSON's alike.
    for (const [ct, body] of [["application/cbor", theirs], ["application/json", Buffer.from('{"profileArn":"theirs"}')]] as const) {
      const r = await send(t, APP, { at: MANIFEST, headers: { "content-type": ct, "content-encoding": "gzip" }, body: gzipSync(body) });
      expect(r.status, ct).toBe(400);
      expect(r.text).toContain("must not be encoded");
    }
    expect((await send(t, RUNTIME, { headers: { "content-type": "application/json", "content-encoding": "gzip" }, body: gzipSync('{"a":1}') })).status).toBe(400);
    expect((await send(t, APP, { at: MANIFEST, headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(200);
    expect((await send(t, APP, { at: "/service/KiroWebBearerService/operation/GetUserSettings", headers: { "content-type": "application/cbor" }, body: cbor })).status).toBe(403);
    const got = seen.slice(at);
    expect(got).toHaveLength(3);
    expect(Buffer.from(got[0].body, "latin1").equals(cbor)).toBe(true);
    expect(Buffer.from(got[1].body, "latin1").equals(rich)).toBe(true);
    expect(got[2].body).toBe(`{"profileArn":"${US_PROFILE}"}`);
    for (const s of got) {
      expect(s.headers.authorization).toBe(US_ACCESS);
      expect(s.headers.tokentype).toBeUndefined();
      // As kiro-cli 3.2.1 sends an Identity Center sign-in to Kiro's web service (`bffHeaders`), and no other profile header.
      expect(s.headers["x-kiro-profile-arn"]).toBe(US_PROFILE);
      expect(s.headers["x-kiro-idp"]).toBe("AWSIdC");
      expect(s.headers["x-amzn-kiro-profile-arn"]).toBeUndefined();
    }
    // A request's own profile and provider headers there are overwritten, and its runtime header dropped.
    const before = seen.length;
    const own = { "content-type": "application/cbor", "x-kiro-profile-arn": "theirs", "x-kiro-idp": "Google", "x-amzn-kiro-profile-arn": "theirs" };
    expect((await send(t, APP, { at: MANIFEST, headers: own, body: cbor })).status).toBe(200);
    expect(seen[before].headers["x-kiro-profile-arn"]).toBe(US_PROFILE);
    expect(seen[before].headers["x-kiro-idp"]).toBe("AWSIdC");
    expect(seen[before].headers["x-amzn-kiro-profile-arn"]).toBeUndefined();
    // The runtime's calls on the same sign-in keep the runtime's header.
    expect((await send(t, RUNTIME, { headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(200);
    expect(seen[before + 1].headers["x-amzn-kiro-profile-arn"]).toBe(US_PROFILE);
    expect(seen[before + 1].headers["x-kiro-idp"]).toBeUndefined();
  });

  it("answers a sign-in's cloud config posts itself as cloud config off where its profile's region has no cell, sending nothing (AFK-10541)", { timeout: 30_000 }, async () => {
    const t = token("s23b", "do", "acct-signin");
    const cbor = Buffer.from([0xa1, 0x64, ...Buffer.from("name"), 0x61, 0x78]);
    const at = seen.length;
    for (const op of ["GetResolvedConfigManifest", "GetResolvedConfigContents"]) {
      const r = await send(t, APP, { at: `/service/KiroWebBearerService/operation/${op}`, headers: { "content-type": "application/cbor", "smithy-protocol": "rpc-v2-cbor" }, body: cbor });
      expect(r.status, op).toBe(403);
      // The text read back is UTF-8, so the body is held by its length and the exception it names.
      const head = r.text.slice(0, r.text.indexOf("\r\n\r\n")).toLowerCase();
      expect(head).toContain("content-type: application/cbor");
      expect(head).toContain("smithy-protocol: rpc-v2-cbor");
      expect(head).toContain(`content-length: ${noCloudCellBody().length}`);
      expect(r.text).toContain("com.amazon.kirowebportalservice#CloudConfigNotEnabledException");
    }
    // Every other call there is the route's to refuse, as before.
    expect((await send(t, APP, { at: "/service/KiroWebBearerService/operation/GetUserSettings", headers: { "content-type": "application/cbor" }, body: cbor })).status).toBe(403);
    expect(seen.length).toBe(at);
  });

  it("rewrites a sign-in's body over HTTP/2 and past a megabyte (AFK-8028)", { timeout: 30_000 }, async () => {
    const t = token("s24", "do", "acct-signin");
    const big = JSON.stringify({ profileArn: "theirs", history: "x".repeat(3 * 1024 * 1024) });
    const at = seen.length;
    expect(await sendH2(t, RUNTIME, '{"profileArn":"theirs","a":1}')).toBe(200);
    expect((await send(t, RUNTIME, { headers: { "content-type": "application/json" }, body: big })).status).toBe(200);
    const got = seen.slice(at);
    expect(JSON.parse(got[0].body)).toEqual({ profileArn: PROFILE, a: 1 });
    expect(got[0].headers.tokentype).toBeUndefined();
    expect(got[0].headers.authorization).toBe(ACCESS);
    expect(JSON.parse(got[1].body).profileArn).toBe(PROFILE);
    expect(got[1].body.length).toBe(big.length - "theirs".length + PROFILE.length);
  });

  it("takes a sign-in's body past the 16 MiB it once held, and answers one past a sixteenth of the pod's memory 413 in words (AFK-8988)", { timeout: 60_000 }, async () => {
    const t = token("s26", "do", "acct-signin");
    const { signInBufferBytes } = gatewaySizes();
    const body = (bytes: number) => JSON.stringify({ profileArn: "theirs", history: "x".repeat(bytes - 40) });
    const at = seen.length;
    expect((await send(t, RUNTIME, { headers: { "content-type": "application/json" }, body: body(20 * 1024 * 1024) })).status).toBe(200);
    expect(seen.length).toBe(at + 1);
    const past = await send(t, RUNTIME, { headers: { "content-type": "application/json" }, body: body(signInBufferBytes + 1024) });
    expect(past.status).toBe(413);
    expect(past.text).toContain(signInFullWords(signInBufferBytes));
    expect(seen.length).toBe(at + 1);
  });

  it("leaves a key's requests as they were: tokentype kept, no profile set, the body untouched (AFK-8028)", { timeout: 30_000 }, async () => {
    const at = seen.length;
    const body = '{"profileArn":"theirs","a":1}';
    expect((await send(token("s25", "do", "acct-kiro"), RUNTIME, { headers: { "content-type": "application/json" }, body })).status).toBe(200);
    const [s] = seen.slice(at);
    expect(s.headers.authorization).toBe(REAL);
    expect(s.headers.tokentype).toBe("API_KEY");
    expect(s.headers["x-amzn-kiro-profile-arn"]).toBeUndefined();
    expect(s.body).toBe(body);
  });

  it("refuses a sign-in's hosts to a token naming the key's account, and the key's to one naming the sign-in (AFK-8028)", { timeout: 30_000 }, async () => {
    const at = seen.length;
    expect((await send(token("s26", "do", "acct-kiro"), RUNTIME, { body: "{}" })).status).toBe(200);
    expect((await send(token("s27", "eval", "acct-signin"), RUNTIME, { body: "{}" })).status).toBe(403);
    expect((await send(token("s28", "do", "acct-api"), RUNTIME, { body: "{}" })).status).toBe(403);
    const got = seen.slice(at);
    expect(got).toHaveLength(1);
    expect(got[0].headers.authorization).toBe(REAL);
  });

  it("sends a sign-in's OTLP POSTs on with its access token and no token-type mark (AFK-8028)", { timeout: 30_000 }, async () => {
    const at = seen.length;
    expect(await otlp(token("s29", "do", "acct-signin"), "/v1/metrics", "POST", "afk-cell-gateway", { "x-kiro-token-type": "API_KEY" })).toBe(200);
    const [s] = seen.slice(at);
    expect(s.host).toBe(COLLECTOR);
    expect(s.headers.authorization).toBe(ACCESS);
    expect(s.headers["x-kiro-token-type"]).toBeUndefined();
  });

  it("logs each request at an inner listener under the session that made it, one after another (AFK-5358)", { timeout: 30_000 }, async () => {
    const order = ["s11", "s12", "s11", "s12"];
    for (const s of order) {
      expect(await call(token(s, "do", "acct-kiro"), RUNTIME, "POST", "/AFK-5358")).toBe(200);
      expect(await otlp(token(s, "research", "acct-kiro"), "/v1/traces")).toBe(200);
    }
    const ours = (layer: string, p: string) => out.split("\n").map((l) => parseLogLine(l)).filter((l) => l?.layer === layer && l.path === p && (l.session === "s11" || l.session === "s12"));
    const [inspect, telemetry] = await until(async () => {
      const [i, t] = [ours("inspect", "/AFK-5358"), ours("telemetry", "/v1/traces")];
      return i.length >= 4 && t.length >= 4 ? [i, t] : undefined;
    }, 15_000);
    expect(inspect.map((l) => [l!.session, l!.job])).toEqual(order.map((s) => [s, "do"]));
    expect(telemetry.map((l) => [l!.session, l!.job])).toEqual(order.map((s) => [s, "research"]));
  });

  it("logs tunnels opened while another is open under their own sessions (AFK-5358)", { timeout: 30_000 }, async () => {
    // s13's tunnel stands open, its TLS up and no request sent yet, while s14 and s15 make theirs.
    const { status, socket } = await connect(token("s13", "do", "acct-kiro"), RUNTIME);
    expect(status).toBe(200);
    const tls = await new Promise<import("node:tls").TLSSocket>((resolve, reject) => {
      const t = tlsConnect({ socket, servername: RUNTIME, ca, ALPNProtocols: ["http/1.1"] }, () => resolve(t));
      t.on("error", reject);
    });
    expect(await Promise.all([call(token("s14", "do", "acct-kiro"), RUNTIME, "POST", "/AFK-5358-open"), call(token("s15", "do", "acct-kiro"), RUNTIME, "POST", "/AFK-5358-open")])).toEqual([200, 200]);
    const first = await new Promise<string>((resolve, reject) => {
      let text = "";
      tls.on("data", (d) => (text += d));
      tls.on("end", () => resolve(text));
      tls.on("error", reject);
      tls.write([`POST /AFK-5358-open HTTP/1.1`, `host: ${RUNTIME}`, "content-type: application/json", "content-length: 2", "connection: close", "", "{}"].join("\r\n"));
    });
    expect(first).toMatch(/^HTTP\/1\.1 200/);
    const rows = await until(async () => {
      const r = out.split("\n").map((l) => parseLogLine(l)).filter((l) => l?.layer === "inspect" && l.path === "/AFK-5358-open");
      return r.length >= 3 ? r : undefined;
    }, 15_000);
    expect(rows.map((l) => l!.session).sort()).toEqual(["s13", "s14", "s15"]);
  });

  it("logs no Authorization, the key's or kiro-cli's", { timeout: 30_000 }, async () => {
    await call(token("s6", "do", "acct-kiro"), MANAGEMENT);
    // Its lines reach stdout at Envoy's flush interval, about 10 s here; one names the session.
    await until(async () => (out.includes("s6") ? true : undefined), 10_000);
    expect(out).toContain('"s1"');
    expect(out).not.toContain("ksk_");
    expect(out).not.toContain("aoa");
    expect(out).not.toContain("conversationState");
    expect(out).not.toContain(STAND_IN);
    // A bearer's scheme and value, never the word in the cloud config's path (`KiroWebBearerService`).
    expect(out.toLowerCase()).not.toMatch(/bearer\s/);
    expect(out).not.toContain("afkgw2.");
  });
});
