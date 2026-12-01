import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { codeartifactFile, codeartifactKey, GATEWAY, renderGateway, type GatewayOrders } from "./gateway.mts";

/*
 * AFK-2149: the gateway's own Envoy putting in a CodeArtifact token the agent
 * traded. The injector `renderGateway` writes for an entry carrying
 * `codeartifact` is run as it is, with its SDS file, reading the token from a
 * directory laid out as a Secret volume lays out `afk-gateway-sessions`
 * (files through `..data`, swapped whole), and a stand-in CodeArtifact
 * records each request's Authorization. It shows the token overwriting
 * whatever the pod sent, and a fresh token taken as the agent rewrites the
 * Secret, with no restart.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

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

describe.skipIf(!runnable)("the gateway's Envoy puts in the CodeArtifact token the agent traded (AFK-2149)", () => {
  it("overwrites the pod's Authorization with the token, and takes a fresh one as the Secret swaps it in", { timeout: 60_000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-ca-envoy-"));
    const seen: (string | undefined)[] = [];
    upstream = createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const upstreamPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    const domain = { domain: "afk-test-cell", owner: "444455556666", region: "eu-west-2" };
    const key = codeartifactKey(domain);
    const sessions = path.join(dir, "sessions");
    mkdirSync(sessions);
    const swap = (to: string, token: string) => {
      mkdirSync(path.join(sessions, to));
      writeFileSync(path.join(sessions, to, key), codeartifactFile({ token, expires: 0 }));
      symlinkSync(to, path.join(sessions, "..data_tmp"));
      renameSync(path.join(sessions, "..data_tmp"), path.join(sessions, "..data"));
    };
    swap("..d1", "token1");
    symlinkSync(`..data/${key}`, path.join(sessions, key));

    // The injector and its SDS file exactly as the gateway renders them for the base list's entry, their paths moved here.
    const host = "afk-test-cell-444455556666.d.codeartifact.eu-west-2.amazonaws.com";
    const pub = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const orders: GatewayOrders = {
      publicKey: pub,
      revoked: {},
      base: [{ host, mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }], codeartifact: domain }],
      credentials: [],
      clients: [{ id: "c1", model: null, products: [{ id: "p1", open: false, entries: [] }] }],
    };
    const r = renderGateway(orders, new Set([host]), new Set([key]));
    const config = path.join(dir, "config");
    mkdirSync(config);
    const moved = (text: string) => text.replaceAll(GATEWAY.sessions, sessions).replaceAll(GATEWAY.config, config);
    writeFileSync(path.join(config, `sds-traded-${key}.yaml`), moved(r.files[`sds-traded-${key}.yaml`]));
    const listener = (JSON.parse(r.files["lds.yaml"]).resources as any[]).find((l) => JSON.stringify(l).includes(`traded-${key}`));
    const injector = JSON.parse(moved(JSON.stringify(listener.filter_chains[0].filters[0].typed_config.http_filters.find((f: any) => f.name === "envoy.filters.http.credential_injector"))));
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    writeFileSync(
      path.join(dir, "envoy.json"),
      JSON.stringify({
        // SDS from a file needs a node, as the gateway's own bootstrap names one.
        node: { id: "afk-gateway", cluster: "afk-gateway" },
        admin: { address: { socket_address: { address: "127.0.0.1", port_value: 0 } } },
        static_resources: {
          listeners: [
            {
              name: "l",
              address: { socket_address: { address: "127.0.0.1", port_value: port } },
              filter_chains: [
                {
                  filters: [
                    {
                      name: "envoy.filters.network.http_connection_manager",
                      typed_config: {
                        "@type": "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
                        stat_prefix: "x",
                        route_config: { virtual_hosts: [{ name: "a", domains: ["*"], routes: [{ match: { prefix: "/" }, route: { cluster: "ca" } }] }] },
                        http_filters: [injector, { name: "envoy.filters.http.router", typed_config: { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" } }],
                      },
                    },
                  ],
                },
              ],
            },
          ],
          clusters: [
            {
              name: "ca",
              connect_timeout: "2s",
              load_assignment: { cluster_name: "ca", endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upstreamPort } } } }] }] },
            },
          ],
        },
      }),
    );
    envoy = spawn(ENVOY, ["-c", path.join(dir, "envoy.json"), "--base-id", String(port), "-l", "warn"], { stdio: "ignore" });
    const call = () => fetch(`http://127.0.0.1:${port}/npm/npm/is-number`, { headers: { authorization: "Bearer placeholder" } }).then((res) => res.status);

    expect(await until(async () => ((await call()) === 200 ? 200 : undefined), 20_000)).toBe(200);
    expect(seen.at(-1)).toBe("Bearer token1");

    // The agent's next trade rewrites the Secret: Envoy puts the fresh token in, unrestarted.
    swap("..d2", "token2");
    expect(await until(async () => (await call(), seen.at(-1) === "Bearer token2" ? true : undefined), 20_000)).toBe(true);
  });
});
