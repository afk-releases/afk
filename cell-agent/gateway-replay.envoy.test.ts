import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createServer as createTlsServer, connect as tlsConnect, type Server as TlsServer } from "node:tls";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { certKey, GATEWAY, REVOKED_FILE, renderGateway, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { replayVariant } from "../src/lib/gateway/orders.ts";

/*
 * AFK-11362: a journey replay's pod through the gateway's own Envoy, with
 * the replay variant `replayVariant` builds for a product with two staging
 * places: an afk hub's, whose host is inspected with the hub's driver token
 * put in `authorization`, and the product's own server's, whose host is
 * tunnelled with nothing put in. The whole config `renderGateway` writes runs
 * as it is, with only its ports and directories moved here. The hub's host
 * goes to a stand-in over plain HTTP, and every tunnel to a stand-in for the
 * product's server, speaking TLS with a certificate of its own; each records
 * the Authorization it was sent. The replay's own header reaches the
 * product's server as sent, the hub's place gets the driver token, and any
 * other host, or another job's token on either place, is refused.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const HUB = "stg-hub.example.test";
const OWN = "stg.acme.example";
const DRIVER = "c1-p1-env-stg-hub";
const DRIVER_VALUE = "Bearer afkenv1.fixture-driver-token";
const TILL = "Bearer till-fixture-token";

let dir = "";
let envoy: ChildProcess | null = null;
let hubUp: Server | null = null;
let ownUp: TlsServer | null = null;
let out = "";
let proxyPort = 0;
let ca = "";
let ownCa = "";
let key: KeyObject;
const seen: { at: "hub" | "own"; auth: string | null }[] = [];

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

function token(session: string, job: string): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = `afkgw1.${session}.c1.p1.${job}.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

function connect(t: string, host: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const req = request({ agent: false, host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: `${host}:443`, headers: { host: `${host}:443`, "proxy-authorization": `Basic ${Buffer.from(`afk:${t}`).toString("base64")}` } });
    req.on("connect", (res, socket) => resolve({ status: res.statusCode!, socket }));
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode!, socket: res.socket });
    });
    req.on("error", reject);
    req.end();
  });
}

/** A request through the proxy as the replay's browser makes it, with its own Authorization: the status, and what each stand-in was sent. */
async function send(t: string, host: string, trust: string): Promise<{ status: number; sent?: { at: string; auth: string | null } }> {
  const before = seen.length;
  const { status, socket } = await connect(t, host);
  if (status !== 200) {
    socket.destroy();
    return { status };
  }
  const got = await new Promise<number>((resolve, reject) => {
    const tls = tlsConnect({ socket, servername: host, ca: trust, ALPNProtocols: ["http/1.1"] }, () => {
      tls.write([`GET /api/device HTTP/1.1`, `host: ${host}`, `authorization: ${TILL}`, "connection: close", "", ""].join("\r\n"));
    });
    let text = "";
    tls.on("data", (d) => (text += d));
    tls.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)));
    tls.on("error", reject);
  });
  const reached = seen.slice(before);
  return { status: got, ...(reached.length ? { sent: reached[0] } : {}) };
}

describe.skipIf(!runnable)("a replay's pod meets an afk hub's place signed in and a product's own server as it sent (AFK-11362)", () => {
  afterAll(() => {
    envoy?.kill();
    hubUp?.close();
    ownUp?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-replay-envoy-"));
    const ssl = (...args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, stdio: "pipe" });
      if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
    };
    const certs = path.join(dir, "certs");
    mkdirSync(certs);
    // afk's CA, which signs what the gateway inspects: the hub's host.
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
    ca = readFileSync(path.join(dir, "ca.crt"), "utf8");
    const leaf = (host: string, keyOut: string, crtOut: string, caName: string) => {
      ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", keyOut, "-out", "leaf.csr", "-subj", `/CN=${host}`);
      writeFileSync(path.join(dir, "san.ext"), `subjectAltName=DNS:${host}\n`);
      ssl("x509", "-req", "-in", "leaf.csr", "-CA", `${caName}.crt`, "-CAkey", `${caName}.key`, "-CAcreateserial", "-out", crtOut, "-days", "1", "-extfile", "san.ext");
    };
    leaf(HUB, path.join(certs, `${certKey(HUB)}.key`), path.join(certs, `${certKey(HUB)}.crt`), "ca");
    // The product's own server's CA, which afk never holds: a tunnel ends TLS there, not at the gateway.
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "own.key", "-out", "own.crt", "-days", "1", "-subj", "/CN=acme test CA");
    ownCa = readFileSync(path.join(dir, "own.crt"), "utf8");
    leaf(OWN, path.join(dir, "own-leaf.key"), path.join(dir, "own-leaf.crt"), "own");

    hubUp = createServer((req, res) => {
      seen.push({ at: "hub", auth: req.headers.authorization ?? null });
      res.writeHead(200).end("{}");
    });
    const hubPort = await new Promise<number>((r) => hubUp!.listen(0, "127.0.0.1", () => r((hubUp!.address() as AddressInfo).port)));
    ownUp = createTlsServer({ key: readFileSync(path.join(dir, "own-leaf.key")), cert: readFileSync(path.join(dir, "own-leaf.crt")) }, (s) => {
      let text = "";
      s.on("data", (d) => {
        text += d;
        if (!text.includes("\r\n\r\n")) return;
        seen.push({ at: "own", auth: /^authorization: (.*)$/im.exec(text)?.[1]?.trim() ?? null });
        s.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}");
      });
    });
    const ownPort = await new Promise<number>((r) => ownUp!.listen(0, "127.0.0.1", () => r((ownUp!.address() as AddressInfo).port)));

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
            // The product's own variant names neither place.
            { id: "p1", open: false, entries: [{ host: "listed.example.com", mode: "tunnel" }] },
            replayVariant("p1", [{ host: "listed.example.com", mode: "tunnel" }], [{ host: HUB, credential: DRIVER }], [{ host: OWN }]),
          ],
        },
      ],
    };
    const r = renderGateway(orders, new Set([HUB]), new Set([DRIVER]));
    expect(r.short).toEqual([]);
    const config = path.join(dir, "config");
    const creds = path.join(dir, "creds");
    mkdirSync(config);
    mkdirSync(creds);
    writeFileSync(path.join(creds, DRIVER), DRIVER_VALUE);
    const portBase = 20_000 + Math.floor(Math.random() * 20_000);
    let next = portBase;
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
          o.socket_address.port_value = next++;
        }
        for (const x of Object.values(o)) walk(x);
      };
      walk(v);
      if (name === "envoy.yaml") ownHeap(v);
      if (name === "cds.yaml") {
        const to = (c: any, port: number) => ({ "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: port } } } }] }] } });
        // The hub's host to its stand-in over plain HTTP; what the proxy tunnels to the product's server.
        v.resources = v.resources.map((c: any) => (c.name.startsWith("up-stg-hub-example-test-") ? to(c, hubPort) : c.name === "dfp" ? to(c, ownPort) : c));
      }
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(portBase), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    await until(async () => ((await send(token("r0", "replay"), HUB, ca)).status === 200 ? true : undefined), 30_000);
  }, 90_000);

  it("puts the driver token in at the hub's place, over the replay's own header", { timeout: 30_000 }, async () => {
    expect(await send(token("r1", "replay"), HUB, ca)).toEqual({ status: 200, sent: { at: "hub", auth: DRIVER_VALUE } });
  });

  it("passes the replay's own Authorization to the product's server unchanged, through a tunnel afk's CA never signs", { timeout: 30_000 }, async () => {
    expect(await send(token("r1", "replay"), OWN, ownCa)).toEqual({ status: 200, sent: { at: "own", auth: TILL } });
  });

  it("refuses the replay any other host, and every other job both places", { timeout: 30_000 }, async () => {
    expect((await send(token("r1", "replay"), "elsewhere.example.com", ownCa)).status).toBe(403);
    for (const job of ["do", "check"]) {
      expect((await send(token("s1", job), OWN, ownCa)).status, job).toBe(403);
      expect((await send(token("s1", job), HUB, ca)).status, job).toBe(403);
    }
  });
});
