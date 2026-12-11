import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANSWERS, certKey, GATEWAY, parseLogLine, REVOKED_FILE, renderGateway, type GatewayOrders, type GatewayRequest } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { BASE_LIST, MCR_DATA } from "../src/lib/gateway/base-list.ts";

/*
 * AFK-13641: the gateway's own Envoy holding an inspected host to its own
 * Host. The config `renderGateway` writes for the base list runs as it is,
 * with its ports and directories moved here and every inspected host's
 * upstream a stand-in that records each request's Host, reached by a CONNECT
 * through the proxy and TLS to the host's listener, as a session reaches it.
 * A read of OSV's bucket reaches it; a write, and a read naming another
 * bucket by Host or path-style, never does. AFK-12862: the same for the
 * Chrome for Testing bucket, held to its path on Google's bare storage
 * host. AFK-13663: the same for each
 * host on a shared frontend that served another site for a Host naming it.
 * AFK-13747: MCR's blob hosts, each by its exact name, and the base list's
 * hosts sharing one listener: a Host, or a ClientHello, naming another of
 * them than the CONNECT did reaches nothing, and a region the list doesn't
 * name is refused.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const OSV = "osv-vulnerabilities.storage.googleapis.com";
const [EAST, WEST] = ["eastus.data.mcr.microsoft.com", "westeurope.data.mcr.microsoft.com"];

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
let proxyPort = 0;
let ca = "";
let key: KeyObject;
const seen: string[] = [];

async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let last: unknown = null;
    const got = await what().catch((e) => void (last = e));
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`timed out: ${String(last)}\n${out.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** A session's token, as the hub signs it. */
function token(): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = `afkgw1.s1.c1.p1.do.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

function connect(host: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const req = request({
      agent: false,
      host: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: `${host}:443`,
      headers: { host: `${host}:443`, "proxy-authorization": `Basic ${Buffer.from(`afk:${token()}`).toString("base64")}` },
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

/** The gateway's log lines Envoy has written so far, as the hub reads them, each with the SNI it names. */
function lines(): (GatewayRequest & { sni: string })[] {
  return out.split("\n").flatMap((l) => {
    const r = parseLogLine(l);
    return r ? [{ ...r, sni: String(JSON.parse(l.slice(l.indexOf("{"))).sni) }] : [];
  });
}

/**
 * A request through a CONNECT to `host`, its ClientHello naming `sni` and its Host `as`, each `host` unless named:
 * the CONNECT's status where it was refused, else the response's, with its body; 0 where the handshake fails.
 */
async function send(host: string, method: string, at: string, opts: { sni?: string; as?: string } = {}): Promise<{ status: number; body: string }> {
  const { status, socket } = await connect(host);
  if (status !== 200) {
    socket.destroy();
    return { status, body: "" };
  }
  return new Promise((resolve) => {
    const tls = tlsConnect({ socket, servername: opts.sni ?? host, ca, ALPNProtocols: ["http/1.1"] }, () => {
      tls.write([`${method} ${at} HTTP/1.1`, `host: ${opts.as ?? host}`, "content-length: 0", "connection: close", "", ""].join("\r\n"));
    });
    let text = "";
    const done = () => {
      tls.destroy();
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0), body: text.slice(text.indexOf("\r\n\r\n") + 4) });
    };
    // Done once the whole response is in, rather than at Envoy's delayed close of a reply of its own, a second on.
    tls.on("data", (d) => {
      text += d;
      const end = text.indexOf("\r\n\r\n");
      const length = method === "HEAD" ? 0 : Number(/\r\ncontent-length: (\d+)/i.exec(text)?.[1] ?? NaN);
      if (end >= 0 && text.length - end - 4 >= length) done();
    });
    tls.on("end", done);
    tls.on("error", () => resolve({ status: 0, body: "" }));
  });
}

const read = { status: 200, body: "read" };
const rule = { status: 403, body: ANSWERS["deny-rule.txt"] };
const authority = { status: 403, body: ANSWERS["deny-authority.txt"] };

describe.skipIf(!runnable)("the gateway's Envoy holds an inspected host to its own Host (AFK-13641)", () => {
  afterAll(() => {
    envoy?.kill();
    upstream?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-authority-envoy-"));
    upstream = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push(`${req.method} ${req.headers.host} ${req.url}`);
        res.writeHead(200, { "content-length": "4" }).end("read");
      });
    });
    const upPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    const certs = path.join(dir, "certs");
    mkdirSync(certs);
    const ssl = (...args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, stdio: "pipe" });
      if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
    };
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
    ca = readFileSync(path.join(dir, "ca.crt"), "utf8");
    const hosts = BASE_LIST.filter((e) => e.mode === "inspect").map((e) => e.host);
    for (const host of hosts) {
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
      base: BASE_LIST,
      credentials: [],
      clients: [{ id: "c1", model: null, products: [{ id: "p1", open: false, entries: [] }] }],
    };
    const r = renderGateway(orders, new Set(hosts), new Set());
    expect(r.short).toEqual([]);
    const config = path.join(dir, "config");
    mkdirSync(config);
    const portBase = 20_000 + Math.floor(Math.random() * 20_000);
    let next = portBase;
    for (const [name, text] of Object.entries({ ...r.files, [REVOKED_FILE]: r.revoked })) {
      if (!name.endsWith(".yaml")) {
        writeFileSync(path.join(config, name), text);
        continue;
      }
      const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.certificates, certs).replaceAll(GATEWAY.revoked, config));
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
            ? {
                "@type": c["@type"],
                name: c.name,
                connect_timeout: "2s",
                load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] },
              }
            : c,
        );
      }
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(portBase), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    await until(async () => ((await send(OSV, "GET", "/PyPI/all.zip")).status === 200 ? true : undefined), 30_000);
  }, 120_000);

  it("reads OSV's bucket, and refuses a write, another bucket by Host and one path-style", { timeout: 60_000 }, async () => {
    const call = (method: string, host: string, url: string) => send(OSV, method, url, { as: host });
    expect(await call("GET", OSV, "/PyPI/all.zip")).toEqual(read);
    expect((await call("HEAD", OSV, "/PyPI/all.zip")).status).toBe(200);
    expect((await call("GET", `${OSV}:443`, "/PyPI/all.zip")).status).toBe(200);
    expect((await call("GET", OSV.toUpperCase(), "/PyPI/all.zip")).status).toBe(200);
    const reached = seen.length;

    expect(await call("PUT", OSV, "/PyPI/all.zip")).toEqual(rule);
    expect(await call("POST", OSV, "/upload/storage/v1/b/osv-vulnerabilities/o")).toEqual(rule);
    // Google's frontend picks the bucket by Host: another bucket named there, or path-style on its bare host, is refused before it.
    expect(await call("GET", "fixture-bucket.storage.googleapis.com", "/obj")).toEqual(authority);
    expect(await call("PUT", "fixture-bucket.storage.googleapis.com", "/obj")).toEqual(authority);
    expect(await call("GET", "storage.googleapis.com", "/fixture-bucket/obj")).toEqual(authority);
    expect(await call("PUT", "storage.googleapis.com", "/fixture-bucket/obj")).toEqual(authority);
    expect(await call("GET", `${OSV}:8443`, "/PyPI/all.zip")).toEqual(authority);
    expect(seen.length).toBe(reached);
    expect(seen.every((s) => s.split(" ")[1].toLowerCase().startsWith(OSV))).toBe(true);
  });

  it("reads the Chrome for Testing bucket on storage.googleapis.com, and no other bucket by Host or path (AFK-12862)", { timeout: 60_000 }, async () => {
    const GCS = "storage.googleapis.com";
    const object = "/chrome-for-testing-public/156.0.8078.4/linux64/chrome-linux64.zip";
    const call = (method: string, host: string, url: string) => send(GCS, method, url, { as: host });
    const from = seen.length;
    expect(await call("GET", GCS, object)).toEqual(read);
    expect((await call("HEAD", GCS, object)).status).toBe(200);
    const reached = seen.length;

    expect(await call("PUT", GCS, object)).toEqual(rule);
    expect(await call("POST", GCS, "/upload/storage/v1/b/chrome-for-testing-public/o")).toEqual(rule);
    for (const url of [
      "/fixture-bucket/obj",
      "/chrome-for-testing-public-copy/obj",
      "/chrome-for-testing-public/../fixture-bucket/obj",
      "/chrome-for-testing-public/%2e%2e/fixture-bucket/obj",
      "/chrome-for-testing-public%2F..%2Ffixture-bucket/obj",
      "/chrome-for-testing-public//fixture-bucket/obj",
    ]) {
      expect(await call("GET", GCS, url), url).toEqual(rule);
    }
    // The bucket named by Host instead: the pin refuses it before the path is read.
    expect(await call("GET", "fixture-bucket.storage.googleapis.com", object)).toEqual(authority);
    expect(await call("GET", "chrome-for-testing-public.storage.googleapis.com", "/156.0.8078.4/linux64/chrome-linux64.zip")).toEqual(authority);
    expect(seen.length).toBe(reached);
    expect(seen.slice(from).every((s) => s === `GET ${GCS} ${object}` || s === `HEAD ${GCS} ${object}`)).toBe(true);
  });

  it("reads each host on a frontend that served another site for its Host, and refuses that Host and a write (AFK-13663, AFK-13747)", { timeout: 60_000 }, async () => {
    // Fastly's (www.python.org served), Google's (www.google.com, and GCS by storage.googleapis.com) and Microsoft's edge (www.bing.com), probed 10 Dec 2026.
    const fronting: [string, string][] = [
      ...["pypi.org", "files.pythonhosted.org", "index.rubygems.org", "static.crates.io", "index.crates.io", "pkg-containers.githubusercontent.com", "deb.debian.org", "security.debian.org", "dl-cdn.alpinelinux.org", "dl.k8s.io", "cdn.dl.k8s.io"].map((h): [string, string] => [h, "www.python.org"]),
      ...["proxy.golang.org", "sum.golang.org", "fonts.googleapis.com", "fonts.gstatic.com", "mirror.gcr.io"].map((h): [string, string] => [h, "storage.googleapis.com"]),
      ...["mcr.microsoft.com", ...MCR_DATA].map((h): [string, string] => [h, "www.bing.com"]),
    ];
    const from = seen.length;
    for (const [host, other] of fronting) {
      expect(await send(host, "GET", "/simple/"), host).toEqual(read);
      expect((await send(host, "HEAD", "/simple/")).status, host).toBe(200);
      const reached = seen.length;
      expect(await send(host, "GET", "/", { as: other }), `${host} as ${other}`).toEqual(authority);
      expect(await send(host, "PUT", "/fixture-bucket/obj", { as: other }), `${host} as ${other}`).toEqual(authority);
      expect(await send(host, "PUT", "/upload"), host).toEqual(rule);
      expect(await send(host, "POST", "/upload"), host).toEqual(rule);
      expect(seen.length, host).toBe(reached);
    }
    expect(seen.slice(from).every((s) => fronting.some(([h]) => s.split(" ")[1] === h))).toBe(true);
  });

  it("refuses a Host naming another host of its shared listener, and a Front Door site's, before anything reaches the edge (AFK-13747)", { timeout: 30_000 }, async () => {
    const before = seen.length;
    for (const [host, as] of [[WEST, EAST], [EAST, WEST], [WEST, "pypi.org"], ["pypi.org", WEST]]) expect(await send(host, "GET", "/", { as }), `${host} as ${as}`).toEqual(authority);
    expect(await send(WEST, "PUT", "/blob", { as: "fixture-endpoint.azurefd.net" })).toEqual(authority);
    expect(seen.length).toBe(before);
    // The gateway's log reads each as its refusal (AFK-13909). Envoy's stdout logger writes on its own flush.
    const asked: [string, string][] = [[EAST, WEST], [WEST, EAST], ["pypi.org", WEST], [WEST, "pypi.org"], ["fixture-endpoint.azurefd.net", WEST]];
    const logged = await until(async () => {
      const got = asked.map(([host, sni]) => lines().find((l) => l.host === host && l.sni === sni));
      return got.every(Boolean) ? got : undefined;
    }, 20_000);
    for (const l of logged) expect(l, `${l!.host} by ${l!.sni}`).toMatchObject({ status: 403, verdict: "refused", details: "rbac_access_denied_matched_policy[none]" });
  });

  it("refuses a ClientHello naming another host of its shared listener than its CONNECT, and completes none naming another site (AFK-13747)", { timeout: 30_000 }, async () => {
    const before = seen.length;
    // The ClientHello and Host naming another host of the listener, the ClientHello alone, and the same from pypi.org's CONNECT.
    for (const [host, sni, as] of [[WEST, EAST, EAST], [WEST, EAST, WEST], ["pypi.org", WEST, WEST]]) expect(await send(host, "GET", "/", { sni, as }), `${host} by ${sni}`).toEqual(authority);
    expect((await send(WEST, "GET", "/blob", { sni: "www.bing.com", as: "www.bing.com" })).status).toBe(0);
    expect(seen.length).toBe(before);
  });

  it("refuses a CONNECT to an MCR region the list doesn't name (AFK-13747)", { timeout: 30_000 }, async () => {
    for (const host of ["uksouth.data.mcr.microsoft.com", "fixture.data.mcr.microsoft.com"]) expect((await send(host, "GET", "/blob")).status, host).toBe(403);
  });
});
