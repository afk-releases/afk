import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GATEWAY, renderGateway, REVOKED_FILE, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { onFreePorts, PortTaken } from "./free-ports.fixture.ts";
import { RUN_FORWARDER, RUN_FORWARDER_SCRIPT } from "./templates.mts";
import { StepForwarder } from "./agent.mts";
import { PodForwarder } from "../src/lib/pod-forwarder.ts";
import { kiroTelemetryHost } from "../src/lib/kiro-fence.ts";

/*
 * AFK-9773: a session's runner's forwarder in front of the gateway's own
 * Envoy. The whole config `renderGateway` writes runs as it is, with only
 * its ports and directories moved here, and each upstream a stand-in that
 * records what reached it: the proxy's (dynamic forward proxy), Anthropic's
 * API and Kiro's collector. Each request is made twice, as a session made
 * it before (its token as the proxy's password, its key or its telemetry's
 * bearer) and through the forwarder holding nothing, and the gateway answers
 * both alike: a tunnel and a plain-HTTP request to a listed host, the
 * allow-list's refusals, a streamed model answer with the account's key put
 * in, and a Kiro engine's OTLP posts with the Kiro key put in. A request
 * with no token at all is refused, so it is the forwarder's token the
 * gateway reads.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const REGION = "eu-central-1";
const COLLECTOR = kiroTelemetryHost(REGION)!;
const KIRO_SLOT = "c1-kiro-slot";
const KIRO_KEY = "Bearer ksk_fixture_not_a_real_key_0123456789";
const CLAUDE_KEY = "sk-ant-api-fixture-not-a-key";

let dir = "";
let envoy: ChildProcess | null = null;
let stand: Server | null = null;
let out = "";
let key: KeyObject;
const gw = { proxy: 0, model: 0, telemetry: 0 };
const forwarders: PodForwarder[] = [];
const runs: ChildProcess[] = [];
const seen: { host: string; method: string; path: string; headers: IncomingHttpHeaders; body: string }[] = [];
afterAll(() => {
  envoy?.kill();
  stand?.close();
  for (const f of forwarders) f.close();
  for (const r of runs) r.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await what().catch(() => undefined);
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`timed out\n${out.slice(-3000)}`);
    await sleep(250);
  }
}

/** A session's token, as the hub signs it: with an account where it names one (AFK-2758), and a run's under its own job. */
function token(session: string, account?: string, job = "do"): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = account ? `afkgw2.${session}.c1.p1.${job}.${account}.${iat}.${iat + 3600}` : `afkgw1.${session}.c1.p1.${job}.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

const basic = (session: string, t: string) => `Basic ${Buffer.from(`${session}:${t}`).toString("base64")}`;

/** An HTTP request to a port on loopback: its status, its body, and how many parts the body came in. */
function call(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; text: string; parts: number }> {
  return new Promise((resolve, reject) => {
    const req = request({ agent: false, host: "127.0.0.1", port, method: o.method ?? "GET", path: o.path, headers: o.headers ?? {} }, (res) => {
      let text = "";
      let parts = 0;
      res.on("data", (d: Buffer) => ((text += d.toString("utf8")), parts++));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text, parts }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

/**
 * A fenced check's or eval's forwarder (AFK-9774), its script run as its
 * container runs it, given the run's proxy URL as its Secret gives it: its
 * proxy listener's port, and its model listener's where it is an eval's.
 */
async function runForwarder(id: string, t: string, model: boolean): Promise<{ proxy: number; model: number }> {
  // Both ports in one pick, and picked again where another process took one first (AFK-10378).
  return onFreePorts(2, async ([proxy, modelPort]) => {
    const at = { proxy, model: modelPort };
    let said = "";
    const child = spawn(process.execPath, ["-e", RUN_FORWARDER_SCRIPT, String(at.proxy), ...(model ? [String(at.model), String(gw.model)] : [])], {
      env: { PATH: process.env.PATH ?? "", [RUN_FORWARDER.env]: `http://${id}:${t}@127.0.0.1:${gw.proxy}` } as unknown as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    runs.push(child);
    let closed = false;
    child.once("close", () => (closed = true));
    child.stdout!.on("data", (d) => (said += d));
    child.stderr!.on("data", (d) => (said += d));
    await until(async () => (said.includes("listening on") || closed ? true : undefined), 10_000);
    if (closed && said === "afk forwarder: EADDRINUSE\n") throw new PortTaken(said);
    if (!said.includes("listening on")) throw new Error(`the forwarder ended before listening, exit ${child.exitCode ?? child.signalCode}: ${JSON.stringify(said)}`);
    expect(said).not.toContain(t);
    return at;
  });
}

/** The listed hosts' port: a tunnel on any port but 22 and 80 carries only a ClientHello naming its host (AFK-13667, AFK-13742), and these carry plain HTTP. */
const TUNNELLED = 22;

/** A CONNECT to `host:22` on `port`, with this Proxy-Authorization or none, and a plain GET through the tunnel where it opens: the CONNECT's status and the tunnel's answer. */
function tunnel(port: number, host: string, auth: string | null): Promise<{ status: number; answer: string }> {
  return new Promise((resolve, reject) => {
    const s = netConnect(port, "127.0.0.1", () => s.write(`CONNECT ${host}:${TUNNELLED} HTTP/1.1\r\nHost: ${host}:${TUNNELLED}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}\r\n`));
    let buf = "";
    let status = 0;
    s.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      if (!status) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        status = Number(/^HTTP\/1\.1 (\d{3})/.exec(buf)?.[1] ?? 0);
        buf = buf.slice(end + 4);
        if (status !== 200) return void (s.destroy(), resolve({ status, answer: "" }));
        s.write(`GET /through HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      }
    });
    // The far side's answer, less its Date, which only says when.
    s.on("end", () => resolve({ status, answer: buf.replace(/^date: .*\r\n/im, "") }));
    s.on("error", reject);
  });
}

describe.skipIf(!runnable)("a session's forwarder in front of the gateway's Envoy (AFK-9773)", () => {
  let claude: PodForwarder;
  let kiro: PodForwarder;
  let claudeToken = "";
  let kiroToken = "";

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-forwarder-envoy-"));
    // Every upstream at once: what it was asked, and an answer in its own shape.
    stand = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ host: req.headers.host ?? "", method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
        if (req.url?.startsWith("/v1/messages")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
          setTimeout(() => res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'), 300);
          return;
        }
        res.writeHead(200, { "content-type": "text/plain" }).end(`stand-in answered ${req.method} ${req.url}\n`);
      });
    });
    const upPort = await new Promise<number>((r) => stand!.listen(0, "127.0.0.1", () => r((stand!.address() as AddressInfo).port)));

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
          model: { header: "x-api-key", credential: "c1-claude" },
          products: [{ id: "p1", open: false, entries: [{ host: "listed.example.com", port: TUNNELLED, mode: "tunnel" }, { host: "plain.example.com", mode: "tunnel" }] }],
          kiro: [{ account: "acct-kiro", entries: [], telemetry: { host: COLLECTOR, credential: KIRO_SLOT } }],
        },
      ],
    };
    const r = renderGateway(orders, new Set(), new Set(["c1-claude", KIRO_SLOT]));
    const config = path.join(dir, "config");
    const creds = path.join(dir, "creds");
    mkdirSync(config);
    mkdirSync(creds);
    writeFileSync(path.join(creds, "c1-claude"), CLAUDE_KEY);
    writeFileSync(path.join(creds, KIRO_SLOT), KIRO_KEY);
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    let next = base;
    for (const [name, text] of Object.entries({ ...r.files, [REVOKED_FILE]: r.revoked })) {
      if (!name.endsWith(".yaml")) {
        writeFileSync(path.join(config, name), text);
        continue;
      }
      const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.credentials, creds).replaceAll(GATEWAY.revoked, config));
      const walk = (o: any): void => {
        if (!o || typeof o !== "object") return;
        if (o.socket_address?.port_value !== undefined) {
          if (o.socket_address.port_value === GATEWAY.proxyPort) gw.proxy = next;
          if (o.socket_address.port_value === GATEWAY.modelPort) gw.model = next;
          if (o.socket_address.port_value === GATEWAY.telemetryPort) gw.telemetry = next;
          o.socket_address.port_value = next++;
        }
        for (const x of Object.values(o)) walk(x);
      };
      walk(v);
      if (name === "envoy.yaml") ownHeap(v);
      if (name === "cds.yaml") {
        // The proxy's far side, Anthropic's API and Kiro's collector, here: the stand-in, over plain HTTP.
        v.resources = v.resources.map((c: any) =>
          c.name === "dfp" || c.name === "up-model-anthropic" || c.name.startsWith("up-kiro-telemetry")
            ? { "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] } }
            : c,
        );
      }
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    claudeToken = token("s1");
    kiroToken = token("s2", "acct-kiro");
    await until(async () => ((await call(gw.model, { path: "/v1/models", headers: { "x-api-key": claudeToken } })).status === 200 ? true : undefined), 30_000);
    // Two sessions' runners, each armed with its own token, as each pod's is.
    claude = await PodForwarder.listen();
    claude.arm({ host: "127.0.0.1", ports: gw }, "s1", claudeToken);
    kiro = await PodForwarder.listen();
    kiro.arm({ host: "127.0.0.1", ports: gw }, "s2", kiroToken);
    forwarders.push(claude, kiro);
  }, 60_000);

  it("opens a tunnel to a listed host, and refuses one to a host the list doesn't hold, as the token itself does", { timeout: 30_000 }, async () => {
    const direct = await tunnel(gw.proxy, "listed.example.com", basic("s1", claudeToken));
    const forwarded = await tunnel(claude.ports.proxy, "listed.example.com", null);
    expect(direct.status).toBe(200);
    expect(forwarded).toEqual(direct);
    expect(forwarded.answer).toContain("stand-in answered GET /through");
    const refusedDirect = await tunnel(gw.proxy, "refused.example.com", basic("s1", claudeToken));
    expect(refusedDirect.status).toBe(403);
    expect(await tunnel(claude.ports.proxy, "refused.example.com", null)).toEqual(refusedDirect);
    // With no token at all the gateway asks for one: it is the forwarder's it reads.
    expect((await tunnel(gw.proxy, "listed.example.com", null)).status).toBe(407);
  });

  it("serves a plain-HTTP request through the proxy, and refuses an unlisted host's with the gateway's own words, as the token itself does", { timeout: 30_000 }, async () => {
    for (const host of ["plain.example.com", "refused.example.com"]) {
      const direct = await call(gw.proxy, { path: `http://${host}/x`, headers: { host, "proxy-authorization": basic("s1", claudeToken) } });
      const forwarded = await call(claude.ports.proxy, { path: `http://${host}/x`, headers: { host } });
      expect({ status: forwarded.status, text: forwarded.text }, host).toEqual({ status: direct.status, text: direct.text });
    }
    const refused = await call(claude.ports.proxy, { path: "http://refused.example.com/x", headers: { host: "refused.example.com" } });
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("not on the session's allow-list");
    expect((await call(gw.proxy, { path: "http://plain.example.com/x", headers: { host: "plain.example.com" } })).status).toBe(407);
  });

  it("streams a model answer with the account's key put in, for a placeholder key, as for the token itself", { timeout: 30_000 }, async () => {
    const ask = { method: "POST", path: "/v1/messages?beta=true", body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 100, stream: true, messages: [] }) };
    const at = seen.length;
    const direct = await call(gw.model, { ...ask, headers: { "content-type": "application/json", "x-api-key": claudeToken } });
    const forwarded = await call(claude.ports.model, { ...ask, headers: { "content-type": "application/json", "x-api-key": "afk-gateway-placeholder-ANTHROPIC_API_KEY" } });
    expect(direct.status).toBe(200);
    expect({ status: forwarded.status, text: forwarded.text }).toEqual({ status: direct.status, text: direct.text });
    expect(forwarded.parts).toBeGreaterThanOrEqual(2);
    const got = seen.slice(at).filter((s) => s.path.startsWith("/v1/messages"));
    expect(got).toHaveLength(2);
    for (const s of got) {
      expect(s.headers["x-api-key"]).toBe(CLAUDE_KEY);
      expect(s.headers["proxy-authorization"]).toBeUndefined();
      expect(JSON.stringify(s.headers)).not.toContain("afk-gateway-placeholder");
    }
    expect((await call(gw.model, { ...ask, headers: { "content-type": "application/json" } })).status).toBe(401);
  });

  it("sends a Kiro engine's telemetry on with the Kiro key put in, with no OTLP headers, as with the token as its bearer", { timeout: 30_000 }, async () => {
    const post = (p: string) => ({ method: "POST", path: p, headers: { "content-type": "application/json", host: "afk-cell-gateway" }, body: '{"resourceMetrics":[]}' });
    const at = seen.length;
    for (const p of ["/v1/metrics", "/v1/traces"]) {
      const direct = await call(gw.telemetry, { ...post(p), headers: { ...post(p).headers, authorization: `Bearer ${kiroToken}` } });
      const forwarded = await call(kiro.ports.telemetry, post(p));
      expect(direct.status, p).toBe(200);
      expect({ status: forwarded.status, text: forwarded.text }, p).toEqual({ status: direct.status, text: direct.text });
    }
    const got = seen.slice(at);
    expect(got.map((s) => s.path)).toEqual(["/v1/metrics", "/v1/metrics", "/v1/traces", "/v1/traces"]);
    for (const s of got) {
      expect(s.headers.authorization).toBe(KIRO_KEY);
      expect(s.headers["proxy-authorization"]).toBeUndefined();
    }
    // Only the two OTLP paths, as before.
    expect((await call(kiro.ports.telemetry, post("/v1/logs"))).status).toBe(403);
    expect((await call(gw.telemetry, post("/v1/metrics"))).status).toBe(401);
  });

  it("serves a check's run through its pod's forwarder as through the run's proxy URL, and refuses it the model (AFK-9774)", { timeout: 30_000 }, async () => {
    const t = token("run-1", undefined, "check");
    const check = await runForwarder("run-1", t, false);
    const direct = await tunnel(gw.proxy, "listed.example.com", basic("run-1", t));
    expect(direct.status).toBe(200);
    expect(await tunnel(check.proxy, "listed.example.com", null)).toEqual(direct);
    const refused = await tunnel(gw.proxy, "refused.example.com", basic("run-1", t));
    expect(refused.status).toBe(403);
    expect(await tunnel(check.proxy, "refused.example.com", null)).toEqual(refused);
    const plain = await call(gw.proxy, { path: "http://plain.example.com/x", headers: { host: "plain.example.com", "proxy-authorization": basic("run-1", t) } });
    const forwarded = await call(check.proxy, { path: "http://plain.example.com/x", headers: { host: "plain.example.com" } });
    expect({ status: forwarded.status, text: forwarded.text }).toEqual({ status: plain.status, text: plain.text });
  });

  it("streams an eval's model answer through its pod's forwarder, with the account's key put in, as with its token (AFK-9774)", { timeout: 30_000 }, async () => {
    const t = token("s3", undefined, "eval");
    const evalRun = await runForwarder("s3", t, true);
    const ask = { method: "POST", path: "/v1/messages?beta=true", body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 100, stream: true, messages: [] }) };
    const at = seen.length;
    const direct = await call(gw.model, { ...ask, headers: { "content-type": "application/json", authorization: `Bearer ${t}` } });
    const forwarded = await call(evalRun.model, { ...ask, headers: { "content-type": "application/json", authorization: "Bearer afk-gateway-placeholder-CLAUDE_CODE_OAUTH_TOKEN" } });
    expect(direct.status).toBe(200);
    expect({ status: forwarded.status, text: forwarded.text }).toEqual({ status: direct.status, text: direct.text });
    expect(forwarded.parts).toBeGreaterThanOrEqual(2);
    const got = seen.slice(at).filter((s) => s.path.startsWith("/v1/messages"));
    expect(got).toHaveLength(2);
    for (const s of got) {
      expect(s.headers["x-api-key"]).toBe(CLAUDE_KEY);
      expect(JSON.stringify(s.headers)).not.toContain("afk-gateway-placeholder");
    }
  });

  it("serves a fenced build's RUN steps through the agent's step forwarder as through the run's proxy URL, and only by the build's step credential (AFK-10183)", { timeout: 30_000 }, async () => {
    const t = token("img-1", undefined, "build");
    const steps = new StepForwarder(async () => ["127.0.0.1"]);
    try {
      const port = await steps.start({ host: "127.0.0.1", port: gw.proxy }, 0, "127.0.0.1");
      const step = await steps.mint({ id: "c1", slug: "c1", name: "C1" }, { id: "img-1", token: t }, Date.now() + 3_600_000);
      const auth = basic("img-1", step.credential);
      const direct = await tunnel(gw.proxy, "listed.example.com", basic("img-1", t));
      expect(direct.status).toBe(200);
      expect(await tunnel(port, "listed.example.com", auth)).toEqual(direct);
      const refused = await tunnel(gw.proxy, "refused.example.com", basic("img-1", t));
      expect(refused.status).toBe(403);
      expect(await tunnel(port, "refused.example.com", auth)).toEqual(refused);
      const plain = await call(gw.proxy, { path: "http://plain.example.com/x", headers: { host: "plain.example.com", "proxy-authorization": basic("img-1", t) } });
      const forwarded = await call(port, { path: "http://plain.example.com/x", headers: { host: "plain.example.com", "proxy-authorization": auth } });
      expect({ status: forwarded.status, text: forwarded.text }).toEqual({ status: plain.status, text: plain.text });
      // The gateway, given the step credential itself, refuses it; the step forwarder, given none, refuses it too.
      expect((await tunnel(gw.proxy, "listed.example.com", auth)).status).not.toBe(200);
      expect((await tunnel(port, "listed.example.com", null)).status).toBe(407);
      step.retire();
      await steps.synced();
      expect((await tunnel(port, "listed.example.com", auth)).status).toBe(407);
      expect(out).not.toContain(step.credential);
    } finally {
      await steps.stop();
    }
  });

  it("leaves no token of a session's in Envoy's output", () => {
    expect(out).not.toContain(claudeToken);
    expect(out).not.toContain(kiroToken);
  });
});
