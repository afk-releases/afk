import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GATEWAY, renderGateway, sessionFile, type GatewayOrders } from "./gateway.mts";

/*
 * AFK-3892: the gateway's own Envoy signing Bedrock with the hour of
 * credentials the agent traded a Roles Anywhere certificate for. The signing
 * filter `renderGateway` writes is run as it is, reading the hour from a
 * directory laid out as a Secret volume lays out `afk-gateway-sessions`
 * (files through `..data`, swapped whole), and a stand-in Bedrock records how
 * each call was signed. It shows the session token signed in, and a fresh
 * hour taken as the agent rewrites the Secret, with no restart.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

let dir = "";
let envoy: ChildProcess | null = null;
let bedrock: Server | null = null;
afterAll(() => {
  envoy?.kill();
  bedrock?.close();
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

describe.skipIf(!runnable)("the gateway's Envoy signs with the hour the agent traded (AFK-3892)", () => {
  it("signs Bedrock with the session and its token, and takes a fresh hour as the Secret swaps it in", { timeout: 60_000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-ra-envoy-"));
    const signed: { authorization?: string; token?: string }[] = [];
    bedrock = createServer((req, res) => {
      signed.push({ authorization: req.headers.authorization, token: req.headers["x-amz-security-token"] as string | undefined });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const bedrockPort = await new Promise<number>((r) => bedrock!.listen(0, "127.0.0.1", () => r((bedrock!.address() as AddressInfo).port)));

    // The hour as `afk-gateway-sessions` lays it out: each key a symlink through `..data`, which is swapped whole.
    const sessions = path.join(dir, "sessions");
    mkdirSync(sessions);
    const swap = (to: string, token: string) => {
      mkdirSync(path.join(sessions, to));
      writeFileSync(path.join(sessions, to, "c1-ra-crt-session"), sessionFile({ accessKeyId: `ASIA${token}`, secretAccessKey: `secret-${token}`, sessionToken: token, expires: 0 }));
      symlinkSync(to, path.join(sessions, "..data_tmp"));
      renameSync(path.join(sessions, "..data_tmp"), path.join(sessions, "..data"));
    };
    swap("..d1", "token1");
    symlinkSync("..data/c1-ra-crt-session", path.join(sessions, "c1-ra-crt-session"));

    // The filter exactly as the gateway renders it for a Roles Anywhere account's slot, its paths moved into this directory.
    const host = "bedrock-runtime.eu-west-2.amazonaws.com";
    const trust = {
      trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
      profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
      roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
    };
    const pub = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const orders: GatewayOrders = {
      publicKey: pub,
      revoked: {},
      base: [],
      credentials: [],
      clients: [
        {
          id: "c1",
          model: null,
          products: [{ id: "p1", open: false, entries: [] }],
          accounts: [],
          bedrock: [{ account: "a1", entry: { host, mode: "inspect", sigv4: { service: "bedrock", region: "eu-west-2", credential: "c1-ra-crt", rolesAnywhere: { privateKey: "c1-ra-key", ...trust } } } }],
        },
      ],
    };
    const r = renderGateway(orders, new Set([host]), new Set(["c1-ra-crt", "c1-ra-key", "c1-ra-crt-session"]));
    const listener = (JSON.parse(r.files["lds.yaml"]).resources as any[]).find((l) => l.name.startsWith("inspect-bedrock"));
    const filter = listener.filter_chains[0].filters[0].typed_config.http_filters.find((f: any) => f.name === "envoy.filters.http.aws_request_signing");
    const signing = JSON.parse(JSON.stringify(filter).replaceAll(GATEWAY.sessions, sessions));
    expect(JSON.stringify(signing)).not.toContain("iam_roles_anywhere");
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const config = {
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
                      route_config: { virtual_hosts: [{ name: "a", domains: ["*"], routes: [{ match: { prefix: "/" }, route: { cluster: "bedrock", host_rewrite_literal: host } }] }] },
                      http_filters: [signing, { name: "envoy.filters.http.router", typed_config: { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" } }],
                    },
                  },
                ],
              },
            ],
          },
        ],
        clusters: [
          {
            name: "bedrock",
            connect_timeout: "2s",
            load_assignment: { cluster_name: "bedrock", endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: bedrockPort } } } }] }] },
          },
        ],
      },
    };
    writeFileSync(path.join(dir, "envoy.json"), JSON.stringify(config));
    envoy = spawn(ENVOY, ["-c", path.join(dir, "envoy.json"), "--base-id", String(port), "-l", "warn"], { stdio: "ignore" });
    const call = () => fetch(`http://127.0.0.1:${port}/model/anthropic.claude-haiku-4-5/converse`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((res) => res.status);

    // The first hour: signed with its key and its token, never anonymous.
    expect(await until(async () => ((await call()) === 200 ? 200 : undefined), 20_000)).toBe(200);
    expect(signed.at(-1)!.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=ASIAtoken1\/\d{8}\/eu-west-2\/bedrock\/aws4_request, SignedHeaders=[^ ]*x-amz-security-token/);
    expect(signed.at(-1)!.token).toBe("token1");

    // The agent's next trade rewrites the Secret: Envoy signs with the fresh hour, unrestarted.
    swap("..d2", "token2");
    const fresh = await until(async () => {
      await call();
      return signed.at(-1)!.token === "token2" ? signed.at(-1) : undefined;
    }, 20_000);
    expect(fresh!.authorization).toMatch(/Credential=ASIAtoken2\//);
  });
});
