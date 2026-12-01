import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, RA_RETRY_MS, readConfig, type Kube } from "./agent.mts";
import {
  codeartifactKey,
  codeartifactTrades,
  podIdentityCredentials,
  renderGateway,
  signAws,
  tradeCodeArtifact,
  type AwsCredentials,
  type EgressEntry,
  type GatewayOrders,
  type TradeWay,
} from "./gateway.mts";
import { sign } from "../src/lib/delivery/eks-aws.mjs";

/*
 * AFK-2149: a cell that reads packages from its installation's own
 * CodeArtifact domain. The agent trades its own role's credentials for the
 * domain's token, which a stand-in CodeArtifact checks the SigV4 signature of
 * as AWS does, and writes `Bearer <token>` where only the gateway reads it;
 * the gateway puts it in on the domain's host, read only, from there.
 */

const HOST = "codeartifact.eu-west-2.amazonaws.com";
const DOMAIN = { domain: "afk-test-cell", owner: "444455556666", region: "eu-west-2" };
const REPOS = `${DOMAIN.domain}-${DOMAIN.owner}.d.codeartifact.${DOMAIN.region}.amazonaws.com`;
const ENTRY: EgressEntry = { host: REPOS, mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }], codeartifact: DOMAIN };
const NOW = new Date("2026-11-17T11:00:00Z");
const CREDS: AwsCredentials = { accessKeyId: "ASIAROLE", secretAccessKey: "role/secret+key", sessionToken: "rolesession", expires: NOW.getTime() + 6 * 3600_000 };

let dir = "";
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const read = (f: string) => readFileSync(path.join(dir, f), "utf8");

type Seen = { ok: boolean; query: string; servername: string | false };
const servers: { close: () => void }[] = [];

/** A stand-in CodeArtifact, which checks each GetAuthorizationToken's signature against the role's own secret. */
async function stub(seen: Seen[], refuse = false): Promise<number> {
  let n = 0;
  const s = createHttpsServer({ key: read("ca-host.key"), cert: read("ca-host.crt") }, (req, res) => {
    const h = req.headers as Record<string, string>;
    const [p, query = ""] = (req.url ?? "").split("?");
    const params = Object.fromEntries(new URLSearchParams(query));
    const again = sign({
      method: "POST",
      host: HOST,
      path: p,
      params,
      headers: { "x-amz-content-sha256": createHash("sha256").update("").digest("hex") },
      region: "eu-west-2",
      service: "codeartifact",
      creds: CREDS,
      now: new Date(`${h["x-amz-date"].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z")}`),
    });
    const ok = p === "/v1/authorization-token" && h.authorization === again.authorization && h["x-amz-security-token"] === "rolesession";
    seen.push({ ok, query, servername: (req.socket as unknown as { servername: string | false }).servername });
    if (!ok || refuse) {
      res.writeHead(403, { "content-type": "application/json" });
      return res.end('{"message":"not authorized to perform codeartifact:GetAuthorizationToken"}');
    }
    n++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ authorizationToken: `eyJ.token${n}`, expiration: Math.floor(NOW.getTime() / 1000) + Number(params.duration) }));
  });
  servers.push(s);
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

const toLocal = ((_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, f?: number) => void) =>
  o?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4)) as never;
const DIRECT: TradeWay = { outer: null, ca: null, auth: null };

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "afk-ca-trade-"));
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "public-ca.key", "-subj", "/CN=public-ca", "-days", "2", "-out", "public-ca.crt");
  openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "ca-host.key");
  openssl("req", "-new", "-key", "ca-host.key", "-subj", `/CN=${HOST}`, "-out", "ca-host.csr");
  writeFileSync(path.join(dir, "ca-host.ext"), `subjectAltName=DNS:${HOST}\n`);
  openssl("x509", "-req", "-in", "ca-host.csr", "-CA", "public-ca.crt", "-CAkey", "public-ca.key", "-CAcreateserial", "-days", "1", "-out", "ca-host.crt", "-extfile", "ca-host.ext");
});
afterAll(() => {
  for (const s of servers) s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a CodeArtifact domain's token, traded by the agent's own role (AFK-2149)", () => {
  it("signs as AWS's own SigV4 does, the role's session token among the signed headers", () => {
    const sha = createHash("sha256").update("").digest("hex");
    const ours = signAws(CREDS, "POST", HOST, "/v1/authorization-token", "domain=afk-test-cell&domain-owner=444455556666&duration=3600", "codeartifact", "eu-west-2", "", NOW);
    const theirs = sign({ method: "POST", host: HOST, path: "/v1/authorization-token", params: { domain: "afk-test-cell", "domain-owner": "444455556666", duration: "3600" }, headers: { "x-amz-content-sha256": sha }, region: "eu-west-2", service: "codeartifact", creds: CREDS, now: NOW });
    expect(ours.authorization).toBe(theirs.authorization);
    expect(ours.authorization).toMatch(/SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/);
  });

  it("trades for an hour, or what the role's credentials have left, checking CodeArtifact's certificate and name", async () => {
    const seen: Seen[] = [];
    const port = await stub(seen);
    const dial = { ca: [read("public-ca.crt")], lookup: toLocal, port };
    const t = await tradeCodeArtifact(DOMAIN, CREDS, DIRECT, dial, NOW);
    expect(t).toEqual({ token: "eyJ.token1", expires: NOW.getTime() + 3600_000 });
    expect(seen).toEqual([{ ok: true, query: "domain=afk-test-cell&domain-owner=444455556666&duration=3600", servername: HOST }]);

    const short = { ...CREDS, expires: NOW.getTime() + 30 * 60_000 };
    expect((await tradeCodeArtifact(DOMAIN, short, DIRECT, dial, NOW)).expires).toBe(NOW.getTime() + (30 * 60 - 60) * 1000);
    await expect(tradeCodeArtifact(DOMAIN, { ...CREDS, expires: NOW.getTime() + 10 * 60_000 }, DIRECT, dial, NOW)).rejects.toThrow(/under 16 minutes/);
    // A host whose certificate no root signs is never traded with.
    await expect(tradeCodeArtifact(DOMAIN, CREDS, DIRECT, { lookup: toLocal, port }, NOW)).rejects.toThrow();
  });

  it("says what CodeArtifact refused", async () => {
    const port = await stub([], true);
    await expect(tradeCodeArtifact(DOMAIN, CREDS, DIRECT, { ca: [read("public-ca.crt")], lookup: toLocal, port }, NOW)).rejects.toThrow(
      "CodeArtifact refused (403): not authorized to perform codeartifact:GetAuthorizationToken",
    );
  });

  it("reads the role's credentials from EKS Pod Identity's agent, with the token EKS mounts", async () => {
    const calls: { url: string; auth: string }[] = [];
    const get = (async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, auth: init.headers.authorization });
      return new Response(JSON.stringify({ AccessKeyId: "ASIAPOD", SecretAccessKey: "s", Token: "t", Expiration: "2026-11-17T17:00:00Z" }));
    }) as unknown as typeof fetch;
    const env = { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.9/v1/credentials", AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/var/run/token" };
    expect(await podIdentityCredentials(env, async () => "pod-token\n", get)).toEqual({ accessKeyId: "ASIAPOD", secretAccessKey: "s", sessionToken: "t", expires: Date.parse("2026-11-17T17:00:00Z") });
    expect(calls).toEqual([{ url: "http://127.0.0.9/v1/credentials", auth: "pod-token" }]);
    await expect(podIdentityCredentials({}, async () => "", get)).rejects.toThrow(/no Pod Identity/);
  });

  it("puts the token in on the domain's host alone, read from what the agent writes, and holds the host back until it has", () => {
    const orders: GatewayOrders = { publicKey: "", revoked: {}, base: [ENTRY, { ...ENTRY }], clients: [], credentials: [] };
    expect(codeartifactTrades(orders)).toEqual([DOMAIN]);
    const key = codeartifactKey(DOMAIN);
    const waiting = renderGateway(orders, new Set([REPOS]), new Set());
    expect(waiting.short).toContainEqual({ credential: key });
    const { files } = renderGateway(orders, new Set([REPOS]), new Set([key]));
    expect(JSON.parse(files[`sds-traded-${key}.yaml`]).resources[0].generic_secret.secret.filename).toBe(`/etc/afk/sessions/${key}`);
    const listener = (JSON.parse(files["lds.yaml"]).resources as any[]).find((l) => l.name?.startsWith("inspect-") && JSON.stringify(l).includes(`traded-${key}`));
    const injected = JSON.stringify(listener);
    expect(injected).toContain('"header":"authorization"');
    expect(injected).toContain('"watched_directory":{"path":"/etc/afk/sessions"}');
    // Only that one listener reads it.
    expect((JSON.parse(files["lds.yaml"]).resources as any[]).filter((l) => JSON.stringify(l).includes(`traded-${key}`))).toHaveLength(1);
  });

  it("writes the token beside the Roles Anywhere hours, trades again with a third of its hour left, and drops a domain the orders no longer name", async () => {
    const seen: Seen[] = [];
    const port = await stub(seen);
    const secrets = new Map<string, any>();
    const kube = {
      get: async (p: string) => secrets.get(p) ?? null,
      apply: async (p: string, body: any) => (secrets.set(p, body), body),
      remove: async (p: string) => void secrets.delete(p),
    } as unknown as Kube;
    const env = { CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://hub.example.com", HUB_JOIN: "https://hub.example.com", CELL_ZOT_HOST: "zot.example", CELL_CLIENT_ROLE: "afk-cell-fixture-client", CELL_GATEWAY: "1" };
    const agent = new Agent(readConfig(env), kube);
    let asked = 0;
    agent.roleCredentials = async () => (asked++, CREDS);
    const orders: GatewayOrders = { publicKey: "", revoked: {}, base: [ENTRY], clients: [], credentials: [] };
    const dial = { ca: [read("public-ca.crt")], lookup: toLocal, port };
    const SESSIONS = "/api/v1/namespaces/afk-cell-fixture/secrets/afk-gateway-sessions";
    const file = () => Buffer.from(secrets.get(SESSIONS).data[codeartifactKey(DOMAIN)], "base64").toString("utf8");
    const at = NOW.getTime();

    expect(await agent.tradeRolesAnywhere(orders, {}, {}, at, dial)).toEqual([codeartifactKey(DOMAIN)]);
    expect(file()).toBe("Bearer eyJ.token1");
    await agent.tradeRolesAnywhere(orders, {}, {}, at + 30 * 60_000, dial);
    expect(seen).toHaveLength(1);
    await agent.tradeRolesAnywhere(orders, {}, {}, at + 41 * 60_000, dial);
    expect(file()).toBe("Bearer eyJ.token2");
    expect(asked).toBe(2);
    await agent.tradeRolesAnywhere({ ...orders, base: [] }, {}, {}, at + 42 * 60_000, dial);
    expect(secrets.has(SESSIONS)).toBe(false);
  });

  it("tries a failed trade again only after a while, keeping the token it has", async () => {
    const port = await stub([], true);
    const kube = { get: async () => null, apply: async (_p: string, b: any) => b, remove: async () => {} } as unknown as Kube;
    const env = { CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://hub.example.com", HUB_JOIN: "https://hub.example.com", CELL_ZOT_HOST: "zot.example", CELL_CLIENT_ROLE: "afk-cell-fixture-client", CELL_GATEWAY: "1" };
    const agent = new Agent(readConfig(env), kube);
    let asked = 0;
    agent.roleCredentials = async () => (asked++, CREDS);
    const orders: GatewayOrders = { publicKey: "", revoked: {}, base: [ENTRY], clients: [], credentials: [] };
    const dial = { ca: [read("public-ca.crt")], lookup: toLocal, port };
    const at = NOW.getTime();
    expect(await agent.tradeRolesAnywhere(orders, {}, {}, at, dial)).toEqual([]);
    await agent.tradeRolesAnywhere(orders, {}, {}, at + RA_RETRY_MS - 1, dial);
    expect(asked).toBe(1);
    await agent.tradeRolesAnywhere(orders, {}, {}, at + RA_RETRY_MS, dial);
    expect(asked).toBe(2);
  });
});
