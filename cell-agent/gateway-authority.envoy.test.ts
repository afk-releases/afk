import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ANSWERS, GATEWAY, renderGateway, type GatewayOrders } from "./gateway.mts";
import { BASE_LIST } from "../src/lib/gateway/base-list.ts";

/*
 * AFK-13641: the gateway's own Envoy holding an inspected host to its own
 * Host. The routes `renderGateway` writes for the base list's OSV bucket are
 * run as they are, behind a plain listener, with their cluster at a stand-in
 * storage frontend that records each request's Host. A read of OSV's bucket
 * reaches it; a write, and a read naming another bucket by Host or
 * path-style, never does.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const OSV = "osv-vulnerabilities.storage.googleapis.com";

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
afterAll(() => {
  envoy?.kill();
  upstream?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await what().catch(() => undefined);
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** A plain listener running the rendered routes, their cluster at the stand-in. */
function envoyConfig(port: number, routeConfig: unknown, cluster: string, upstreamPort: number) {
  const hcm = {
    "@type": "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
    stat_prefix: "x",
    route_config: routeConfig,
    http_filters: [{ name: "envoy.filters.http.router", typed_config: { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" } }],
  };
  return {
    admin: { address: { socket_address: { address: "127.0.0.1", port_value: 0 } } },
    static_resources: {
      listeners: [{ name: "l", address: { socket_address: { address: "127.0.0.1", port_value: port } }, filter_chains: [{ filters: [{ name: "envoy.filters.network.http_connection_manager", typed_config: hcm }] }] }],
      clusters: [
        {
          name: cluster,
          connect_timeout: "2s",
          load_assignment: { cluster_name: cluster, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upstreamPort } } } }] }] },
        },
      ],
    },
  };
}

describe.skipIf(!runnable)("the gateway's Envoy holds an inspected host to its own Host (AFK-13641)", () => {
  it("reads OSV's bucket, and refuses a write, another bucket by Host and one path-style", { timeout: 60_000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-authority-envoy-"));
    const seen: string[] = [];
    upstream = createServer((req, res) => {
      seen.push(`${req.method} ${req.headers.host} ${req.url}`);
      res.writeHead(200).end("osv");
    });
    const upstreamPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    const pub = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const orders: GatewayOrders = { publicKey: pub, revoked: {}, base: BASE_LIST, credentials: [], clients: [{ id: "c1", model: null, products: [{ id: "p1", open: false, entries: [] }] }] };
    const certs = new Set(BASE_LIST.filter((e) => e.mode === "inspect").map((e) => e.host));
    const r = renderGateway(orders, certs, new Set());
    const config = path.join(dir, "config");
    mkdirSync(config);
    for (const [name, text] of Object.entries(ANSWERS)) writeFileSync(path.join(config, name), text);
    // The OSV listener's routes as rendered, their answers read from here and their cluster the stand-in.
    const listener = (JSON.parse(r.files["lds.yaml"]).resources as any[]).find((l) => l.filter_chains?.[0]?.filter_chain_match?.server_names?.includes(OSV));
    const hcm = listener.filter_chains[0].filters[0].typed_config;
    const routeConfig = JSON.parse(JSON.stringify(hcm.route_config).replaceAll(GATEWAY.config, config));
    const cluster = routeConfig.virtual_hosts[0].routes[0].route.cluster as string;
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    writeFileSync(path.join(dir, "envoy.json"), JSON.stringify(envoyConfig(port, routeConfig, cluster, upstreamPort)));
    envoy = spawn(ENVOY, ["-c", path.join(dir, "envoy.json"), "--base-id", String(port), "-l", "warn"], { stdio: "ignore" });
    const call = (method: string, host: string, url: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, method, path: url, headers: { host } }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c)).on("end", () => resolve({ status: res.statusCode!, body }));
        });
        req.on("error", reject);
        req.end(method === "PUT" || method === "POST" ? "x" : undefined);
      });

    expect(await until(async () => ((await call("GET", OSV, "/PyPI/all.zip")).status === 200 ? 200 : undefined), 20_000)).toBe(200);
    expect((await call("HEAD", OSV, "/PyPI/all.zip")).status).toBe(200);
    expect((await call("GET", `${OSV}:443`, "/PyPI/all.zip")).status).toBe(200);
    expect((await call("GET", OSV.toUpperCase(), "/PyPI/all.zip")).status).toBe(200);
    const reached = seen.length;

    const rule = { status: 403, body: ANSWERS["deny-rule.txt"] };
    const authority = { status: 403, body: ANSWERS["deny-authority.txt"] };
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
});
