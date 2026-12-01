import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect as h2Connect } from "node:http2";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { certKey, GATEWAY, gatewaySizes, renderGateway, REVOKED_FILE, sessionFile, signedFullWords, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";

/*
 * AFK-11538: the gateway's own Envoy signing a Bedrock request larger than
 * Envoy's own 1 MiB buffer. The whole config `renderGateway` writes runs as
 * it is, the proxy's token check and each Bedrock account's inspecting
 * listener included, with only its ports and directories moved here, a test
 * CA's certificate for Bedrock's host, and the upstream a stand-in that
 * records each request's body and how it was signed. Two accounts sign: one
 * on IAM keys, one on the hour of credentials the agent traded a Roles
 * Anywhere certificate for. A body of several MiB goes through each, over
 * HTTP/1.1 and HTTP/2, whole and signed over its hash; one past what a
 * signing listener holds is answered 413 in afk's words, with nothing sent.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const BEDROCK = "bedrock-runtime.eu-west-2.amazonaws.com";
const INVOKE = "/model/eu.anthropic.claude-opus-5-5/invoke-with-response-stream";
const TRUST = {
  trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
  profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
  roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
};

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
let proxyPort = 0;
let ca = "";
let key: KeyObject;
const seen: { path: string; authorization?: string; token?: string; hash?: string; bytes: number; sha: string }[] = [];
afterAll(() => {
  envoy?.kill();
  upstream?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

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

/** A session's token naming its account (AFK-2758), as the hub signs it. */
function token(session: string, account: string): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = `afkgw2.${session}.c1.p1.do.${account}.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

/** A CONNECT through the proxy, as Claude Code's HTTPS_PROXY makes it, and TLS to Bedrock's host in the tunnel. */
async function tunnel(t: string, alpn: string): Promise<TLSSocket> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const req = request({
      agent: false,
      host: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: `${BEDROCK}:443`,
      headers: { host: `${BEDROCK}:443`, "proxy-authorization": `Basic ${Buffer.from(`afk:${t}`).toString("base64")}` },
    });
    req.on("connect", (res, s) => (res.statusCode === 200 ? resolve(s) : reject(new Error(`CONNECT ${res.statusCode}`))));
    req.on("response", (res) => reject(new Error(`CONNECT ${res.statusCode}`)));
    req.on("error", reject);
    req.end();
  });
  return new Promise((resolve, reject) => {
    const s = tlsConnect({ socket, servername: BEDROCK, ca, ALPNProtocols: [alpn] }, () => resolve(s));
    s.on("error", reject);
  });
}

/** An invoke over HTTP/1.1, unsigned as Claude Code's placeholder credentials leave it: the status and what came back. */
async function send(t: string, body: Buffer): Promise<{ status: number; text: string }> {
  const tls = await tunnel(t, "http/1.1");
  return new Promise((resolve, reject) => {
    tls.write([`POST ${INVOKE} HTTP/1.1`, `host: ${BEDROCK}`, "content-type: application/json", `content-length: ${body.length}`, "connection: close", "", ""].join("\r\n"));
    tls.write(body);
    let text = "";
    tls.on("data", (d) => (text += d));
    tls.on("end", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0), text }));
    tls.on("error", reject);
  });
}

/** The same over HTTP/2, with no content-length. */
async function sendH2(t: string, body: Buffer): Promise<number> {
  const tls = await tunnel(t, "h2");
  const session = h2Connect(`https://${BEDROCK}`, { createConnection: () => tls });
  try {
    return await new Promise<number>((resolve, reject) => {
      const req = session.request({ ":method": "POST", ":path": INVOKE, "content-type": "application/json" });
      req.on("response", (h) => {
        req.resume();
        req.on("end", () => resolve(Number(h[":status"])));
      });
      req.on("error", reject);
      req.end(body);
    });
  } finally {
    session.close();
  }
}

/** A Messages request on Bedrock of `bytes` bytes, its conversation the bulk of it. */
const invoke = (bytes: number) => {
  const head = '{"anthropic_version":"bedrock-2023-05-31","max_tokens":8000,"messages":[{"role":"user","content":"';
  return Buffer.from(head + "x".repeat(bytes - head.length - 4) + '"}]}');
};

describe.skipIf(!runnable)("the gateway's Envoy signs a Bedrock request past 1 MiB (AFK-11538)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-bedrock-envoy-"));
    upstream = createServer((req, res) => {
      const hash = createHash("sha256");
      let bytes = 0;
      req.on("data", (d: Buffer) => {
        bytes += d.length;
        hash.update(d);
      });
      req.on("end", () => {
        const h = req.headers;
        seen.push({ path: req.url ?? "", authorization: h.authorization, token: h["x-amz-security-token"] as string | undefined, hash: h["x-amz-content-sha256"] as string | undefined, bytes, sha: hash.digest("hex") });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    const upPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    // A test CA, and Bedrock's host's certificate from it, as cert-manager would issue afk's CA's.
    const certs = path.join(dir, "certs");
    mkdirSync(certs);
    const ssl = (...args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, stdio: "pipe" });
      if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
    };
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
    ca = readFileSync(path.join(dir, "ca.crt"), "utf8");
    const k = path.join(certs, `${certKey(BEDROCK)}.key`);
    ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", k, "-out", "leaf.csr", "-subj", `/CN=${BEDROCK}`);
    writeFileSync(path.join(dir, "san.ext"), `subjectAltName=DNS:${BEDROCK}\n`);
    ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", path.join(certs, `${certKey(BEDROCK)}.crt`), "-days", "1", "-extfile", "san.ext");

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
          products: [{ id: "p1", open: false, entries: [] }],
          accounts: [],
          bedrock: [
            { account: "acct-key", entry: { host: BEDROCK, mode: "inspect", sigv4: { service: "bedrock", region: "eu-west-2", credential: "c1-bedrock-key" } } },
            {
              account: "acct-ra",
              entry: { host: BEDROCK, mode: "inspect", sigv4: { service: "bedrock", region: "eu-west-2", credential: "c1-ra-crt", rolesAnywhere: { privateKey: "c1-ra-key", ...TRUST } } },
            },
          ],
        },
      ],
    };
    const r = renderGateway(orders, new Set([BEDROCK]), new Set(["c1-bedrock-key", "c1-ra-crt", "c1-ra-key", "c1-ra-crt-session"]));
    const config = path.join(dir, "config");
    const creds = path.join(dir, "creds");
    const sessions = path.join(dir, "sessions");
    for (const d of [config, creds, sessions]) mkdirSync(d);
    writeFileSync(path.join(creds, "c1-bedrock-key"), "[default]\naws_access_key_id = AKIAFIXTUREKEY\naws_secret_access_key = fixture-secret\n");
    writeFileSync(path.join(sessions, "c1-ra-crt-session"), sessionFile({ accessKeyId: "ASIAFIXTUREHOUR", secretAccessKey: "fixture-hour-secret", sessionToken: "fixture-hour-token", expires: 0 }));
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    let next = base;
    for (const [name, text] of Object.entries({ ...r.files, [REVOKED_FILE]: r.revoked })) {
      if (!name.endsWith(".yaml")) {
        writeFileSync(path.join(config, name), text);
        continue;
      }
      const v = JSON.parse(
        text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.credentials, creds).replaceAll(GATEWAY.sessions, sessions).replaceAll(GATEWAY.certificates, certs).replaceAll(GATEWAY.revoked, config),
      );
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
        // Bedrock's host, here: the stand-in, over plain HTTP, named as the real one's endpoint.
        v.resources = v.resources.map((c: any) =>
          c.name.startsWith("up-") && c.transport_socket?.typed_config?.sni === BEDROCK
            ? {
                "@type": c["@type"],
                name: c.name,
                connect_timeout: "2s",
                load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { hostname: BEDROCK, address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] },
              }
            : c,
        );
      }
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    await until(async () => ((await send(token("s0", "acct-key"), invoke(1024))).status === 200 ? true : undefined), 30_000);
  }, 60_000);

  for (const [account, credential] of [
    ["acct-key", "AKIAFIXTUREKEY"],
    ["acct-ra", "ASIAFIXTUREHOUR"],
  ]) {
    it(`signs and sends a body of 8 MiB whole, over HTTP/1.1 and HTTP/2, for ${account}`, { timeout: 60_000 }, async () => {
      const body = invoke(8 * 1024 * 1024);
      const sha = createHash("sha256").update(body).digest("hex");
      const at = seen.length;
      const h1 = await send(token("s1", account), body);
      expect(h1.status, h1.text.slice(0, 500)).toBe(200);
      expect(await sendH2(token("s2", account), body)).toBe(200);
      const got = seen.slice(at);
      expect(got).toHaveLength(2);
      for (const s of got) {
        expect(s.path).toBe(INVOKE);
        expect(s.bytes).toBe(body.length);
        expect(s.sha).toBe(sha);
        // Signed over the whole body's hash, never as an unsigned payload.
        expect(s.hash).toBe(sha);
        expect(s.authorization).toMatch(new RegExp(`^AWS4-HMAC-SHA256 Credential=${credential}/\\d{8}/eu-west-2/bedrock/aws4_request, SignedHeaders=[^ ]*x-amz-content-sha256`));
        expect(s.token).toBe(account === "acct-ra" ? "fixture-hour-token" : undefined);
      }
    });
  }

  it("answers a body past what a signing listener holds 413 in afk's words, sending nothing", { timeout: 60_000 }, async () => {
    const { signedBufferBytes } = gatewaySizes();
    const at = seen.length;
    const past = await send(token("s3", "acct-ra"), invoke(signedBufferBytes + 1024));
    expect(past.status).toBe(413);
    expect(past.text).toContain(signedFullWords(signedBufferBytes));
    expect(seen.length).toBe(at);
  });
});
