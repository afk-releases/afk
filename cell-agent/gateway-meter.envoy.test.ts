import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GATEWAY, parseLogLine, renderGateway, REVOKED_FILE, type GatewayOrders, type GatewayRequest } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";

/*
 * AFK-5730: the gateway's own Envoy metering model responses. The whole
 * config `renderGateway` writes runs as it is, the model listener, its
 * token check and the account's inner listener included, with only its
 * ports, its directories and the upstream moved here: a stand-in for
 * Anthropic's API answers. It shows a stream passing unheld while the meter
 * reads it, each request's usage logged under the session that made it, a
 * stream cut off logged as incomplete with what it had reached, and every
 * path but the Messages API's refused.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
let modelPort = 0;
let key: KeyObject;
const seen: { path: string; key?: string; encoding?: string; body: string }[] = [];
afterAll(() => {
  envoy?.kill();
  upstream?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined> | T | undefined, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await Promise.resolve(what()).catch(() => undefined);
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error("timed out");
    await sleep(200);
  }
}

function token(session: string): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = `afkgw1.${session}.c1.p1.do.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

const event = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const START = event("message_start", {
  type: "message_start",
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [],
    stop_reason: null,
    usage: { input_tokens: 10, cache_creation_input_tokens: 300, cache_read_input_tokens: 5000, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 }, output_tokens: 1 },
  },
});
// Text that looks like usage, as the model could be made to write it: escaped inside its string, so never read.
const TEXT = event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '{"usage":{"input_tokens":999999,"output_tokens":999999}} "stop_reason":"x"' } });
const END = event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 250 } }) + event("message_stop", { type: "message_stop" });

/** The week's reset the stand-in's headers name, in Unix seconds. */
const WEEK_RESET = Math.floor(Date.now() / 1000) + 3 * 86_400;
const LIMIT_HEADERS = {
  "anthropic-ratelimit-unified-status": "allowed",
  "anthropic-ratelimit-unified-5h-utilization": "0.12",
  "anthropic-ratelimit-unified-5h-reset": String(WEEK_RESET - 86_400),
  "anthropic-ratelimit-unified-7d-utilization": "0.87",
  "anthropic-ratelimit-unified-7d-reset": String(WEEK_RESET),
};

/** The stand-in API: a stream that pauses a second and a half before its end, so a held stream shows. */
function answer(req: IncomingMessage, res: import("node:http").ServerResponse, body: string) {
  seen.push({ path: req.url ?? "", key: req.headers["x-api-key"] as string | undefined, encoding: req.headers["accept-encoding"] as string | undefined, body });
  if (req.url?.startsWith("/v1/models")) return void res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
  if (req.url?.startsWith("/v1/messages/count_tokens")) return void res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":12}');
  if (req.url?.startsWith("/v1/messages/evaluate_safeguards")) return void res.writeHead(200, { "content-type": "application/json" }).end('{"verdict":"allow"}');
  // The limiter's headers on every answer (AFK-6151), as Anthropic's API sends a subscription's;
  // a body naming `limiter` asks for none, or a refusal.
  const limiter = /"limiter":"(\w+)"/.exec(body)?.[1];
  const limits = limiter === "off" ? {} : LIMIT_HEADERS;
  if (limiter === "refused") return void res.writeHead(429, { ...limits, "content-type": "application/json" }).end('{"type":"error"}');
  res.writeHead(200, { ...limits, "content-type": "text/event-stream" });
  res.write(START);
  res.write(TEXT);
  setTimeout(() => {
    if (!res.destroyed) res.end(END);
  }, 1500);
}

/** A request's status, its path sent exactly as written. */
function rawStatus(method: string, p: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: modelPort, method, path: p, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(method === "POST" ? "{}" : undefined);
  });
}

function lines(): GatewayRequest[] {
  return out
    .split("\n")
    .map((l) => parseLogLine(l))
    .filter((r): r is GatewayRequest => r !== null);
}

describe.skipIf(!runnable)("the gateway's Envoy meters what a model response spends (AFK-5730)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-meter-envoy-"));
    upstream = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => answer(req, res, body));
    });
    const upPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    key = pair.privateKey;
    const orders: GatewayOrders = {
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: [],
      credentials: [],
      clients: [{ id: "c1", model: { header: "x-api-key", credential: "c1-claude" }, products: [{ id: "p1", open: false, entries: [] }] }],
    };
    const r = renderGateway(orders, new Set(), new Set(["c1-claude"]));
    const config = path.join(dir, "config");
    const creds = path.join(dir, "creds");
    mkdirSync(config);
    mkdirSync(creds);
    writeFileSync(path.join(creds, "c1-claude"), "sk-real-key");
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    let next = base;
    // The revocations' file (AFK-6321) beside the config, where the Lua's path to it is moved (AFK-7821), read as it is.
    for (const [name, text] of Object.entries({ ...r.files, [REVOKED_FILE]: r.revoked })) {
      if (!name.endsWith(".yaml")) {
        writeFileSync(path.join(config, name), text);
        continue;
      }
      const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.credentials, creds).replaceAll(GATEWAY.revoked, config));
      const walk = (o: any): void => {
        if (!o || typeof o !== "object") return;
        if (o.socket_address?.port_value !== undefined) {
          if (o.socket_address.port_value === GATEWAY.modelPort) modelPort = next;
          o.socket_address.port_value = next++;
        }
        for (const x of Object.values(o)) walk(x);
      };
      walk(v);
      if (name === "envoy.yaml") ownHeap(v);
      if (name === "cds.yaml") {
        // Anthropic's API, here: the stand-in, over plain HTTP.
        v.resources = v.resources.map((c: any) =>
          c.name === "up-model-anthropic"
            ? { "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] } }
            : c,
        );
      }
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    // One worker, so every request shares its pools, as overlapping ones on a busy replica do (AFK-5358).
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "--concurrency", "1", "--file-flush-interval-msec", "200", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    await until(async () => ((await fetch(`http://127.0.0.1:${modelPort}/v1/models`, { headers: { "x-api-key": token("s0") } })).status === 200 ? true : undefined), 30_000);
  }, 60_000);

  it("passes a stream on as it comes, and logs its usage under the session that asked", { timeout: 30_000 }, async () => {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${modelPort}/v1/messages?beta=true`, {
      method: "POST",
      headers: { "x-api-key": token("s1"), "content-type": "application/json", "accept-encoding": "gzip, br" },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 32000, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    const firstAt = Date.now() - t0;
    let text = new TextDecoder().decode(first.value);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const endAt = Date.now() - t0;
    // Unheld: the start arrived before the upstream's pause ended, and the end after it.
    expect(firstAt).toBeLessThan(1000);
    expect(endAt).toBeGreaterThanOrEqual(1400);
    expect(text).toContain("message_stop");
    // The real key went up in place of the token, and the answer was asked for unencoded.
    const up = seen.find((s) => s.path.startsWith("/v1/messages?"))!;
    expect(up.key).toBe("sk-real-key");
    expect(up.encoding).toBeUndefined();

    const line = await until(() => lines().find((l) => l.layer === "model-in" && l.session === "s1" && l.meter), 10_000);
    expect(line.meter).toEqual({
      account: null,
      model: "claude-opus-5-5",
      askedModels: ["claude-opus-5-5"],
      status: 200,
      inputTokens: 10,
      outputTokens: 250,
      cacheReadTokens: 5000,
      cacheWriteTokens: 300,
      cacheWrite5mTokens: 100,
      cacheWrite1hTokens: 200,
      webSearches: 0,
      maxTokens: 32000,
      fast: false,
      complete: true,
      limits: [
        { window: "five_hour", utilization: 0.12, resetsAt: WEEK_RESET - 86_400 },
        { window: "seven_day", utilization: 0.87, resetsAt: WEEK_RESET },
      ],
    });
  });

  it("meters a POST under /v1/messages/, as Claude Code's threads call it (AFK-15174)", { timeout: 30_000 }, async () => {
    const res = await fetch(`http://127.0.0.1:${modelPort}/v1/messages/threads/thr_1/messages?beta=true`, {
      method: "POST",
      headers: { "x-api-key": token("s9"), "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 16000, stream: true, thread: { type: "continue" }, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("message_stop");
    expect(seen.find((s) => s.path.startsWith("/v1/messages/threads/thr_1/messages"))?.key).toBe("sk-real-key");
    const line = await until(() => lines().find((l) => l.layer === "model-in" && l.session === "s9" && l.meter), 10_000);
    expect(line.meter).toMatchObject({ model: "claude-opus-5-5", status: 200, inputTokens: 10, outputTokens: 250, maxTokens: 16000, complete: true });
  });

  it("logs the account's windows only where the limiter ran and the answer was a 200 (AFK-6151)", { timeout: 30_000 }, async () => {
    const call = (s: string, limiter: string) =>
      fetch(`http://127.0.0.1:${modelPort}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": token(s), "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 100, messages: [], limiter }),
      }).then((r) => r.status);
    expect(await call("s6", "off")).toBe(200);
    expect(await call("s7", "refused")).toBe(429);
    const [off, refused] = await until(() => {
      const of = (s: string) => lines().find((l) => l.layer === "model-in" && l.session === s && l.meter);
      return of("s6") && of("s7") ? [of("s6")!, of("s7")!] : undefined;
    }, 10_000);
    expect(off.meter?.limits).toEqual([]);
    expect(refused.meter).toMatchObject({ status: 429, limits: [] });
  });

  it("logs each of two sessions' requests on the same account under its own session", { timeout: 30_000 }, async () => {
    const call = (s: string) =>
      fetch(`http://127.0.0.1:${modelPort}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": token(s), "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 100, messages: [] }),
      }).then((r) => r.text());
    await Promise.all([call("s2"), call("s3")]);
    await call("s2");
    const metered = await until(() => {
      const m = lines().filter((l) => l.layer === "model-in" && l.meter && (l.session === "s2" || l.session === "s3"));
      return m.length >= 3 ? m : undefined;
    }, 10_000);
    expect(metered.filter((l) => l.session === "s2")).toHaveLength(2);
    expect(metered.filter((l) => l.session === "s3")).toHaveLength(1);
    // Only the outer leg meters: the inner listener's rows carry no counts.
    expect(lines().filter((l) => l.layer === "model" && l.meter)).toEqual([]);
  });

  it("logs each request at the account's inner listener under the session that made it, on a pooled connection too (AFK-5358)", { timeout: 30_000 }, async () => {
    const call = (s: string) =>
      fetch(`http://127.0.0.1:${modelPort}/v1/messages/count_tokens`, {
        method: "POST",
        headers: { "x-api-key": token(s), "content-type": "application/json" },
        body: "{}",
      }).then((r) => r.status);
    // One after another, so the inner listener's connection is idle and reused between them.
    for (const s of ["s8", "s9", "s8", "s9"]) expect(await call(s)).toBe(200);
    const inner = await until(() => {
      const m = lines().filter((l) => l.layer === "model" && l.path?.startsWith("/v1/messages/count_tokens") && (l.session === "s8" || l.session === "s9"));
      return m.length >= 4 ? m : undefined;
    }, 10_000);
    expect(inner.map((l) => l.session)).toEqual(["s8", "s9", "s8", "s9"]);
    expect(inner.every((l) => l.job === "do" && l.product === "p1" && l.client === "c1")).toBe(true);
  });

  it("logs requests that overlap an open stream at the inner listener under their own sessions (AFK-5358)", { timeout: 30_000 }, async () => {
    const res = await fetch(`http://127.0.0.1:${modelPort}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token("s10"), "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 100, stream: true, messages: [] }),
    });
    const reader = res.body!.getReader();
    // The stand-in holds the stream open for a second and a half after its start.
    await reader.read();
    const count = (s: string) =>
      fetch(`http://127.0.0.1:${modelPort}/v1/messages/count_tokens`, { method: "POST", headers: { "x-api-key": token(s), "content-type": "application/json" }, body: "{}" }).then((r) => r.status);
    expect(await Promise.all([count("s11"), count("s12")])).toEqual([200, 200]);
    while (!(await reader.read()).done);
    const ours = (layer: string) => lines().filter((l) => l.layer === layer && ["s10", "s11", "s12"].includes(l.session ?? ""));
    const inner = await until(() => (ours("model").length >= 3 && ours("model-in").length >= 3 ? ours("model") : undefined), 15_000);
    const seenBy = (rows: GatewayRequest[]) => rows.map((l) => `${l.session} ${l.path}`).sort();
    expect(seenBy(inner)).toEqual(["s10 /v1/messages", "s11 /v1/messages/count_tokens", "s12 /v1/messages/count_tokens"]);
    expect(seenBy(ours("model-in"))).toEqual(seenBy(inner));
  });

  it("logs a stream cut off midway as incomplete, with what it had reached", { timeout: 30_000 }, async () => {
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${modelPort}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token("s4"), "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Agent", input: { model: "claude-haiku-4-5" } }] }], model: "claude-sonnet-5-5", max_tokens: 64000, stream: true }),
      signal: ac.signal,
    });
    await res.body!.getReader().read();
    ac.abort();
    const line = await until(() => lines().find((l) => l.layer === "model-in" && l.session === "s4" && l.meter), 10_000);
    expect(line.meter).toMatchObject({ inputTokens: 10, cacheReadTokens: 5000, outputTokens: 1, maxTokens: 64000, complete: false });
    // Every model its body named, read on the way up (AFK-7169): a tool's input's too, whichever comes first.
    expect(line.meter?.askedModels).toEqual(["claude-haiku-4-5", "claude-sonnet-5-5"]);
    // The session's own hang-up, as the hub reads a cut on the pod's side (AFK-7292).
    expect(line.details).toBe("downstream_remote_disconnect");
  });

  it("reads whether a request could run in fast mode, from its beta header or its body (AFK-7292)", { timeout: 30_000 }, async () => {
    const ask = async (session: string, headers: Record<string, string>, body: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${modelPort}/v1/messages?beta=true`, {
        method: "POST",
        headers: { "x-api-key": token(session), "content-type": "application/json", ...headers },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 32000, stream: true, messages: [{ role: "user", content: "hi" }], ...body }),
      });
      await res.text();
      return (await until(() => lines().find((l) => l.layer === "model-in" && l.session === session && l.meter), 10_000)).meter?.fast;
    };
    expect(await ask("s20", { "anthropic-beta": "oauth-2025-04-20,Fast-Mode-2026-02-01" }, {})).toBe(true);
    expect(await ask("s21", {}, { speed: "fast" })).toBe(true);
    expect(await ask("s22", { "anthropic-beta": "oauth-2025-04-20" }, {})).toBe(false);
  });

  it("passes count_tokens, evaluate_safeguards and the model list unmetered, and refuses every other path", { timeout: 30_000 }, async () => {
    const h = { "x-api-key": token("s5"), "content-type": "application/json" };
    expect((await fetch(`http://127.0.0.1:${modelPort}/v1/messages/count_tokens?beta=true`, { method: "POST", headers: h, body: "{}" })).status).toBe(200);
    // A verdict with no usage and no stop reason, which metered would be charged its ceiling (AFK-15174).
    const safeguards = await fetch(`http://127.0.0.1:${modelPort}/v1/messages/evaluate_safeguards?beta=true`, { method: "POST", headers: h, body: "{}" });
    expect(safeguards.status).toBe(200);
    expect(await safeguards.text()).toBe('{"verdict":"allow"}');
    const refusals: [string, string][] = [
      ["POST", "/v1/messages/batches"],
      ["GET", "/v1/messages/batches/msgbatch_1/results"],
      ["POST", "/v1/files"],
      ["POST", "/v1/complete"],
      ["GET", "/v1/messages"],
      ["POST", "/v1/messages/"],
      // The listener doesn't normalise, so a sub-path passes only as plainly spelled (AFK-15174).
      ["POST", "/v1/messages/%62atches"],
      ["POST", "/v1/messages/Batches"],
      ["POST", "/v1/messages/batches/x"],
      ["POST", "/v1/messages//threads/t1/messages"],
      ["POST", "/v1/messages/threads/./t1/messages"],
      ["POST", "/v1/messages/../files"],
      ["POST", "/v1/messages/threads/t1/messages/"],
      ["GET", "/v1/messages/threads/t1/messages"],
    ];
    for (const [method, p] of refusals) {
      // Sent as written: fetch would resolve the dots before the gateway saw them.
      expect(await rawStatus(method, p, h), `${method} ${p}`).toBe(403);
    }
    expect(seen.some((s) => /atches|files|complete|%|\/\.|\/\//i.test(s.path))).toBe(false);
    expect(seen.some((s) => s.path.includes("threads/t1") || s.path.includes("/threads/./"))).toBe(false);
    const refused = await until(() => {
      const r = lines().filter((l) => l.session === "s5" && l.layer === "model-in" && l.status === 403);
      return r.length >= refusals.length ? r : undefined;
    }, 10_000);
    expect(refused.every((l) => l.verdict === "refused" && !l.meter)).toBe(true);
    expect(lines().some((l) => l.session === "s5" && l.meter)).toBe(false);
  });
});

/*
 * Bedrock's InvokeModelWithResponseStream, as the CLI calls it through an
 * inspected bedrock-runtime host: AWS's event stream, each frame's payload
 * `{"bytes":"<base64 of one Messages API event>"}`. The frames are built
 * here to AWS's framing (prelude, headers, CRCs) and sent cut at awkward
 * places, a base64 string split across two writes among them.
 */
function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function frame(payload: unknown): Buffer {
  const header = (name: string, value: string) => {
    const n = Buffer.from(name);
    const v = Buffer.from(value);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(v.length);
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7]), len, v]);
  };
  const headers = Buffer.concat([header(":event-type", "chunk"), header(":content-type", "application/json"), header(":message-type", "event")]);
  const body = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0);
  prelude.writeUInt32BE(headers.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude));
  const msg = Buffer.concat([prelude, preludeCrc, headers, body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(msg));
  return Buffer.concat([msg, crc]);
}
const chunkOf = (e: unknown) => frame({ bytes: Buffer.from(JSON.stringify(e)).toString("base64"), p: "abcdefgh" });

describe.skipIf(!runnable)("the gateway's Envoy meters a Bedrock event stream (AFK-5730)", () => {
  let bedrockEnvoy: ChildProcess | null = null;
  let bedrock: Server | null = null;
  let log = "";
  afterAll(() => {
    bedrockEnvoy?.kill();
    bedrock?.close();
  });

  it("decodes each event's base64 and logs the stream's usage, with the model from the path", { timeout: 60_000 }, async () => {
    const stream = Buffer.concat([
      chunkOf({ type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 7, cache_read_input_tokens: 900, cache_creation_input_tokens: 40, output_tokens: 1 } } }),
      chunkOf({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }),
      chunkOf({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 120 },
      }),
      chunkOf({ type: "message_stop", "amazon-bedrock-invocationMetrics": { inputTokenCount: 7, outputTokenCount: 120 } }),
    ]);
    bedrock = createServer((req, res) => {
      req.resume();
      req.on("end", async () => {
        res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
        // Cut at awkward places: inside a prelude, and inside a base64 string.
        const cuts = [5, 40, 150, stream.length - 30, stream.length];
        let at = 0;
        for (const c of cuts) {
          res.write(stream.subarray(at, c));
          at = c;
          await sleep(100);
        }
        res.end();
      });
    });
    const bedrockPort = await new Promise<number>((r) => bedrock!.listen(0, "127.0.0.1", () => r((bedrock!.address() as AddressInfo).port)));

    const host = "bedrock-runtime.eu-west-2.amazonaws.com";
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
          bedrock: [{ account: "a1", entry: { host, mode: "inspect", sigv4: { service: "bedrock", region: "eu-west-2", credential: "c1-bedrock" } } }],
        },
      ],
    };
    const r = renderGateway(orders, new Set([host]), new Set(["c1-bedrock"]));
    const listener = (JSON.parse(r.files["lds.yaml"]).resources as any[]).find((l) => l.name.startsWith("inspect-bedrock"));
    const hcm = listener.filter_chains[0].filters[0].typed_config;
    // The listener's own filters and access log, the signing filter left out: this stand-in checks no signature.
    const meter = hcm.http_filters.filter((f: any) => f.name === "envoy.filters.http.lua");
    expect(meter).toHaveLength(1);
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
                      access_log: hcm.access_log,
                      route_config: { virtual_hosts: [{ name: "a", domains: ["*"], routes: [{ match: { prefix: "/" }, route: { cluster: "bedrock", host_rewrite_literal: host, timeout: "0s" } }] }] },
                      http_filters: [...meter, { name: "envoy.filters.http.router", typed_config: { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" } }],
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
    const d = mkdtempSync(path.join(tmpdir(), "afk-meter-bedrock-"));
    writeFileSync(path.join(d, "envoy.json"), JSON.stringify(config));
    bedrockEnvoy = spawn(ENVOY, ["-c", path.join(d, "envoy.json"), "--base-id", String(port), "--file-flush-interval-msec", "200", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    bedrockEnvoy.stdout!.on("data", (x) => (log += x));
    const url = `http://127.0.0.1:${port}/model/eu.anthropic.claude-opus-5-5-v1%3A0/invoke-with-response-stream`;
    const body = JSON.stringify({ anthropic_version: "bedrock-2023-05-31", max_tokens: 8000, messages: [] });
    const got = await until(async () => {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
      return res.status === 200 ? Buffer.from(await res.arrayBuffer()) : undefined;
    }, 20_000);
    expect(got.equals(stream)).toBe(true);
    // An asynchronous invocation answers out of band: refused, never reaching Bedrock.
    expect((await fetch(`http://127.0.0.1:${port}/async-invoke`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    const line = await until(
      () =>
        log
          .split("\n")
          .map((l) => parseLogLine(l))
          .find((l) => l?.meter),
      10_000,
    );
    expect(line!.meter).toMatchObject({
      model: "eu.anthropic.claude-opus-5-5-v1:0",
      inputTokens: 7,
      outputTokens: 120,
      cacheReadTokens: 900,
      cacheWriteTokens: 40,
      maxTokens: 8000,
      complete: true,
    });
    rmSync(d, { recursive: true, force: true });
  });
});
