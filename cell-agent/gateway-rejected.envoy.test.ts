import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GATEWAY, GENERATION_PORT, readGeneration, readRejected, rejectedReason, REVOKED_FILE, renderGateway, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { BEHIND_MS, forgetGatewayApplied, gatewayBehind, gatewayCarries, ordersDigest, ordersReported, ordersSent } from "../src/lib/cells/gateway-applied.ts";

/*
 * AFK-10349: Envoy applies every listener of a file-based LDS update but one
 * it rejects, the generation listener included, so a replica answers the
 * newest generation while a listener of it is missing. The config
 * `renderGateway` writes runs as it is, with its ports and directories moved
 * here and one more listener Envoy rejects (a route regex past RE2's program
 * size limit, as AFK-10348's read use was), and the generation listener's `/rejected`
 * names that listener with Envoy's reason, which the hub reads as the
 * gateway behind, while `/generation` answers the render's own hash. A
 * query, or any method but GET, never reaches the admin.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

let dir = "";
let envoy: ChildProcess | null = null;
let out = "";
afterAll(() => {
  forgetGatewayApplied();
  envoy?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await what().catch(() => undefined);
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`timed out; envoy said:\n${out.slice(-2000)}`);
    await sleep(250);
  }
}

/** A listener whose one route's regex is past any RE2 program size limit the bootstrap sets: Envoy rejects it whole. */
function rejectedListener(port: number): Record<string, unknown> {
  // RE2 factors a shared prefix out, so each alternative ends apart: 40 of them make a program of about 600,
  // and 3,000 one past 40,000, beyond the 100 of Envoy's default and the 20,000 AFK-10348's bootstrap sets.
  const regex = Array.from({ length: 3000 }, (_, i) => `acme${i}/widgets`).join("|");
  return {
    "@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
    name: "read-api.example.com",
    address: { socket_address: { address: "127.0.0.1", port_value: port } },
    filter_chains: [
      {
        filters: [
          {
            name: "envoy.filters.network.http_connection_manager",
            typed_config: {
              "@type": "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
              stat_prefix: "read",
              route_config: { virtual_hosts: [{ name: "read", domains: ["*"], routes: [{ match: { safe_regex: { regex } }, direct_response: { status: 200 } }] }] },
              http_filters: [{ name: "envoy.filters.http.router", typed_config: { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" } }],
            },
          },
        ],
      },
    ],
  };
}

describe.skipIf(!runnable)("a replica serving the newest generation without a listener Envoy rejected (AFK-10349)", () => {
  it("answers the render's generation on /generation and names the rejected listener with Envoy's reason on /rejected", { timeout: 120_000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-rejected-envoy-"));
    const config = path.join(dir, "config");
    const revokedDir = path.join(dir, "revoked");
    mkdirSync(config);
    mkdirSync(revokedDir);
    const orders: GatewayOrders = {
      publicKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: [{ host: "listed.example.com", mode: "tunnel" }],
      credentials: [],
      clients: [],
    };
    const r = renderGateway(orders, new Set(), new Set());
    // Each of the config's ports moved to one of this test's own, the admin's with them.
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    const ports = new Map<number, number>();
    for (const [name, text] of Object.entries(r.files)) {
      if (!name.endsWith(".yaml")) {
        writeFileSync(path.join(config, name), text);
        continue;
      }
      const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.revoked, revokedDir));
      const walk = (o: any): void => {
        if (!o || typeof o !== "object") return;
        const p = o.socket_address?.port_value;
        if (p !== undefined) {
          if (!ports.has(p)) ports.set(p, base + ports.size);
          o.socket_address.port_value = ports.get(p);
        }
        for (const x of Object.values(o)) walk(x);
      };
      walk(v);
      if (name === "envoy.yaml") ownHeap(v);
      // The render's listeners, and one Envoy rejects.
      if (name === "lds.yaml") v.resources.push(rejectedListener(base + 999));
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    writeFileSync(path.join(revokedDir, REVOKED_FILE), r.revoked);
    const at = (p: string) => `http://127.0.0.1:${ports.get(GENERATION_PORT)}${p}`;
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));

    // The generation listener loads with the rest, so the replica answers the newest generation.
    const generation = await until(async () => readGeneration(await (await fetch(at("/generation"))).text()) ?? undefined, 60_000);
    expect(generation).toEqual({ generation: r.generation, missing: 0 });

    const res = await fetch(at("/rejected"));
    expect(res.status).toBe(200);
    const rejected = readRejected(await res.text());
    expect(rejected).toEqual([{ listener: "read-api.example.com", reason: expect.stringContaining("RE2 program size of") }]);
    // The hub is told the reason without the regex, which names a client's repos where it is a read use's.
    expect(rejectedReason(rejected![0].reason)).toMatch(/^a regex's RE2 program size of \d+ > max program size of \d+/);
    expect(rejectedReason(rejected![0].reason)).not.toContain("acme/");

    // The hub, told what the agent reads of it, has the gateway behind, though every replica serves its newest orders.
    const t0 = Date.now();
    ordersSent("fixture", orders, t0);
    const said = rejected!.map((x) => ({ replica: "afk-gateway-a", listener: x.listener, reason: rejectedReason(x.reason) }));
    ordersReported("fixture", { applied: ordersDigest(orders), served: { digest: ordersDigest(orders), pending: [] }, rejected: said }, t0);
    expect(gatewayBehind("fixture", t0 + BEHIND_MS)).toEqual({ since: new Date(t0).toISOString(), error: null, rejected: said });
    expect(gatewayCarries("fixture", { client: "c1", product: "p1", job: "do", account: null }, t0)).toEqual({ carried: true });

    // Nothing but a GET of the exact path reaches the admin.
    for (const [p, method] of [["/rejected?format=prometheus", "GET"], ["/rejected", "POST"], ["/quitquitquit", "POST"], ["/config_dump", "GET"]] as const) {
      const r2 = await fetch(at(p), { method });
      expect([p, method, r2.status]).toEqual([p, method, 404]);
    }
    // And Envoy still runs, so no call reached /quitquitquit.
    expect((await fetch(at("/generation"))).status).toBe(200);
  });
});
