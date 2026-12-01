import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { certKey, GATEWAY, REVOKED_FILE, renderGateway, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { addCell } from "../src/lib/store/bound/cells";
import { createClient, updateClient } from "../src/lib/store/bound/clients";
import { createCredential } from "../src/lib/store/bound/credentials";
import { putClientEgressEntry, putEgressEntry } from "../src/lib/store/bound/egress";
import { createProduct } from "../src/lib/store/bound/products";
import { gatewayOrders } from "../src/lib/gateway/orders.ts";
import { clientCredentialKey, productCredentialKey, recordWritten } from "../src/lib/gateway/written.ts";

/*
 * AFK-11819: a client's own allow-list through the gateway's own Envoy, with
 * the orders `gatewayOrders` gives from the store. A client keeping its
 * products apart lists two inspected hosts, each putting in its MIRROR_TOKEN,
 * and one of its products lists one of them as its own. Both products' Dos,
 * and the client's own session, reach the mirror with the client's own copy
 * of its credential, never the product's copy of a credential under the same
 * name; the product with its own entry meets that entry on its host, with
 * nothing put in; a check reaches the mirror with nothing put in; and a
 * session of another client in the same cell is refused it. The whole config
 * `renderGateway` writes runs as it is, with only its ports and directories
 * moved here and every inspected host sent to one stand-in over plain HTTP,
 * which records the Authorization each request reached it with.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const MIRROR = "mirror.acme.example";
const API = "api.shop.example";
const CLIENT_VALUE = "Bearer client-fixture-token";
const PRODUCT_VALUE = "Bearer product-fixture-token";
const SENT = "Bearer what-the-session-sent";

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
let proxyPort = 0;
let ca = "";
let key: KeyObject;
const seen: { host: string; headers: IncomingHttpHeaders }[] = [];
const ids = { client: "", other: "", shop: "", pay: "", theirs: "" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let last: unknown = null;
    const got = await what().catch((e) => void (last = e));
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`timed out: ${String(last)}\n${out.split("\n").filter((l) => !l.startsWith("{")).join("\n").slice(-3000)}`);
    await sleep(250);
  }
}

function token(session: string, client: string, product: string, job: string): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = `afkgw1.${session}.${client}.${product}.${job}.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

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

/** A GET through the proxy with the session's own Authorization: the status, and the Authorization the stand-in was sent. */
async function send(t: string, host: string): Promise<{ status: number; sent?: string | null }> {
  const before = seen.length;
  const { status, socket } = await connect(t, host);
  if (status !== 200) {
    socket.destroy();
    return { status };
  }
  const got = await new Promise<number>((resolve, reject) => {
    const tls = tlsConnect({ socket, servername: host, ca, ALPNProtocols: ["http/1.1"] }, () => {
      tls.write([`GET /v1/packages HTTP/1.1`, `host: ${host}`, `authorization: ${SENT}`, "connection: close", "", ""].join("\r\n"));
    });
    let text = "";
    tls.on("data", (d) => (text += d));
    tls.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)));
    tls.on("error", reject);
  });
  const reached = seen.slice(before);
  return { status: got, ...(reached.length ? { sent: reached[0].headers.authorization ?? null } : {}) };
}

/** A CA and a leaf for each inspected host, as the gateway's certificates directory holds them; `ca` is set. */
function makeCertificates(): string {
  const certs = path.join(dir, "certs");
  mkdirSync(certs);
  const ssl = (...args: string[]) => {
    const r = spawnSync("openssl", args, { cwd: dir, stdio: "pipe" });
    if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
  };
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
  ca = readFileSync(path.join(dir, "ca.crt"), "utf8");
  for (const host of [MIRROR, API]) {
    const k = path.join(certs, `${certKey(host)}.key`);
    ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", k, "-out", "leaf.csr", "-subj", `/CN=${host}`);
    writeFileSync(path.join(dir, "san.ext"), `subjectAltName=DNS:${host}\n`);
    ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", path.join(certs, `${certKey(host)}.crt`), "-days", "1", "-extfile", "san.ext");
  }
  return certs;
}

/** The store: a client keeping its products apart, its two products, and another client in the same cell; the slots' values by key. */
async function seedStore(): Promise<{ cellId: string; values: Record<string, string>; productCopy: string }> {
  const tag = Math.random().toString(36).slice(2, 8);
  const cell = await addCell(`cell-${tag}`, "Test cell");
  const client = await createClient(`Acme ${tag}`);
  const other = await createClient(`Globex ${tag}`);
  for (const c of [client, other]) await updateClient(c.id, { cellId: cell.id });
  await updateClient(client.id, { productsApart: true });
  const shop = await createProduct(`shop-${tag}`, { clientId: client.id });
  const pay = await createProduct(`pay-${tag}`, { clientId: client.id });
  const theirs = await createProduct(`theirs-${tag}`, { clientId: other.id });
  Object.assign(ids, { client: client.id, other: other.id, shop: shop.id, pay: pay.id, theirs: theirs.id });
  const inject = [{ header: "authorization", credential: "MIRROR_TOKEN", prefix: "Bearer " }];
  await putClientEgressEntry(client.id, MIRROR, 443, { mode: "inspect", inject }, "the mirror", "x");
  await putClientEgressEntry(client.id, API, 443, { mode: "inspect", inject }, "the shop's API", "x");
  await putEgressEntry(shop.id, API, 443, { mode: "inspect" }, "its own", "x");
  writeFileSync(path.join(dir, "mirror"), "client-fixture-token\n");
  await createCredential({ clientId: client.id }, "MIRROR_TOKEN", ["do", "explore"], path.join(dir, "mirror"));
  // The slots as a dispatch writes them: the client's own copy for each job, and a product's copy under the same name.
  const values: Record<string, string> = {};
  for (const job of ["do", "explore"]) {
    const k = clientCredentialKey(client.id, job, "MIRROR_TOKEN");
    await recordWritten(k, { client: client.id, remoteKey: k, property: "value", job, envVar: "MIRROR_TOKEN", clientCredential: true });
    values[k] = CLIENT_VALUE;
  }
  const productCopy = productCredentialKey(client.id, shop.id, "do", "MIRROR_TOKEN");
  await recordWritten(productCopy, { client: client.id, remoteKey: productCopy, property: "value", product: shop.id, job: "do", envVar: "MIRROR_TOKEN" });
  values[productCopy] = PRODUCT_VALUE;
  return { cellId: cell.id, values, productCopy };
}

/** The gateway's rendered files, written for this Envoy: ports of its own, and every inspected host's upstream the stand-in. Returns the base id. */
function writeConfig(r: ReturnType<typeof renderGateway>, values: Record<string, string>, certs: string, upPort: number): number {
  const config = path.join(dir, "config");
  const creds = path.join(dir, "creds");
  mkdirSync(config);
  mkdirSync(creds);
  for (const [k, v] of Object.entries(values)) writeFileSync(path.join(creds, k), v);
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
      // Every inspected host, here: the stand-in, over plain HTTP.
      v.resources = v.resources.map((c: any) =>
        c.name.startsWith("up-")
          ? { "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] } }
          : c,
      );
    }
    writeFileSync(path.join(config, name), JSON.stringify(v));
  }
  return portBase;
}

describe.skipIf(!runnable)("a client's own allow-list through the gateway's Envoy (AFK-11819)", () => {
  afterAll(() => {
    envoy?.kill();
    upstream?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-client-egress-envoy-"));
    upstream = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push({ host: req.headers.host ?? "", headers: req.headers });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    const upPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    const certs = makeCertificates();
    const { cellId, values, productCopy } = await seedStore();
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    key = pair.privateKey;
    const stored = await gatewayOrders(cellId);
    // Only these two clients, and no base list, whose inspected hosts this test holds no certificate for.
    const orders: GatewayOrders = {
      ...stored,
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: [],
      clients: stored.clients.filter((c) => c.id === ids.client || c.id === ids.other),
    };
    expect(JSON.stringify(orders.clients)).not.toContain(productCopy);
    const r = renderGateway(orders, new Set([MIRROR, API]), new Set(Object.keys(values)));
    expect(r.short).toEqual([]);
    const portBase = writeConfig(r, values, certs, upPort);
    envoy = spawn(ENVOY, ["-c", path.join(dir, "config", "envoy.yaml"), "--base-id", String(portBase), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    await until(async () => ((await send(token("s0", ids.client, ids.pay, "do"), MIRROR)).status === 200 ? true : undefined), 30_000);
  }, 120_000);

  it("puts the client's own copy in for every product's Do, apart as they are, and never a product's copy of the same name", { timeout: 30_000 }, async () => {
    expect(await send(token("s1", ids.client, ids.shop, "do"), MIRROR)).toEqual({ status: 200, sent: CLIENT_VALUE });
    expect(await send(token("s2", ids.client, ids.pay, "do"), MIRROR)).toEqual({ status: 200, sent: CLIENT_VALUE });
  });

  it("puts it in for the client's own session too", { timeout: 30_000 }, async () => {
    expect(await send(token("s3", ids.client, `client-${ids.client}`, "explore"), MIRROR)).toEqual({ status: 200, sent: CLIENT_VALUE });
  });

  it("gives a product its own entry where it lists the host and port too, with nothing put in, and its siblings the client's", { timeout: 30_000 }, async () => {
    expect(await send(token("s1", ids.client, ids.shop, "do"), API)).toEqual({ status: 200, sent: SENT });
    expect(await send(token("s2", ids.client, ids.pay, "do"), API)).toEqual({ status: 200, sent: CLIENT_VALUE });
  });

  it("lets a check reach the host with nothing put in, and refuses it to another client's session", { timeout: 30_000 }, async () => {
    expect(await send(token("c1", ids.client, ids.pay, "check"), MIRROR)).toEqual({ status: 200, sent: SENT });
    expect((await send(token("o1", ids.other, ids.theirs, "do"), MIRROR)).status).toBe(403);
  });
});
