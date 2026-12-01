import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect } from "node:net";
import { ownHeap } from "./gateway.fixture.ts";
import { hostsFullWords, renderGateway, type GatewayOrders } from "./gateway.mts";

/*
 * AFK-8988: the gateway's bounds as its own Envoy (v1.39.4) meets them. The
 * bootstrap `renderGateway` writes, its overload manager on the pod's cgroup
 * as it is, starts and reads the cgroup's memory; and the forward proxy's
 * DNS cache, as the proxy's listener carries it with its words, answers a
 * new host past its cap 503 in those words, naming the cap the render gave
 * it, while a host it holds still goes through. The cache here holds one
 * host, so the test needs no resolver: an address's host is cached as it is.
 * And an Envoy past its limit holds a new connection unanswered, open, rather
 * than refusing it: there the limit is Envoy's own heap (`ownHeap`), since a
 * session's pod is far past any gateway's limit.
 *
 * It needs the gateway's Envoy as a binary, named by AFK_ENVOY, and skips
 * anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
let port = 0;
let admin = 0;
let upPort = 0;
let maxHosts = 0;
afterAll(() => {
  envoy?.kill();
  upstream?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function get(at: number, p: string, host: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ agent: false, host: "127.0.0.1", port: at, path: p, headers: { host } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

const orders: GatewayOrders = { publicKey: "", revoked: {}, base: [], credentials: [], clients: [] };

describe.skipIf(!runnable)("the gateway's bounds in its own Envoy (AFK-8988)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-bounds-envoy-"));
    upstream = createServer((_, res) => res.end("ok"));
    upPort = await new Promise<number>((r) => upstream!.listen(0, "0.0.0.0", () => r((upstream!.address() as AddressInfo).port)));
    // A pod far larger than this one's own cgroup, so the monitor reads against the cgroup's limit.
    const r = renderGateway(orders, new Set(), new Set(), [], null, false, 1024 ** 4);
    const boot = JSON.parse(r.files["envoy.yaml"]);
    const proxy = JSON.parse(r.files["lds.yaml"]).resources.find((l: any) => l.name === "proxy").filter_chains[0].filters[0].typed_config;
    const dfpFilter = proxy.http_filters.find((f: any) => f.name === "envoy.filters.http.dynamic_forward_proxy");
    // A static cluster takes no `@type`, which a resource in a file Envoy watches carries.
    const { "@type": _, ...dfpCluster } = JSON.parse(r.files["cds.yaml"]).resources.find((c: any) => c.name === "dfp");
    maxHosts = dfpFilter.typed_config.dns_cache_config.max_hosts;
    // The cache holds one host here, and the words still name the render's cap.
    dfpFilter.typed_config.dns_cache_config.max_hosts = 1;
    dfpCluster.cluster_type.typed_config.dns_cache_config.max_hosts = 1;
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    [port, admin] = [base, base + 1];
    const config = {
      admin: { address: { socket_address: { address: "127.0.0.1", port_value: admin } } },
      overload_manager: boot.overload_manager,
      static_resources: {
        listeners: [
          {
            name: "proxy",
            address: { socket_address: { address: "127.0.0.1", port_value: port } },
            filter_chains: [
              {
                filters: [
                  {
                    name: "envoy.filters.network.http_connection_manager",
                    typed_config: {
                      "@type": proxy["@type"],
                      stat_prefix: "proxy",
                      local_reply_config: proxy.local_reply_config,
                      route_config: { virtual_hosts: [{ name: "any", domains: ["*"], routes: [{ match: { prefix: "/" }, route: { cluster: "dfp" } }] }] },
                      http_filters: [dfpFilter, proxy.http_filters.at(-1)],
                    },
                  },
                ],
              },
            ],
          },
        ],
        clusters: [dfpCluster],
      },
    };
    writeFileSync(path.join(dir, "envoy.yaml"), JSON.stringify(config));
    envoy = spawn(ENVOY, ["-c", path.join(dir, "envoy.yaml"), "--base-id", String(base), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    for (let i = 0; ; i++) {
      const up = await get(admin, "/ready", "x").catch(() => null);
      if (up?.status === 200) break;
      if (i > 120 || envoy!.exitCode !== null) throw new Error(`envoy never came up\n${out.slice(-3000)}`);
      await sleep(250);
    }
  }, 60_000);

  it("starts on the render's overload manager, reading the pod's cgroup, with neither action on", { timeout: 30_000 }, async () => {
    let stats = "";
    for (let i = 0; i < 40 && !/cgroup_memory\.pressure: [1-9]/.test(stats); i++) {
      stats = (await get(admin, "/stats?filter=overload", "x")).text;
      await sleep(250);
    }
    expect(stats).toMatch(/overload\.envoy\.resource_monitors\.cgroup_memory\.pressure: [1-9]\d?\n/);
    expect(stats).toContain("overload.envoy.resource_monitors.cgroup_memory.failed_updates: 0");
    expect(stats).toContain("overload.envoy.overload_actions.reset_high_memory_stream.active: 0");
    expect(stats).toContain("overload.envoy.overload_actions.stop_accepting_connections.active: 0");
  });

  it("answers a new host past the cache's cap 503 in words naming the cap, and still sends a host it holds", { timeout: 30_000 }, async () => {
    expect(maxHosts).toBe(1024 ** 4 / 16 / 2048);
    expect(await get(port, "/", `127.0.0.2:${upPort}`)).toEqual({ status: 200, text: "ok" });
    const past = await get(port, "/", `127.0.0.3:${upPort}`);
    expect(past.status).toBe(503);
    expect(past.text).toBe(hostsFullWords(maxHosts));
    expect(await get(port, "/", `127.0.0.2:${upPort}`)).toEqual({ status: 200, text: "ok" });
  });
});

describe.skipIf(!runnable)("the gateway's Envoy past its memory limit (AFK-8988)", () => {
  let held: ChildProcess | null = null;
  let heldDir = "";
  let heldPort = 0;
  let heldAdmin = 0;
  afterAll(() => {
    held?.kill();
    if (heldDir) rmSync(heldDir, { recursive: true, force: true });
  });

  beforeAll(async () => {
    heldDir = mkdtempSync(path.join(tmpdir(), "afk-held-envoy-"));
    // A limit of 1 MiB, which Envoy's own heap is past from its start.
    const boot = ownHeap(JSON.parse(renderGateway(orders, new Set(), new Set(), [], null, false, 1024 ** 2).files["envoy.yaml"]));
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    [heldPort, heldAdmin] = [base, base + 1];
    const config = {
      admin: { address: { socket_address: { address: "127.0.0.1", port_value: heldAdmin } } },
      overload_manager: boot.overload_manager,
      static_resources: {
        listeners: [
          {
            name: "l",
            address: { socket_address: { address: "127.0.0.1", port_value: heldPort } },
            filter_chains: [
              {
                filters: [
                  {
                    name: "envoy.filters.network.http_connection_manager",
                    typed_config: {
                      "@type": "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
                      stat_prefix: "l",
                      route_config: { virtual_hosts: [{ name: "any", domains: ["*"], routes: [{ match: { prefix: "/" }, direct_response: { status: 200, body: { inline_string: "ok" } } }] }] },
                      http_filters: [{ name: "envoy.filters.http.router", typed_config: { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" } }],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    writeFileSync(path.join(heldDir, "envoy.yaml"), JSON.stringify(config));
    held = spawn(ENVOY, ["-c", path.join(heldDir, "envoy.yaml"), "--base-id", String(base), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    held.stdout!.on("data", (d) => (out += d));
    held.stderr!.on("data", (d) => (out += d));
    for (let i = 0; ; i++) {
      const stats = await get(heldAdmin, "/stats?filter=overload", "x").catch(() => null);
      if (stats?.text.includes("stop_accepting_connections.active: 1")) break;
      if (i > 120 || held!.exitCode !== null) throw new Error(`envoy never reached its limit\n${out.slice(-3000)}\n${stats?.text ?? ""}`);
      await sleep(250);
    }
  }, 60_000);

  it("holds a new connection open and unanswered, never refusing it", { timeout: 30_000 }, async () => {
    const stats = (await get(heldAdmin, "/stats?filter=overload", "x")).text;
    expect(stats).toContain("overload.envoy.overload_actions.reset_high_memory_stream.scale_percent: 100");
    const seen = await new Promise<{ connected: boolean; answer: string; closed: boolean }>((resolve) => {
      const got = { connected: false, answer: "", closed: false };
      const s = connect(heldPort, "127.0.0.1", () => {
        got.connected = true;
        s.write("GET / HTTP/1.1\r\nhost: x\r\n\r\n");
      });
      s.on("data", (d) => (got.answer += d));
      s.on("close", () => (got.closed = true));
      s.on("error", () => (got.closed = true));
      setTimeout(() => {
        s.destroy();
        resolve(got);
      }, 3000);
    });
    // The kernel takes it into the listener's backlog, and Envoy neither answers nor closes it while past its limit.
    expect(seen).toEqual({ connected: true, answer: "", closed: false });
  });
});

describe.skipIf(!runnable)("the gateway's DNS cache across a change of its size (AFK-8988)", () => {
  let live: ChildProcess | null = null;
  let liveDir = "";
  let liveAdmin = 0;
  let liveOut = "";
  afterAll(() => {
    live?.kill();
    if (liveDir) rmSync(liveDir, { recursive: true, force: true });
  });

  /** The proxy's listener and the forward proxy's cluster as a render at `memory` writes them, for files Envoy watches. */
  const resources = (memory: number, listenPort: number) => {
    const r = renderGateway(orders, new Set(), new Set(), [], null, false, memory);
    const proxy = JSON.parse(r.files["lds.yaml"]).resources.find((l: any) => l.name === "proxy").filter_chains[0].filters[0].typed_config;
    const dfpFilter = proxy.http_filters.find((f: any) => f.name === "envoy.filters.http.dynamic_forward_proxy");
    const cluster = JSON.parse(r.files["cds.yaml"]).resources.find((c: any) => c.name === "dfp");
    const listener = {
      "@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
      name: "proxy",
      address: { socket_address: { address: "127.0.0.1", port_value: listenPort } },
      filter_chains: [
        {
          filters: [
            {
              name: "envoy.filters.network.http_connection_manager",
              typed_config: {
                "@type": proxy["@type"],
                stat_prefix: "proxy",
                route_config: { virtual_hosts: [{ name: "any", domains: ["*"], routes: [{ match: { prefix: "/" }, route: { cluster: "dfp" } }] }] },
                http_filters: [dfpFilter, proxy.http_filters.at(-1)],
              },
            },
          ],
        },
      ],
    };
    return { cds: JSON.stringify({ resources: [cluster] }), lds: JSON.stringify({ resources: [listener] }), maxHosts: dfpFilter.typed_config.dns_cache_config.max_hosts };
  };
  // Written beside the file and moved over it, as the agent's ConfigMap reaches the pod.
  const put = (name: string, text: string) => {
    writeFileSync(path.join(liveDir, `.${name}.new`), text);
    renameSync(path.join(liveDir, `.${name}.new`), path.join(liveDir, name));
  };
  const updates = async () => (await get(liveAdmin, "/stats?filter=(cds|lds)\\.update_(success|rejected)", "x")).text;
  const count = (stats: string, name: string) => Number(new RegExp(`${name.replace(/\./g, "\\.")}: (\\d+)`).exec(stats)?.[1] ?? 0);

  beforeAll(async () => {
    liveDir = mkdtempSync(path.join(tmpdir(), "afk-reload-envoy-"));
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    liveAdmin = base + 1;
    const first = resources(256 * 1024 ** 2, base);
    put("cds.yaml", first.cds);
    put("lds.yaml", first.lds);
    const source = (file: string) => ({ path_config_source: { path: path.join(liveDir, file), watched_directory: { path: liveDir } }, resource_api_version: "V3" });
    writeFileSync(
      path.join(liveDir, "envoy.yaml"),
      JSON.stringify({
        node: { id: "t", cluster: "t" },
        admin: { address: { socket_address: { address: "127.0.0.1", port_value: liveAdmin } } },
        dynamic_resources: { cds_config: source("cds.yaml"), lds_config: source("lds.yaml") },
      }),
    );
    live = spawn(ENVOY, ["-c", path.join(liveDir, "envoy.yaml"), "--base-id", String(base), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    live.stdout!.on("data", (d) => (liveOut += d));
    live.stderr!.on("data", (d) => (liveOut += d));
    for (let i = 0; ; i++) {
      const up = await get(liveAdmin, "/ready", "x").catch(() => null);
      if (up?.status === 200) break;
      if (i > 120 || live!.exitCode !== null) throw new Error(`envoy never came up\n${liveOut.slice(-3000)}`);
      await sleep(250);
    }
  }, 60_000);

  it("takes the proxy's listener and cluster as a larger limit renders them, with the larger cache", { timeout: 30_000 }, async () => {
    const before = await updates();
    const next = resources(512 * 1024 ** 2, liveAdmin - 1);
    expect(next.maxHosts).toBe(16_384);
    put("cds.yaml", next.cds);
    put("lds.yaml", next.lds);
    let stats = before;
    for (let i = 0; i < 40 && !(count(stats, "listener_manager.lds.update_success") > count(before, "listener_manager.lds.update_success")); i++) {
      await sleep(250);
      stats = await updates();
    }
    expect(liveOut).not.toContain("with different settings");
    expect(count(stats, "cluster_manager.cds.update_rejected")).toBe(0);
    expect(count(stats, "listener_manager.lds.update_rejected")).toBe(0);
    expect(count(stats, "cluster_manager.cds.update_success")).toBeGreaterThan(count(before, "cluster_manager.cds.update_success"));
    expect(count(stats, "listener_manager.lds.update_success")).toBeGreaterThan(count(before, "listener_manager.lds.update_success"));
    const dump = (await get(liveAdmin, "/config_dump", "x")).text;
    expect(dump).toContain('"max_hosts": 16384');
    expect(dump).not.toContain('"max_hosts": 8192');
  });
});
