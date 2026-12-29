import { execFileSync } from "node:child_process";
import { createHash, verify, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Agent, RA_LOG_MS, RA_RETRY_MS, readConfig, type Kube } from "./agent.mts";
import { rolesAnywhereHost, rolesAnywhereTrades, sessionDue, sessionFile, signRolesAnywhere, tradeRolesAnywhere, type GatewayOrders, type RolesAnywhereTrade, type TradeWay } from "./gateway.mts";
import { signCreateSession } from "../src/lib/roles-anywhere.ts";

/*
 * AFK-3892: the agent's own IAM Roles Anywhere trade. A stand-in Roles
 * Anywhere checks each CreateSession's X.509 signature and answers an hour's
 * credentials. Where the cell names a way out, the stand-in is reachable only
 * through a stand-in proxy, which maps the CONNECT for Roles Anywhere's real
 * host to it and refuses anything else: the trade never resolves the host
 * itself, so one that went past the proxy would fail.
 */

const HOST = "rolesanywhere.eu-west-2.amazonaws.com";
const TRADE: RolesAnywhereTrade = {
  certificate: "c1-claude-ra-crt",
  privateKey: "c1-claude-ra-key",
  trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
  profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
  roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
};

let dir = "";
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const read = (f: string) => readFileSync(path.join(dir, f), "utf8");
function ca(name: string) {
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", `${name}.key`, "-subj", `/CN=${name}`, "-days", "2", "-out", `${name}.crt`);
}
function leaf(name: string, issuer: string, cn: string, san?: string) {
  openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", `${name}.key`);
  openssl("req", "-new", "-key", `${name}.key`, "-subj", `/CN=${cn}`, "-out", `${name}.csr`);
  if (san) writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=DNS:${san}\n`);
  openssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${issuer}.crt`, "-CAkey", `${issuer}.key`, "-CAcreateserial", "-days", "1", "-out", `${name}.crt`, ...(san ? ["-extfile", `${name}.ext`] : []));
}

type Seen = { servername: string | false; ok: boolean; subject: string; body: Record<string, unknown> };
type Connects = { target: string; auth: string | null }[];
const servers: Server[] = [];
const listen = (s: Server) =>
  new Promise<number>((r) => {
    servers.push(s);
    s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port));
  });

/** A stand-in Roles Anywhere on certificate `cert`, which checks each CreateSession's signature as Roles Anywhere does. */
async function stub(cert: string, seen: Seen[], refuse = false) {
  let n = 0;
  const s = createHttpsServer({ key: read(`${cert}.key`), cert: read(`${cert}.crt`) }, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const h = req.headers as Record<string, string>;
      const x509 = new X509Certificate(Buffer.from(h["x-amz-x509"], "base64"));
      const [, alg, serial, scope, signed, sig] = /^(\S+) Credential=(\d+)\/([^,]+), SignedHeaders=([^,]+), Signature=(\w+)$/.exec(h.authorization ?? "") ?? [];
      const sha = (v: string) => createHash("sha256").update(v).digest("hex");
      const canonical = ["POST", "/sessions", "", signed.split(";").map((k) => `${k}:${String(h[k]).trim()}\n`).join(""), signed, sha(body)].join("\n");
      const ok =
        serial === BigInt(`0x${x509.serialNumber}`).toString(10) &&
        verify("sha256", Buffer.from([alg, h["x-amz-date"], scope, sha(canonical)].join("\n")), x509.publicKey, Buffer.from(sig, "hex"));
      seen.push({ servername: (req.socket as unknown as { servername: string | false }).servername, ok, subject: x509.subject, body: JSON.parse(body) });
      if (!ok || refuse) {
        res.writeHead(403, { "content-type": "application/json" });
        return res.end('{"message":"Untrusted signing certificate"}');
      }
      n++;
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ credentialSet: [{ credentials: { accessKeyId: `ASIASTUB${n}`, secretAccessKey: `secret${n}`, sessionToken: `token${n}`, expiration: "2026-10-31T12:00:00Z" } }] }));
    });
  });
  return listen(s);
}

/** A stand-in forward proxy: a CONNECT for Roles Anywhere's host goes to the stand-in, anything else is refused. */
async function proxy(to: number, log: Connects) {
  const s = createHttpServer((_req, res) => res.writeHead(403).end());
  s.on("connect", (req, socket, head) => {
    log.push({ target: req.url ?? "", auth: req.headers["proxy-authorization"] ?? null });
    if (req.url !== `${HOST}:443`) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const up = connect(to, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
  });
  return listen(s);
}

const at = (port: number) => `127.0.0.1:${port}`;
const way = (port: number, o: { token?: boolean; ca?: string | null; noProxy?: string[]; auth?: string | null } = {}): TradeWay => ({
  outer: { address: at(port), token: o.token ?? false, noProxy: o.noProxy ?? [] },
  ca: o.ca ?? null,
  auth: o.auth ?? null,
});
const NOW = new Date("2026-10-31T11:00:00Z");
const toLocal = ((_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, f?: number) => void) =>
  o?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4)) as never;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "afk-ra-trade-"));
  ca("installation-ca");
  leaf("gw", "installation-ca", "cell:c1 account:a1");
  leaf("gw2", "installation-ca", "cell:c1 account:a1");
  // Roles Anywhere's own certificate, from a CA the tests trust as a public root; a proxy's, from the proxy's own CA; and one for another name.
  ca("public-ca");
  leaf("ra", "public-ca", HOST, HOST);
  ca("proxy-ca");
  leaf("intercepted", "proxy-ca", HOST, HOST);
  leaf("elsewhere", "public-ca", "rolesanywhere.example.com", "rolesanywhere.example.com");
});

afterAll(() => {
  for (const s of servers) s.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("the agent's IAM Roles Anywhere trade (AFK-3892)", () => {
  it("signs CreateSession exactly as Check's trade on the hub does", () => {
    const body = JSON.stringify({ durationSeconds: 3600, profileArn: TRADE.profileArn, roleArn: TRADE.roleArn, trustAnchorArn: TRADE.trustAnchorArn });
    const ours = signRolesAnywhere(read("gw.crt"), read("gw.key"), HOST, "eu-west-2", body, NOW);
    const hubs = signCreateSession(read("gw.crt"), read("gw.key"), "eu-west-2", body, NOW);
    expect(hubs.url).toBe(`https://${HOST}/sessions`);
    // ECDSA signatures differ each time, so set them aside: everything they sign is the same.
    const unsigned = (a: string) => a.replace(/Signature=\w+$/, "");
    expect(unsigned(ours.authorization)).toBe(unsigned(hubs.headers.authorization));
    expect({ ...ours, authorization: "", host: "" }).toEqual({ ...hubs.headers, authorization: "", host: "" });
    expect(ours.host).toBe(HOST);
  });

  it("finds Roles Anywhere in the trust anchor's own region, and each certificate the orders sign with once", () => {
    expect(rolesAnywhereHost(TRADE.trustAnchorArn)).toEqual({ host: HOST, region: "eu-west-2" });
    expect(rolesAnywhereHost("arn:aws-cn:rolesanywhere:cn-north-1:123456789012:trust-anchor/x").host).toBe("rolesanywhere.cn-north-1.amazonaws.com.cn");
    expect(() => rolesAnywhereHost("arn:aws:iam::123456789012:role/x")).toThrow(/trust anchor/);
    const entry = (credential: string) => ({
      host: "bedrock-runtime.eu-west-2.amazonaws.com",
      mode: "inspect" as const,
      sigv4: { service: "bedrock", region: "eu-west-2", credential, rolesAnywhere: { privateKey: TRADE.privateKey, trustAnchorArn: TRADE.trustAnchorArn, profileArn: TRADE.profileArn, roleArn: TRADE.roleArn } },
    });
    const orders = {
      publicKey: "",
      revoked: {},
      base: [{ host: "api.example.com", mode: "tunnel" as const }],
      credentials: [],
      clients: [
        {
          id: "c1",
          model: null,
          products: [{ id: "p1", open: false, entries: [entry(TRADE.certificate)] }],
          bedrock: [
            { account: "a1", entry: entry(TRADE.certificate) },
            { account: "a2", entry: { host: "bedrock-runtime.eu-west-2.amazonaws.com", mode: "inspect" as const, sigv4: { service: "bedrock", region: "eu-west-2", credential: "c1-key" } } },
          ],
        },
      ],
    } satisfies GatewayOrders;
    expect(rolesAnywhereTrades(orders)).toEqual([TRADE]);
  });

  it("goes out through the installation's proxy, with no token, SNI sent and the server's certificate checked", async () => {
    const seen: Seen[] = [];
    const log: Connects = [];
    const p = await proxy(await stub("ra", seen), log);
    const s = await tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(p), { ca: [read("public-ca.crt")] }, NOW);
    expect(s).toEqual({ accessKeyId: "ASIASTUB1", secretAccessKey: "secret1", sessionToken: "token1", expires: Date.parse("2026-10-31T12:00:00Z") });
    expect(log).toEqual([{ target: `${HOST}:443`, auth: null }]);
    expect(seen).toEqual([
      { servername: HOST, ok: true, subject: "CN=cell:c1 account:a1", body: { durationSeconds: 3600, profileArn: TRADE.profileArn, roleArn: TRADE.roleArn, trustAnchorArn: TRADE.trustAnchorArn } },
    ]);
  });

  it("goes out through a chained gateway's outer one with the environment's token (AFK-1562)", async () => {
    const seen: Seen[] = [];
    const log: Connects = [];
    const p = await proxy(await stub("ra", seen), log);
    const auth = Buffer.from("env-1:secret-token").toString("base64");
    await tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(p, { token: true, auth }), { ca: [read("public-ca.crt")] }, NOW);
    expect(log).toEqual([{ target: `${HOST}:443`, auth: `Basic ${auth}` }]);
    expect(seen.map((x) => x.ok)).toEqual([true]);
  });

  it("trusts an intercepting proxy's certificate only where the cell names its CA, and never another name", async () => {
    const seen: Seen[] = [];
    const intercepting = await proxy(await stub("intercepted", seen), []);
    // The system's roots alone don't take the proxy's certificate: nothing is sent.
    await expect(tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(intercepting), {}, NOW)).rejects.toThrow(/certificate/i);
    expect(seen).toEqual([]);
    // Naming the proxy's CA as the installation's, it is trusted beside the system's roots.
    const s = await tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(intercepting, { ca: read("proxy-ca.crt") }), {}, NOW);
    expect(s.sessionToken).toBe("token1");
    expect(seen.map((x) => x.servername)).toEqual([HOST]);
    // A trusted certificate for another name is refused too.
    const elsewhere: Seen[] = [];
    const wrong = await proxy(await stub("elsewhere", elsewhere), []);
    await expect(tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(wrong), { ca: [read("public-ca.crt")] }, NOW)).rejects.toThrow(/altnames|hostname|certificate/i);
    expect(elsewhere).toEqual([]);
  });

  it("goes direct where the cell names no way out, or its no-proxy list names the host, with SNI and the certificate checked", async () => {
    const seen: Seen[] = [];
    const port = await stub("ra", seen);
    const direct = { outer: null, ca: null, auth: null };
    await tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), direct, { ca: [read("public-ca.crt")], lookup: toLocal, port }, NOW);
    expect(seen.map((x) => [x.servername, x.ok])).toEqual([[HOST, true]]);
    // Envoy's own trade took a certificate from a CA it had never been told of: this one doesn't.
    await expect(tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), direct, { ca: [read("proxy-ca.crt")], lookup: toLocal, port }, NOW)).rejects.toThrow(/certificate/i);
    const log: Connects = [];
    const p = await proxy(port, log);
    await tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(p, { noProxy: [".amazonaws.com"] }), { ca: [read("public-ca.crt")], lookup: toLocal, port }, NOW);
    expect(log).toEqual([]);
    expect(seen).toHaveLength(2);
  });

  it("trusts the installation's proxy CA only through that proxy, never on a trade its no-proxy list sends direct", async () => {
    const seen: Seen[] = [];
    const port = await stub("intercepted", seen);
    const log: Connects = [];
    const p = await proxy(port, log);
    // Sent direct by the no-proxy list, a certificate only the proxy's CA vouches for is refused, and nothing is sent.
    await expect(
      tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(p, { ca: read("proxy-ca.crt"), noProxy: [HOST] }), { lookup: toLocal, port }, NOW),
    ).rejects.toThrow(/certificate/i);
    expect([log, seen]).toEqual([[], []]);
    // Through the proxy, the same certificate is trusted.
    const s = await tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(p, { ca: read("proxy-ca.crt") }), {}, NOW);
    expect(s.sessionToken).toBe("token1");
    expect(log).toHaveLength(1);
  });

  it("names a refusal, and writes the hour as an AWS credentials file", async () => {
    const p = await proxy(await stub("ra", [], true), []);
    await expect(tradeRolesAnywhere(TRADE, read("gw.crt"), read("gw.key"), way(p), { ca: [read("public-ca.crt")] }, NOW)).rejects.toThrow("Roles Anywhere refused (403): Untrusted signing certificate");
    const s = { accessKeyId: "ASIA1", secretAccessKey: "s1", sessionToken: "t1", expires: 0 };
    expect(sessionFile(s)).toBe("[default]\naws_access_key_id = ASIA1\naws_secret_access_key = s1\naws_session_token = t1\n");
    const end = Date.parse("2026-10-31T12:00:00Z");
    expect(sessionDue({ ...s, expires: end }, end - 41 * 60_000)).toBe(false);
    expect(sessionDue({ ...s, expires: end }, end - 20 * 60_000)).toBe(true);
    expect(sessionDue(undefined, 0)).toBe(true);
  });
});

describe("the agent keeps each certificate's hour in afk-gateway-sessions (AFK-3892)", () => {
  const env = {
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://hub.example.com",
    HUB_JOIN: "https://hub.example.com",
    CELL_ZOT_HOST: "zot.example",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_GATEWAY: "1",
  };
  const orders = (): GatewayOrders => ({
    publicKey: "",
    revoked: {},
    base: [],
    credentials: [],
    clients: [
      {
        id: "c1",
        model: null,
        products: [],
        bedrock: [
          {
            account: "a1",
            entry: {
              host: "bedrock-runtime.eu-west-2.amazonaws.com",
              mode: "inspect",
              sigv4: { service: "bedrock", region: "eu-west-2", credential: TRADE.certificate, rolesAnywhere: { privateKey: TRADE.privateKey, trustAnchorArn: TRADE.trustAnchorArn, profileArn: TRADE.profileArn, roleArn: TRADE.roleArn } },
            },
          },
        ],
      },
    ],
  });
  const b64 = (f: string) => Buffer.from(read(f)).toString("base64");
  const SESSIONS = "/api/v1/namespaces/afk-cell-fixture/secrets/afk-gateway-sessions";
  const kubeOf = (secrets: Map<string, any>) =>
    ({
      async get(p: string) {
        return secrets.get(p) ?? null;
      },
      async apply(p: string, body: any) {
        secrets.set(p, body);
        return body;
      },
      async remove(p: string) {
        secrets.delete(p);
      },
    }) as unknown as Kube;
  const at11 = Date.parse("2026-10-31T11:00:00Z");
  const labels = { app: "afk-gateway" };

  it("trades through the way out, again with a third of the hour left or once the certificate is renewed, and keeps the hour through a failure", async () => {
    const seen: Seen[] = [];
    const log: Connects = [];
    const p = await proxy(await stub("ra", seen), log);
    const secrets = new Map<string, any>();
    const agent = new Agent(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: at(p), CELL_GATEWAY_UPSTREAM_TOKEN: "0" }), kubeOf(secrets));
    const held = { [TRADE.certificate]: b64("gw.crt"), [TRADE.privateKey]: b64("gw.key") };
    const dial = { ca: [read("public-ca.crt")] };
    const file = () => Buffer.from(secrets.get(SESSIONS).data[`${TRADE.certificate}-session`], "base64").toString("utf8");

    await agent.tradeRolesAnywhere(orders(), held, labels, at11, dial);
    expect(log).toHaveLength(1);
    expect(secrets.get(SESSIONS)).toMatchObject({ kind: "Secret", metadata: { name: "afk-gateway-sessions", namespace: "afk-cell-fixture" } });
    expect(Object.keys(secrets.get(SESSIONS).data)).toEqual([`${TRADE.certificate}-session`]);
    expect(file()).toContain("aws_session_token = token1");

    // With most of the hour left, nothing is traded.
    await agent.tradeRolesAnywhere(orders(), held, labels, at11 + 30 * 60_000, dial);
    expect(log).toHaveLength(1);
    // With a third of it left, it trades again.
    await agent.tradeRolesAnywhere(orders(), held, labels, at11 + 41 * 60_000, dial);
    expect(log).toHaveLength(2);
    expect(file()).toContain("aws_session_token = token2");
    // A renewed certificate trades at once, presenting the new one.
    const renewed = { ...held, [TRADE.certificate]: b64("gw2.crt"), [TRADE.privateKey]: b64("gw2.key") };
    await agent.tradeRolesAnywhere(orders(), renewed, labels, at11 + 42 * 60_000, dial);
    expect(log).toHaveLength(3);
    expect(seen.at(-1)!.ok).toBe(true);
    // A refused trade keeps the hour it has until it lapses, then the Secret goes.
    await agent.tradeRolesAnywhere(orders(), renewed, labels, at11 + 50 * 60_000, { ca: [read("proxy-ca.crt")] });
    expect(file()).toContain("aws_session_token = token3");
    expect(agent.raFailures.get(TRADE.certificate)?.why).toMatch(/certificate/i);
    await agent.tradeRolesAnywhere(orders(), renewed, labels, at11 + 61 * 60_000, { ca: [read("proxy-ca.crt")] });
    expect(secrets.has(SESSIONS)).toBe(false);
  });

  it("drops an hour once no order signs with its certificate, and trades nothing before both halves have synced", async () => {
    const seen: Seen[] = [];
    const p = await proxy(await stub("ra", seen), []);
    const secrets = new Map<string, any>();
    const agent = new Agent(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: at(p), CELL_GATEWAY_UPSTREAM_TOKEN: "0" }), kubeOf(secrets));
    const dial = { ca: [read("public-ca.crt")] };
    await agent.tradeRolesAnywhere(orders(), { [TRADE.certificate]: b64("gw.crt") }, labels, at11, dial);
    expect(seen).toEqual([]);
    expect(secrets.size).toBe(0);
    await agent.tradeRolesAnywhere(orders(), { [TRADE.certificate]: b64("gw.crt"), [TRADE.privateKey]: b64("gw.key") }, labels, at11, dial);
    expect(secrets.size).toBe(1);
    await agent.tradeRolesAnywhere({ ...orders(), clients: [] }, {}, labels, at11, dial);
    expect(secrets.size).toBe(0);
  });

  it("tries a refused trade again only after a while, or at once for a renewed certificate, and says which hours it holds", async () => {
    const seen: Seen[] = [];
    const log: Connects = [];
    const p = await proxy(await stub("ra", seen, true), log);
    const agent = new Agent(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: at(p), CELL_GATEWAY_UPSTREAM_TOKEN: "0" }), kubeOf(new Map()));
    const held = { [TRADE.certificate]: b64("gw.crt"), [TRADE.privateKey]: b64("gw.key") };
    const dial = { ca: [read("public-ca.crt")] };
    expect(await agent.tradeRolesAnywhere(orders(), held, labels, at11, dial)).toEqual([]);
    expect(log).toHaveLength(1);
    // The next apply, a minute on, leaves Roles Anywhere alone.
    await agent.tradeRolesAnywhere(orders(), held, labels, at11 + 60_000, dial);
    expect(log).toHaveLength(1);
    // Once the wait is out, it tries again.
    await agent.tradeRolesAnywhere(orders(), held, labels, at11 + RA_RETRY_MS, dial);
    expect(log).toHaveLength(2);
    // A renewed certificate is tried at once.
    const renewed = { ...held, [TRADE.certificate]: b64("gw2.crt"), [TRADE.privateKey]: b64("gw2.key") };
    await agent.tradeRolesAnywhere(orders(), renewed, labels, at11 + RA_RETRY_MS + 1000, dial);
    expect(log).toHaveLength(3);
    expect(seen.every((x) => x.ok)).toBe(true);
  });

  it("renders a certificate whose trade was refused as refused, not waited on, and carries every other client's route (AFK-2972)", async () => {
    const p = await proxy(await stub("ra", [], true), []);
    const applied = new Map<string, any>();
    const credentials = {
      data: { [TRADE.certificate]: b64("gw.crt"), [TRADE.privateKey]: b64("gw.key"), "c2-token": Buffer.from("t").toString("base64") },
    };
    const kube = {
      async get(p: string) {
        if (p.endsWith("/secrets/afk-gateway-credentials")) return credentials;
        if (p.includes("/secrets/gw-")) return { data: { "tls.crt": "Yw==", "tls.key": "aw==" } };
        return applied.get(p) ?? null;
      },
      async apply(p: string, body: any) {
        applied.set(p, body);
        return body;
      },
      async remove(p: string) {
        applied.delete(p);
      },
      async list() {
        return [];
      },
    } as unknown as Kube;
    const sessions = JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" });
    const agent = new Agent(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: at(p), CELL_GATEWAY_UPSTREAM_TOKEN: "0", CELL_OPENBAO: "0", CELL_SESSIONS: sessions }), kube);
    const o = orders();
    o.clients.push({ id: "c2", model: null, products: [{ id: "p2", open: false, entries: [{ host: "api.example.com", mode: "inspect", inject: [{ header: "authorization", credential: "c2-token" }] }] }] });
    await agent.reconcileGateway(o, at11);
    expect(agent.raFailures.has(TRADE.certificate)).toBe(true);
    expect(applied.has("/api/v1/namespaces/afk-cell-fixture/secrets/afk-gateway-sessions")).toBe(false);
    const files = applied.get("/api/v1/namespaces/afk-cell-fixture/configmaps/afk-gateway").data as Record<string, string>;
    const listeners = JSON.parse(files["lds.yaml"]).resources as any[];
    // No replica is asked to open the hour that isn't there, and no listener signs with it.
    expect(files["lds.yaml"]).not.toContain("/etc/afk/sessions/");
    expect(listeners.some((l) => l.name.startsWith("inspect-bedrock"))).toBe(false);
    // The other client's host is served, and nothing waits on the refused trade.
    expect(listeners.filter((l) => JSON.stringify(l).includes("cred-c2-token")).length).toBeGreaterThan(0);
    expect(agent.gatewayWrites.at(-1)!.pending).toEqual([]);
    // The hub hears of the refused trade with the gateway's report (AFK-15210).
    expect((await agent.sessionReport())!.gateway!.trades).toEqual([
      { credential: TRADE.certificate, account: "a1", why: expect.stringMatching(/certificate/), since: new Date(at11).toISOString(), live: false },
    ]);
  });

  /** The agent's log lines while `fn` runs, as the cell's log reads them. */
  const logged = async (fn: () => Promise<unknown>): Promise<string[]> => {
    const lines: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      await fn();
    } finally {
      out.mockRestore();
    }
    return lines.filter((l) => l.includes("Roles Anywhere"));
  };

  it("tells the hub each trade failing since its last success, with its account, words and first failure, until one works (AFK-15210)", async () => {
    const seen: Seen[] = [];
    const p = await proxy(await stub("ra", seen), []);
    const agent = new Agent(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: at(p), CELL_GATEWAY_UPSTREAM_TOKEN: "0" }), kubeOf(new Map()));
    const held = { [TRADE.certificate]: b64("gw.crt"), [TRADE.privateKey]: b64("gw.key") };
    expect(agent.tradesReport(at11)).toEqual([]);
    // Refused: the proxy's CA doesn't vouch for Roles Anywhere's certificate.
    await agent.tradeRolesAnywhere(orders(), held, labels, at11, { ca: [read("proxy-ca.crt")] });
    const [first] = agent.tradesReport(at11);
    expect(first).toMatchObject({ credential: TRADE.certificate, account: "a1", since: "2026-10-31T11:00:00.000Z", live: false });
    expect(first.why).toMatch(/certificate/i);
    // Failing again keeps when it first failed.
    await agent.tradeRolesAnywhere(orders(), held, labels, at11 + RA_RETRY_MS, { ca: [read("proxy-ca.crt")] });
    expect(agent.tradesReport(at11 + RA_RETRY_MS)).toEqual([first]);
    // A trade that works is told no more, and its hour reads live.
    await agent.tradeRolesAnywhere(orders(), held, labels, at11 + 2 * RA_RETRY_MS, { ca: [read("public-ca.crt")] });
    expect(agent.tradesReport(at11 + 2 * RA_RETRY_MS)).toEqual([]);
    expect(seen.map((x) => x.ok)).toEqual([true]);
  });

  it("tells a failure beside a live hour as live, and as not once the hour lapses (AFK-15210)", async () => {
    const p = await proxy(await stub("ra", []), []);
    const agent = new Agent(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: at(p), CELL_GATEWAY_UPSTREAM_TOKEN: "0" }), kubeOf(new Map()));
    const held = { [TRADE.certificate]: b64("gw.crt"), [TRADE.privateKey]: b64("gw.key") };
    await agent.tradeRolesAnywhere(orders(), held, labels, at11, { ca: [read("public-ca.crt")] });
    // With a third of the hour left it trades again, and fails: the hour it holds still serves.
    await agent.tradeRolesAnywhere(orders(), held, labels, at11 + 41 * 60_000, { ca: [read("proxy-ca.crt")] });
    expect(agent.tradesReport(at11 + 41 * 60_000)).toMatchObject([{ credential: TRADE.certificate, live: true }]);
    expect(agent.tradesReport(at11 + 61 * 60_000)).toMatchObject([{ credential: TRADE.certificate, live: false }]);
  });

  it("counts a trade skipped for want of the certificate or its key as failed, saying which (AFK-15210)", async () => {
    const agent = new Agent(readConfig({ ...env }), kubeOf(new Map()));
    await agent.tradeRolesAnywhere(orders(), { [TRADE.certificate]: b64("gw.crt") }, labels, at11);
    expect(agent.tradesReport(at11)).toEqual([
      { credential: TRADE.certificate, account: "a1", why: "the gateway's credentials hold no private key for it", since: "2026-10-31T11:00:00.000Z", live: false },
    ]);
    await agent.tradeRolesAnywhere(orders(), { [TRADE.privateKey]: b64("gw.key") }, labels, at11 + 60_000);
    expect(agent.tradesReport(at11 + 60_000)).toMatchObject([{ why: "the gateway's credentials hold no certificate for it", since: "2026-10-31T11:00:00.000Z" }]);
    await agent.tradeRolesAnywhere(orders(), {}, labels, at11 + 120_000);
    expect(agent.tradesReport(at11 + 120_000)).toMatchObject([{ why: "the gateway's credentials hold no certificate or private key for it" }]);
  });

  it("logs a trade that keeps failing at least once an hour, not only when its reason changes (AFK-15210)", async () => {
    const p = await proxy(await stub("ra", [], true), []);
    const agent = new Agent(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: at(p), CELL_GATEWAY_UPSTREAM_TOKEN: "0" }), kubeOf(new Map()));
    const held = { [TRADE.certificate]: b64("gw.crt"), [TRADE.privateKey]: b64("gw.key") };
    const dial = { ca: [read("public-ca.crt")] };
    const trade = (ms: number) => logged(() => agent.tradeRolesAnywhere(orders(), held, labels, at11 + ms, dial));
    expect(await trade(0)).toEqual([expect.stringContaining(`Roles Anywhere trade of ${TRADE.certificate} failed: Roles Anywhere refused (403)`)]);
    // Tried again every RA_RETRY_MS for the same reason: quiet until the hour is out.
    for (let ms = RA_RETRY_MS; ms < RA_LOG_MS; ms += RA_RETRY_MS) expect(await trade(ms)).toEqual([]);
    expect(await trade(RA_LOG_MS)).toEqual([expect.stringContaining(`Roles Anywhere trade of ${TRADE.certificate} failed, failing since 2026-10-31T11:00:00.000Z: Roles Anywhere refused (403)`)]);
    expect(await trade(RA_LOG_MS + RA_RETRY_MS)).toEqual([]);
  });

  it("carries a chained gateway's token from AFK_EGRESS_AUTH", async () => {
    const log: Connects = [];
    const p = await proxy(await stub("ra", []), log);
    const auth = Buffer.from("env-1:secret-token").toString("base64");
    const agent = new Agent(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: at(p), AFK_EGRESS_AUTH: auth }), kubeOf(new Map()));
    await agent.tradeRolesAnywhere(orders(), { [TRADE.certificate]: b64("gw.crt"), [TRADE.privateKey]: b64("gw.key") }, labels, at11, { ca: [read("public-ca.crt")] });
    expect(log).toEqual([{ target: `${HOST}:443`, auth: `Basic ${auth}` }]);
  });
});
