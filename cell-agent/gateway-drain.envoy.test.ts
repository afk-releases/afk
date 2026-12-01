import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { certKey, GATEWAY, GENERATION_PORT, parseLogLine, renderGateway, REVOKED_FILE, type GatewayOrders, type GatewayRequest } from "./gateway.mts";
import { integrationOrders, ownHeap } from "./gateway.fixture.ts";

/*
 * AFK-7170: a model call still streaming when the gateway's config changes
 * streams to its end. Envoy cuts every stream still open on a listener it
 * replaced once its drain ends (`filter_chain_is_being_removed`), so what
 * changes as sessions start and end stays out of the model listener. The
 * whole config `renderGateway` writes runs as it is, at integration-shaped
 * orders (41 hosts, 13 products) and a full window of revocations, with
 * only its ports, its directories and the upstream moved here, laid out as
 * kubelet lays out a ConfigMap's volume, and Envoy runs with the chart's
 * drain time and worker count. A call held open for longer than three
 * drains streams to its end while a new config, a session starting or one
 * ending, loads every 5 s, as AFK-6687 measured the gateway's memory, with
 * 64 sessions' calls beside it; the peak resident set stays under 80% of
 * the chart's memory limit.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const chart = readFileSync(path.join(__dirname, "../deploy/cell/chart/templates/gateway.yaml"), "utf8");
const DRAIN_S = Number(/--drain-time-s, "(\d+)"/.exec(chart)![1]);
const WORKERS = Number(/dig "concurrency" (\d+) \$gw/.exec(chart)![1]);
const LIMIT_MI = Number(/dig "memoryLimit" "(\d+)Mi" \$gw/.exec(chart)![1]);
/** Longer than three drains. */
const HELD_S = 3 * DRAIN_S + 5;
const RELOAD_MS = 5_000;
const SESSIONS = 64;

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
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
    await sleep(250);
  }
}

const event = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const START = event("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], usage: { input_tokens: 10, output_tokens: 1 } } });
const DELTA = event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "thinking" } });
const END = event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 250 } }) + event("message_stop", { type: "message_stop" });

/** The stand-in API: a delta a second for as many seconds as the request's `hold` asks, then the end. */
function answer(res: ServerResponse, body: string) {
  const hold = Number(/"hold":(\d+)/.exec(body)?.[1] ?? 1);
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(START);
  let n = 0;
  const tick = setInterval(() => {
    if (res.destroyed) return void clearInterval(tick);
    if (++n < hold) return void res.write(DELTA);
    clearInterval(tick);
    res.end(END);
  }, 1000);
}

function lines(): GatewayRequest[] {
  return out
    .split("\n")
    .map((l) => parseLogLine(l))
    .filter((r): r is GatewayRequest => r !== null);
}

/** The resident set of a process, in bytes, as the kernel counts it. */
function resident(pid: number): number {
  const kb = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
  return kb ? Number(kb[1]) * 1024 : 0;
}

describe.skipIf(!runnable)("a model call streams to its end while the gateway's config changes under it (AFK-7170)", () => {
  it(`holds a call open for ${HELD_S} s through a new config every ${RELOAD_MS / 1000} s, under 80% of the chart's memory limit`, { timeout: (HELD_S + 90) * 1000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-drain-envoy-"));
    const config = path.join(dir, "config");
    const creds = path.join(dir, "creds");
    const certs = path.join(dir, "certs");
    const sessions = path.join(dir, "sessions");
    for (const d of [config, creds, certs, sessions]) mkdirSync(d);

    upstream = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => answer(res, body));
    });
    const upPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const key: KeyObject = pair.privateKey;
    const now = Math.floor(Date.now() / 1000);
    const [shape, certified, held] = integrationOrders(pair.publicKey.export({ type: "spki", format: "pem" }).toString(), 41, 13);
    const product = shape.clients[0].products[0].id;
    const token = (session: string) => {
      const body = `afkgw1.${session}.c1.${product}.do.${now - 5}.${now + 3600}`;
      return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
    };
    // The 14-day window full (AFK-6321's 8,300), every one long past.
    const window = Object.fromEntries(Array.from({ length: 8_300 }, (_, i) => [`${i.toString(16).padStart(8, "0")}-6e1a-4c2b-9d3e-5f4a3b2c1d0e`, now - 86_400 + i]));
    // Each new config: a session started, with its own variant, or the oldest still running ended, and revoked.
    let running: string[] = [];
    const ended: Record<string, number> = {};
    const orders = (): GatewayOrders => ({
      ...shape,
      revoked: { ...window, ...ended },
      clients: shape.clients.map((c, i) =>
        i === 0 ? { ...c, products: [...c.products, ...running.map((s) => ({ id: product, job: "do", session: s, open: false, entries: [{ host: `${s}.example.org`, mode: "tunnel" as const }] }))] } : c,
      ),
    });

    // A certificate for every inspected host, and a file for every credential, as the pod's Secrets hold them.
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=afk-test", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem")], { stdio: "ignore" });
    for (const host of certified) {
      writeFileSync(path.join(certs, `${certKey(host)}.crt`), readFileSync(path.join(dir, "c.pem")));
      writeFileSync(path.join(certs, `${certKey(host)}.key`), readFileSync(path.join(dir, "k.pem")));
    }
    for (const c of held) writeFileSync(path.join(creds, c), "sk-real-key");

    // Each of the config's ports moved to one of this test's own, the same in every render, and Anthropic's API the stand-in.
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    const ports = new Map<number, number>();
    const moved = (files: Record<string, string>): Record<string, string> =>
      Object.fromEntries(
        Object.entries(files).map(([name, text]) => {
          if (!name.endsWith(".yaml")) return [name, text];
          const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.credentials, creds).replaceAll(GATEWAY.certificates, certs).replaceAll(GATEWAY.sessions, sessions).replaceAll(GATEWAY.revoked, config));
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
          if (name === "cds.yaml") {
            v.resources = v.resources.map((c: any) =>
              c.name === "up-model-anthropic"
                ? { "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] } }
                : c,
            );
          }
          return [name, JSON.stringify(v)];
        }),
      );
    // A ConfigMap's volume, as kubelet writes it: a new directory, `..data` swapped onto it, and a link per key.
    let n = 0;
    const swap = (files: Record<string, string>) => {
      const to = `..d${++n}`;
      mkdirSync(path.join(config, to));
      for (const [name, text] of Object.entries(files)) writeFileSync(path.join(config, to, name), text);
      symlinkSync(to, path.join(config, "..data_tmp"));
      renameSync(path.join(config, "..data_tmp"), path.join(config, "..data"));
      for (const name of Object.keys(files)) if (!existsSync(path.join(config, name))) symlinkSync(`..data/${name}`, path.join(config, name));
    };
    const render = () => renderGateway(orders(), certified, held);

    let r = render();
    swap(moved({ ...r.files, [REVOKED_FILE]: r.revoked }));
    const model = ports.get(GATEWAY.modelPort)!;
    const generationPort = ports.get(GENERATION_PORT)!;
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "-l", "warn", "--drain-time-s", String(DRAIN_S), "--concurrency", String(WORKERS)], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    const loaded = async () => ((await (await fetch(`http://127.0.0.1:${generationPort}/generation`)).json()) as { generation: string }).generation;
    await until(async () => ((await loaded()) === r.generation ? true : undefined), 60_000);

    const call = async (session: string, hold: number) => {
      const res = await fetch(`http://127.0.0.1:${model}/v1/messages?beta=true`, {
        method: "POST",
        headers: { "x-api-key": token(session), "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 32000, stream: true, hold, messages: [{ role: "user", content: "hi" }] }),
      });
      return { status: res.status, text: await res.text() };
    };
    let peak = resident(envoy.pid!);
    const sampler = setInterval(() => (peak = Math.max(peak, resident(envoy!.pid!))), 250);
    let stop = false;
    // 64 sessions' calls beside it, each a few seconds long, over and over.
    const beside = Array.from({ length: SESSIONS }, async (_, i) => {
      while (!stop) await call(`side-${i}`, 2 + (i % 4)).catch(() => undefined);
    });

    // A call cut off reads as what cut it, rather than as an error thrown past the test.
    const held_ = call("held-call", HELD_S).catch((e: Error) => ({ status: 0, text: `${e.message}: ${(e.cause as Error | undefined)?.message ?? ""}` }));
    const loads: string[] = [];
    const t0 = Date.now();
    let started = 0;
    while (Date.now() - t0 < (HELD_S - 3) * 1000) {
      await sleep(RELOAD_MS);
      if (running.length < 2) running.push(`0f7c0b1e-5e55-4222-8333-${String(++started).padStart(12, "0")}`);
      else ended[running.shift()!] = Math.floor(Date.now() / 1000);
      r = render();
      swap(moved({ ...r.files, [REVOKED_FILE]: r.revoked }));
      const g = r.generation;
      await until(async () => ((await loaded()) === g ? true : undefined), 10_000);
      loads.push(g);
    }
    const got = await held_;
    stop = true;
    await Promise.all(beside);
    clearInterval(sampler);

    // At least one session started and one ended under it, each a config Envoy loaded.
    expect(started).toBeGreaterThanOrEqual(2);
    expect(Object.keys(ended).length).toBeGreaterThanOrEqual(1);
    expect(loads.length).toBeGreaterThanOrEqual(Math.floor((HELD_S - 3) / (RELOAD_MS / 1000)) - 1);
    expect(got.status).toBe(200);
    expect(got.text).toContain("message_stop");
    const line = await until(() => lines().find((l) => l.layer === "model-in" && l.session === "held-call"), 10_000);
    expect(line.details).toBe("via_upstream");
    expect(line.ms).toBeGreaterThanOrEqual((HELD_S - 1) * 1000);
    expect(out).not.toContain("filter_chain_is_being_removed");
    const share = peak / (LIMIT_MI * 2 ** 20);
    process.stdout.write(`gateway-drain: held ${HELD_S} s through ${loads.length} configs at ${WORKERS} workers and a ${DRAIN_S} s drain, peak resident ${Math.round(peak / 2 ** 20)} MiB, ${Math.round(share * 100)}% of ${LIMIT_MI}Mi\n`);
    expect(share).toBeLessThan(0.8);
  });
});
