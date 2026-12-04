import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer, type Server as TlsServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { noCloudCellBody } from "../../cell-agent/gateway.mts";
import { kiroQuery } from "./kiro-engine";
import { repoInstructions } from "./repo-instructions";
import type { RepoInstructions } from "./runner-protocol";

/*
 * AFK-7095: the runner image's own kiro-cli (3.2.1, its v3 engine), driven as
 * a session's runner drives it, against a stand-in for Kiro's three hosts on
 * loopback: management in `kiro-stub.ts`'s shapes, runtime answering each
 * model call with one scripted reply (AWS event-stream frames) and keeping
 * its request, and app.kiro.dev serving a cloud config in Smithy RPCv2 CBOR.
 * kiro-cli reaches it as its HTTPS_PROXY, trusting a test CA, so nothing
 * leaves the machine. It shows an org's steering reaching the model beside
 * afk's briefing, a lock on steering stopping the session before any model
 * call, and a seat with cloud config off running as before.
 *
 * The same stand-in shows where a repo's own instructions reach the model
 * (AFK-9118): kiro-cli sends only an AGENTS.md at the root of its cwd, and none in
 * a repo under the cwd before a tool touches it, no CLAUDE.md, and nothing of
 * a clone outside the cwd, as a Do's in its scratch is, until afk carries
 * them as steering.
 *
 * It needs kiro-cli where the runner image puts it, `/opt/afk/bin/kiro-cli`
 * (or `AFK_KIRO_CLI`), and openssl, and skips anywhere else: the lander's
 * check container has neither.
 */
const KIRO = process.env.AFK_KIRO_CLI ?? "/opt/afk/bin/kiro-cli";
const runnable = existsSync(KIRO) && spawnSync("openssl", ["version"], { cwd: tmpdir(), stdio: "ignore" }).status === 0;
const HOSTS = ["app.kiro.dev", "management.eu-central-1.kiro.dev", "runtime.eu-central-1.kiro.dev"];

let dir = "";
let proxy: Server | null = null;
const inner: TlsServer[] = [];
let proxyPort = 0;
/** What the stand-in's app.kiro.dev serves: null for cloud config off. */
let cloud: { layers: unknown[]; files: { path: string; type: string; content: string }[] } | null = null;
/**
 * How the stand-in's app.kiro.dev answers instead, where set (AFK-10541): "gateway", the cell gateway's own answer
 * for a sign-in on a region with no cell; a status, Kiro refusing the bearer as it answered a sign-in on 26 Nov 2026.
 */
let cloudAnswer: "gateway" | number | null = null;
const modelCalls: string[] = [];
const configCalls: string[] = [];

/* A minimal CBOR encoder: what Smithy's RPCv2 CBOR protocol reads. */
function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}
function cbor(v: unknown): Buffer {
  if (v === null || v === undefined) return Buffer.from([0xf6]);
  if (typeof v === "boolean") return Buffer.from([v ? 0xf5 : 0xf4]);
  if (typeof v === "number") return head(0, v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  const e = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
  return Buffer.concat([head(5, e.length), ...e.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

/* One AWS event-stream frame, as the runtime streams a model's reply. */
function frame(eventType: string, payload: unknown): Buffer {
  const header = (name: string, value: string) => {
    const n = Buffer.from(name);
    const v = Buffer.from(value);
    const b = Buffer.alloc(4 + n.length + v.length);
    b[0] = n.length;
    n.copy(b, 1);
    b[1 + n.length] = 7;
    b.writeUInt16BE(v.length, 2 + n.length);
    v.copy(b, 4 + n.length);
    return b;
  };
  const headers = Buffer.concat([header(":message-type", "event"), header(":event-type", eventType), header(":content-type", "application/json")]);
  const body = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(16 + headers.length + body.length, 0);
  prelude.writeUInt32BE(headers.length, 4);
  const pc = Buffer.alloc(4);
  pc.writeUInt32BE(crc32(prelude) >>> 0, 0);
  const message = Buffer.concat([prelude, pc, headers, body]);
  const mc = Buffer.alloc(4);
  mc.writeUInt32BE(crc32(message) >>> 0, 0);
  return Buffer.concat([message, mc]);
}

function answer(host: string, url: string, headers: Record<string, string | string[] | undefined>, body: Buffer, res: import("node:http").ServerResponse): unknown {
  if (host === "app.kiro.dev") {
    const op = /\/operation\/(\w+)$/.exec(url)?.[1] ?? "";
    configCalls.push(op);
    const out = (status: number, v: unknown) => res.writeHead(status, { "content-type": "application/cbor", "smithy-protocol": "rpc-v2-cbor" }).end(cbor(v));
    if (cloudAnswer === "gateway") return res.writeHead(403, { "content-type": "application/cbor", "smithy-protocol": "rpc-v2-cbor" }).end(noCloudCellBody());
    if (typeof cloudAnswer === "number") return out(cloudAnswer, { message: "Unauthorized" });
    if (!cloud) return out(403, { __type: "com.amazon.kirowebportalservice#CloudConfigNotEnabledException", message: "Cloud config is not enabled" });
    if (op === "GetResolvedConfigManifest") {
      return out(200, {
        versionId: "v1",
        status: "full",
        owner: { entityId: "org", instanceId: "inst" },
        layers: cloud.layers,
        files: cloud.files.map((f) => ({ path: f.path, type: f.type, scope: "organization", source: "standin", checksum: "sha256:0", size: Buffer.byteLength(f.content) })),
      });
    }
    return out(200, { versionId: "v1", contents: cloud.files.map((f) => ({ path: f.path, type: f.type, scope: "organization", source: "standin", content: f.content })) });
  }
  const target = String(headers["x-amz-target"] ?? "");
  const json = (v: unknown) => res.writeHead(200, { "content-type": "application/x-amz-json-1.0" }).end(JSON.stringify(v));
  if (host.startsWith("runtime.")) {
    if (!target.endsWith("GenerateAssistantResponse")) return json({});
    modelCalls.push(body.toString("utf8"));
    res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
    return void res.end(frame("assistantResponseEvent", { content: "Done." }));
  }
  if (target === "AmazonCodeWhispererService.GetProfile") return json({ profile: { arn: "arn:aws:codewhisperer:eu-central-1:000000000000:profile/STANDIN", profileName: "Stand-in seat", status: "ACTIVE" } });
  if (target === "KiroControlPlaneBearerService.ListAvailableModels") return json({ models: [{ modelId: "claude-sonnet-5.5", modelName: "Claude Sonnet 5.5", rateMultiplier: 1.3 }], defaultModel: { modelId: "claude-sonnet-5.5" } });
  return json({});
}

beforeAll(async () => {
  if (!runnable) return;
  dir = mkdtempSync(path.join(tmpdir(), "kiro-cloud-engine-"));
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
  const ports = new Map<string, number>();
  for (const host of HOSTS) {
    ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${host}.key`, "-out", `${host}.csr`, "-subj", `/CN=${host}`);
    writeFileSync(path.join(dir, "san.ext"), `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\n`);
    ssl("x509", "-req", "-in", `${host}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${host}.crt`, "-days", "1", "-extfile", "san.ext");
    const server = createTlsServer({ key: readFileSync(path.join(dir, `${host}.key`)), cert: readFileSync(path.join(dir, `${host}.crt`)) }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (d: Buffer) => chunks.push(d));
      req.on("end", () => answer(host, req.url ?? "/", req.headers, Buffer.concat(chunks), res));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    inner.push(server);
    ports.set(host, (server.address() as AddressInfo).port);
  }
  proxy = createServer((_req, res) => res.writeHead(403).end());
  proxy.on("connect", (req, client, headBytes) => {
    const port = ports.get(String(req.url).split(":")[0]);
    if (!port) return void client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const up = connect(port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (headBytes.length) up.write(headBytes);
      up.pipe(client);
      client.pipe(up);
    });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => proxy!.listen(0, "127.0.0.1", () => r()));
  proxyPort = (proxy.address() as AddressInfo).port;
}, 60_000);

afterAll(() => {
  proxy?.close();
  for (const s of inner) s.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** One session of one turn, as the runner starts one: what it ended on and what the model was sent. */
async function session(
  lay?: (cwd: string, root: string) => void,
  instructions?: RepoInstructions[],
): Promise<{ error: string | null; result: Record<string, unknown> | null; calls: string[] }> {
  const root = mkdtempSync(path.join(dir, "s-"));
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  lay?.(cwd, root);
  const at = modelCalls.length;
  let sent = false;
  const prompt = {
    [Symbol.asyncIterator]: (): AsyncIterator<unknown> => ({
      next: () => {
        if (sent) return Promise.resolve({ value: undefined, done: true });
        sent = true;
        return Promise.resolve({ value: { type: "user", message: { role: "user", content: "AFK-PROMPT-MARKER" } }, done: false });
      },
    }),
  };
  const ca = path.join(dir, "ca.crt");
  const q = kiroQuery({
    prompt,
    options: {
      cwd,
      env: { HOME: home, PATH: process.env.PATH ?? "", KIRO_API_KEY: "ksk_placeholder_the_gateway_puts_the_key_in", HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NODE_EXTRA_CA_CERTS: ca, SSL_CERT_FILE: ca },
      systemPrompt: { append: "AFK-BRIEFING-MARKER: the session's briefing." },
      canUseTool: async () => ({ behavior: "deny", message: "no call runs here" }),
    },
    engine: { kind: "kiro", command: KIRO, region: "eu-central-1", creditPrice: 0.04, ...(instructions ? { instructions } : {}) },
  });
  let error: string | null = null;
  let result: Record<string, unknown> | null = null;
  try {
    for await (const m of q) if ((m as { type?: string }).type === "result") result = m as Record<string, unknown>;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    q.close();
    await q.ended();
  }
  return { error, result, calls: modelCalls.slice(at) };
}

const steering = { path: "steering/org-rules.md", type: "STEERING", content: "---\ninclusion: always\n---\nORG-STEERING-MARKER: the org's own rule.\n" };

describe.skipIf(!runnable)("kiro-cli's own engine on a stand-in seat's cloud config (AFK-7095)", () => {
  it("runs as before where the org has cloud config off", { timeout: 120_000 }, async () => {
    cloud = null;
    const { error, result, calls } = await session();
    expect(error).toBeNull();
    expect(result).toMatchObject({ is_error: false, result: expect.stringContaining("Done.") });
    // The engine may call the model again to carry on after a reply with no stop of its own: each is sent the same steering.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]).toContain("AFK-BRIEFING-MARKER");
    expect(calls[0]).not.toContain("ORG-STEERING-MARKER");
  });

  it("loads an org's published steering beside afk's briefing, through the cloud config's two calls", { timeout: 120_000 }, async () => {
    cloud = { layers: [{ scope: "organization", displayName: "Stand-in org" }], files: [steering] };
    const at = configCalls.length;
    const { error, calls } = await session();
    expect(error).toBeNull();
    expect(configCalls.slice(at)).toEqual(["GetResolvedConfigManifest", "GetResolvedConfigContents"]);
    expect(calls.length).toBeGreaterThan(0);
    const sent = calls[0];
    expect(sent).toContain("ORG-STEERING-MARKER");
    expect(sent).toContain("AFK-BRIEFING-MARKER");
    // The org's is global steering, afk's the workspace's, which Kiro says wins where the two conflict.
    expect(sent.indexOf("### org-rules [Global]")).toBeGreaterThan(-1);
    expect(sent.indexOf("### afk-briefing [Workspace]")).toBeGreaterThan(sent.indexOf("### org-rules [Global]"));
  });

  it("reads the gateway's own answer for a region with no cell as cloud config off, and runs (AFK-10541)", { timeout: 120_000 }, async () => {
    cloud = null;
    cloudAnswer = "gateway";
    try {
      const { error, calls } = await session();
      expect(error).toBeNull();
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0]).toContain("AFK-BRIEFING-MARKER");
    } finally {
      cloudAnswer = null;
    }
  });

  it("stops before any model call where Kiro refuses the pull and nothing is cached (AFK-10541)", { timeout: 120_000 }, async () => {
    cloud = { layers: [{ scope: "organization", displayName: "Stand-in org", composeRules: { STEERING: "LOCKED" } }], files: [steering] };
    cloudAnswer = 401;
    try {
      const { error, calls } = await session();
      expect(error).toMatch(/^kiro-cli couldn't read this seat's cloud config from Kiro \([^)]*401[^)]*\), and nothing of it is cached, so afk can't tell whether the seat's organization locks afk's briefing or skills, and stopped the session\. afk tries the account again after an hour\. \[kiro-cloud-unread:pull:[^\]]+\]$/);
      expect(calls).toEqual([]);
    } finally {
      cloudAnswer = null;
    }
  });

  it("stops before any model call where kiro-cli refuses the manifest and nothing is cached (AFK-10708)", { timeout: 120_000 }, async () => {
    // A manifest with no layers, which the engine refuses whole.
    cloud = { layers: [], files: [] };
    const { error, calls } = await session();
    expect(error).toMatch(/^kiro-cli couldn't read this seat's cloud config from Kiro \(manifestRefused: noLayers\), and nothing of it is cached, .* and stopped the session\. afk tries the account again after an hour\. \[kiro-cloud-unread:pull:[^\]]+\]$/);
    expect(calls).toEqual([]);
  });

  it("stops before any model call where kiro-cli can't write its cache and nothing is cached (AFK-10708)", { timeout: 120_000 }, async () => {
    cloud = { layers: [{ scope: "organization", displayName: "Stand-in org", composeRules: { STEERING: "LOCKED" } }], files: [steering] };
    // A file where the engine makes its cache's directory, so its write throws.
    const { error, calls } = await session((_cwd, root) => {
      mkdirSync(path.join(root, "home", ".kiro"), { recursive: true });
      writeFileSync(path.join(root, "home", ".kiro", "cloud-cache"), "");
    });
    expect(error).toMatch(/^kiro-cli couldn't read this seat's cloud config from Kiro \(writeFailed[^)]*\), and nothing of it is cached, .* and stopped the session\. afk tries the account again after an hour\. \[kiro-cloud-unread:pull:[^\]]+\]$/);
    expect(calls).toEqual([]);
  });

  it("stops before any model call where the org locks steering", { timeout: 120_000 }, async () => {
    cloud = { layers: [{ scope: "organization", displayName: "Stand-in org", composeRules: { STEERING: "LOCKED" } }], files: [steering] };
    const { error, calls } = await session();
    expect(error).toMatch(/^This seat's Kiro organization locks steering in Kiro's cloud config, so afk can't give this session its briefing, and stopped it\..*\[kiro-cloud-lock:steering\]$/);
    expect(calls).toEqual([]);
  });
});

describe.skipIf(!runnable)("kiro-cli's own engine and a repo's own instructions (AFK-9118)", () => {
  const has = (calls: string[], marker: string) => calls.some((c) => c.includes(marker));

  it("sends the model an AGENTS.md at the root of its cwd, and on its own none a repo holds", { timeout: 240_000 }, async () => {
    cloud = null;
    const atRoot = await session((cwd) => writeFileSync(path.join(cwd, "AGENTS.md"), "ROOT-AGENTS-MARKER\n"));
    expect(atRoot.error).toBeNull();
    expect(has(atRoot.calls, "ROOT-AGENTS-MARKER")).toBe(true);
    // A repo under the cwd, before any tool reads or writes in it, and a CLAUDE.md anywhere.
    const nested = await session((cwd) => {
      mkdirSync(path.join(cwd, "app"));
      writeFileSync(path.join(cwd, "app", "AGENTS.md"), "NESTED-AGENTS-MARKER\n");
      writeFileSync(path.join(cwd, "app", "CLAUDE.md"), "NESTED-CLAUDE-MARKER\n");
      writeFileSync(path.join(cwd, "CLAUDE.md"), "ROOT-CLAUDE-MARKER\n");
    });
    expect(nested.error).toBeNull();
    expect(nested.calls.length).toBeGreaterThan(0);
    for (const marker of ["NESTED-AGENTS-MARKER", "NESTED-CLAUDE-MARKER", "ROOT-CLAUDE-MARKER"]) expect(has(nested.calls, marker)).toBe(false);
    // A Do's clone, in its scratch outside the cwd.
    const outside = await session((_cwd, root) => {
      mkdirSync(path.join(root, "scratch", "app"), { recursive: true });
      writeFileSync(path.join(root, "scratch", "app", "AGENTS.md"), "CLONE-AGENTS-MARKER\n");
    });
    expect(outside.error).toBeNull();
    expect(has(outside.calls, "CLONE-AGENTS-MARKER")).toBe(false);
  });

  it("sends each repo's instructions afk carries, beside the briefing, from the first model call", { timeout: 120_000 }, async () => {
    cloud = null;
    const hub = mkdtempSync(path.join(dir, "hub-"));
    mkdirSync(path.join(hub, "app"));
    writeFileSync(path.join(hub, "app", "AGENTS.md"), "REPO-AGENTS-MARKER: run the repo's own checks before you land.\n");
    mkdirSync(path.join(hub, "site"));
    writeFileSync(path.join(hub, "site", "CLAUDE.md"), "@AGENTS.site.md\n");
    writeFileSync(path.join(hub, "site", "AGENTS.site.md"), "IMPORTED-MARKER: the site's rules.\n");
    // Read from each checkout's commit, main as landed (AFK-9193).
    for (const name of ["app", "site"]) {
      const at = path.join(hub, name);
      execFileSync("git", ["init", "-q", at], { cwd: tmpdir() });
      execFileSync("git", ["-C", at, "add", "-A"], { cwd: tmpdir() });
      execFileSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@app.localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "rules"], { cwd: tmpdir() });
    }
    const instructions = await repoInstructions(["app", "site"].map((name) => ({ name, localPath: path.join(hub, name), cloned: true })));
    const { error, calls } = await session(undefined, instructions);
    expect(error).toBeNull();
    expect(calls.length).toBeGreaterThan(0);
    const sent = calls[0];
    expect(sent).toContain("AFK-BRIEFING-MARKER");
    expect(sent).toContain("REPO-AGENTS-MARKER: run the repo's own checks before you land.");
    expect(sent).toContain("The repo app gives these instructions to agents working in it");
    expect(sent).toContain("IMPORTED-MARKER: the site's rules.");
    expect(sent).not.toContain("@AGENTS.site.md");
    // Workspace steering, as afk's briefing is, in whatever order Kiro lists it.
    expect(sent).toContain("### repo-app [Workspace]");
    expect(sent).toContain("### repo-site [Workspace]");
  });
});
