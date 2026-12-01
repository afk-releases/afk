import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ANSWERS, GATEWAY, REVOKED_FILE, renderGateway, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";

/*
 * AFK-6321: the gateway's revocations are a file of their own, which both
 * listeners' Lua read as they load, in a ConfigMap of their own since
 * AFK-7821. The whole config `renderGateway` writes runs as it is, with only
 * its ports and its directories moved here, each laid out as kubelet lays
 * out a ConfigMap's volume: each key a link through `..data`, which is
 * swapped whole. A replica from before AFK-7821 mounts no revocations'
 * volume, and reads the copy written beside the config. It shows a
 * revoked token refused on both listeners, a revocation added by the file
 * alone taking effect at the next request (AFK-7170), and a garbled or
 * missing file refusing every token. An eval's token (AFK-7672) passes its
 * session's revocation, and is refused by its eval's own and by the kill
 * switch's `revokedBefore`. A plain request the proxy tunnels reaches its
 * host with none of afk's identity or verdict headers, which its route
 * config removes once for every host, and a refused one reads the answer
 * its file holds (AFK-7821). Revocations past their ConfigMap's 1 MiB are
 * cut by a raised revoked-before (AFK-8986), which refuses each dropped
 * revocation's token while the file still refuses one revoked since.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

let dir = "";
let envoy: ChildProcess | null = null;
let out = "";
const up = createServer((req, res) => {
  heard.push(req.headers);
  res.end("up");
});
const heard: IncomingHttpHeaders[] = [];
afterAll(() => {
  envoy?.kill();
  up.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await what().catch(() => undefined);
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error("timed out");
    await sleep(250);
  }
}

describe.skipIf(!runnable)("the gateway's Envoy reads its revocations from their own file (AFK-6321, AFK-7170)", () => {
  it("refuses a revoked token on both listeners, takes a new revocation from the file alone at the next request, and refuses every token under a garbled or missing file", { timeout: 90_000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-revoked-envoy-"));
    const config = path.join(dir, "config");
    const revokedDir = path.join(dir, "revoked");
    mkdirSync(config);
    mkdirSync(revokedDir);
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const key: KeyObject = pair.privateKey;
    const now = Math.floor(Date.now() / 1000);
    const token = (session: string, iat: number, job = "do", product = "p1", exp = iat + 3600) => {
      const body = `afkgw1.${session}.c1.${product}.${job}.${iat}.${exp}`;
      return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
    };
    const orders = (revoked: Record<string, number>, revokedBefore?: number): GatewayOrders => ({
      ...(revokedBefore ? { revokedBefore } : {}),
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked,
      base: [],
      credentials: [],
      // No Claude credential held: a token that passes meets the model listener's 403, one that doesn't its 401.
      clients: [{ id: "c1", model: { header: "x-api-key", credential: "c1-claude" }, products: [{ id: "p1", open: false, entries: [] }, { id: "p2", open: false, entries: [{ host: "listed.example.com", port: 80, mode: "tunnel" }] }] }],
    });

    await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
    const upPort = (up.address() as { port: number }).port;
    // Each of the config's ports moved to one of this test's own, the same in every render.
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    const ports = new Map<number, number>();
    const moved = (files: Record<string, string>): Record<string, string> =>
      Object.fromEntries(
        Object.entries(files).map(([name, text]) => {
          if (!name.endsWith(".yaml")) return [name, text];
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
          // What the proxy tunnels goes to this test's stand-in rather than the host's address.
          if (name === "cds.yaml")
            v.resources = v.resources.map((c: any) =>
              c.name === "dfp" ? { "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] } } : c,
            );
          return [name, JSON.stringify(v)];
        }),
      );
    // A ConfigMap's volume, as kubelet writes it: a new directory, `..data` swapped onto it, and a link per key.
    let n = 0;
    const volume = (at: string) => (files: Record<string, string>) => {
      const to = `..d${++n}`;
      mkdirSync(path.join(at, to));
      for (const [name, text] of Object.entries(files)) writeFileSync(path.join(at, to, name), text);
      symlinkSync(to, path.join(at, "..data_tmp"));
      renameSync(path.join(at, "..data_tmp"), path.join(at, "..data"));
      for (const name of Object.keys(files)) if (!existsSync(path.join(at, name))) symlinkSync(`..data/${name}`, path.join(at, name));
    };
    const swap = volume(revokedDir);
    const render = (revoked: Record<string, number>, revokedBefore?: number) => {
      const r = renderGateway(orders(revoked, revokedBefore), new Set(), new Set());
      return { files: moved(r.files), [REVOKED_FILE]: r.revoked };
    };

    const rendered = render({ "s-old": now - 60 });
    const first = rendered.files;
    expect(Object.keys(first)).not.toContain(REVOKED_FILE);
    volume(config)(first);
    swap({ [REVOKED_FILE]: rendered[REVOKED_FILE] });
    const model = ports.get(GATEWAY.modelPort)!;
    const proxy = ports.get(GATEWAY.proxyPort)!;
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));

    const onModel = async (t: string) => (await fetch(`http://127.0.0.1:${model}/v1/models`, { headers: { "x-api-key": t } })).status;
    // Through the explicit proxy, for a host no list names: a token that passes is refused the host (403), one that doesn't asked for a token (407).
    const onProxy = (t: string) =>
      new Promise<number>((resolve, reject) => {
        // A new connection each time: one already open keeps the listener it was accepted on, the old config's, while it drains.
        const req = request({ agent: false, host: "127.0.0.1", port: proxy, method: "GET", path: "http://not-listed.example.com/", headers: { host: "not-listed.example.com", "proxy-authorization": `Basic ${Buffer.from(`s:${t}`).toString("base64")}` } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        req.on("error", reject);
        req.end();
      });

    const old = token("s-old", now - 120);
    const ok = token("s-ok", now - 120);
    await until(async () => ((await onModel(ok)) === 403 ? true : undefined), 30_000);
    expect(await onModel(old)).toBe(401);
    expect(await onProxy(old)).toBe(407);
    expect(await onProxy(ok)).toBe(403);
    // A token of the revoked session's issued after its revocation passes.
    expect(await onModel(token("s-old", now - 30))).toBe(403);
    // Its eval's token, issued before, passes too (AFK-7672): the run outlives its Do's suspension.
    const evalOld = token("s-old", now - 120, "eval");
    expect(await onModel(evalOld)).toBe(403);
    expect(await onProxy(evalOld)).toBe(403);

    // s-ok revoked by its file alone (AFK-7170): the listeners are as they were, so Envoy reloads nothing, and the
    // token, cached by the Lua, is refused at its next request, on both listeners.
    const second = render({ "s-old": now - 60, "s-ok": now - 10 });
    expect(second.files).toEqual(first);
    swap({ [REVOKED_FILE]: second[REVOKED_FILE] });
    expect(await onModel(ok)).toBe(401);
    expect(await onProxy(ok)).toBe(407);
    expect(await onModel(token("s-ok", now))).toBe(403);
    expect(out).not.toContain("revocations file");

    // The eval's own revocation, at its run's end or its session's end for good, refuses it on both
    // listeners, cached as it is, and leaves the session's own token and a later run's eval token alone.
    const evalOk = token("s-ok", now - 120, "eval");
    expect(await onModel(evalOk)).toBe(403);
    const ended = render({ "s-old": now - 60, "s-ok": now - 10, "eval:s-old": now - 120 });
    swap({ [REVOKED_FILE]: ended[REVOKED_FILE] });
    expect(await onModel(evalOld)).toBe(401);
    expect(await onProxy(evalOld)).toBe(407);
    expect(await onModel(token("s-old", now - 119, "eval"))).toBe(403);
    expect(await onModel(token("s-old", now - 30))).toBe(403);
    expect(await onModel(evalOk)).toBe(403);

    // A garbled file, then none at all: every token is refused, and said, until a good one is back.
    const fresh = token("s-fresh", now);
    swap({ [REVOKED_FILE]: "not a revocations file\nxyz\n" });
    expect(await onModel(fresh)).toBe(401);
    expect(await onProxy(fresh)).toBe(407);
    expect(out).toContain("afk: the revocations file is missing or malformed, so every token is refused");
    // A good first line over a body cut short.
    swap({ [REVOKED_FILE]: `0123456789abcdef ${(now - 60).toString(36)}\n${second[REVOKED_FILE].split("\n")[1].slice(0, 20)}\n` });
    expect(await onModel(fresh)).toBe(401);
    swap({});
    expect(await onModel(fresh)).toBe(401);
    expect(await onProxy(fresh)).toBe(407);
    swap({ [REVOKED_FILE]: second[REVOKED_FILE] });
    expect(await onModel(fresh)).toBe(403);
    expect(await onModel(ok)).toBe(401);

    // A replica from before AFK-7821 mounts no revocations' volume: it reads the copy beside the config, at once.
    rmSync(revokedDir, { recursive: true });
    expect(await onModel(fresh)).toBe(401);
    volume(config)({ ...first, [REVOKED_FILE]: ended[REVOKED_FILE] });
    expect(await onModel(fresh)).toBe(403);
    expect(await onModel(ok)).toBe(401);
    expect(await onModel(evalOld)).toBe(401);
    // Once its volume is there, it is read in place of the copy.
    mkdirSync(revokedDir);
    swap({ [REVOKED_FILE]: second[REVOKED_FILE] });
    expect(await onModel(evalOld)).toBe(403);
    volume(config)(first);

    // A plain request the proxy tunnels: afk's headers, the Lua's own and any the session forged, never reach the host.
    const plain = (t: string, host: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const forged = { "x-afk-session": "forged", "x-afk-action": "tunnel", "x-afk-cluster": "inspect-forged", "x-afk-product": "p1" };
        const req = request({ agent: false, host: "127.0.0.1", port: proxy, method: "GET", path: `http://${host}/x`, headers: { host, ...forged, "proxy-authorization": `Basic ${Buffer.from(`s:${t}`).toString("base64")}` } }, (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode!, body }));
        });
        req.on("error", reject);
        req.end();
      });
    const listed = token("s-listed", now, "do", "p2");
    expect(await plain(listed, "listed.example.com")).toEqual({ status: 200, body: "up" });
    expect(heard).toHaveLength(1);
    expect(Object.keys(heard[0]).filter((h) => h.startsWith("x-afk-"))).toEqual([]);
    expect(heard[0]["proxy-authorization"]).toBeUndefined();
    // A host its list doesn't name: refused, with the answer its file holds, and nothing sent on.
    expect(await plain(listed, "not-listed.example.com")).toEqual({ status: 403, body: ANSWERS["deny-host.txt"] });
    expect(await plain(token("s-listed", now), "listed.example.com")).toEqual({ status: 403, body: ANSWERS["deny-host.txt"] });
    expect(heard).toHaveLength(1);

    // Revocations past their ConfigMap's 1 MiB (AFK-8986): the oldest are dropped and the config's raised cut refuses
    // their tokens, while one revoked after the cut is still refused by the file, and a token issued since passes.
    const id = (i: number) => `${i.toString(16).padStart(8, "0")}-6e1a-4c2b-9d3e-5f4a3b2c1d0e`;
    const revokedAt = (i: number) => now - 1_300_000 + i * 20;
    const many = Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [id(i), revokedAt(i)]));
    const big = renderGateway(orders(many), new Set(), new Set());
    expect(Buffer.byteLength(REVOKED_FILE) + Buffer.byteLength(big.revoked)).toBeLessThanOrEqual(1024 * 1024);
    const cut = big.cut!.before;
    const live = (session: string, iat: number) => token(session, iat, "do", "p1", now + 3600);
    const dropped = live(id(0), revokedAt(0) - 60);
    const kept = live(id(59_999), revokedAt(59_999) - 60);
    expect(revokedAt(59_999) - 60).toBeGreaterThan(cut);
    // Before: neither revocation is in the file, so both pass.
    expect(await onModel(dropped)).toBe(403);
    expect(await onModel(kept)).toBe(403);
    // The config with the cut first, then the revocations that fit, as the agent writes them.
    volume(config)(moved(big.files));
    await until(async () => ((await onModel(dropped)) === 401 ? true : undefined), 30_000);
    expect(await onProxy(dropped)).toBe(407);
    expect(await onModel(kept)).toBe(403);
    swap({ [REVOKED_FILE]: big.revoked });
    expect(await onModel(kept)).toBe(401);
    expect(await onProxy(kept)).toBe(407);
    expect(await onModel(dropped)).toBe(401);
    // Issued after both its revocation and the cut, a revoked session's token passes; one older than the cut doesn't.
    expect(await onModel(live(id(0), cut + 1))).toBe(403);
    expect(await onModel(live(id(59_999), revokedAt(59_999) + 1))).toBe(403);
    expect(await onModel(live("s-never", cut))).toBe(401);
    expect(await onModel(live("s-never", now - 5))).toBe(403);
    volume(config)(first);
    swap({ [REVOKED_FILE]: second[REVOKED_FILE] });
    await until(async () => ((await onModel(live("s-never", cut))) === 403 ? true : undefined), 30_000);

    // The kill switch (AFK-1062) refuses every token issued before it, an eval's whatever its own revocation says.
    const evalFresh = token("s-fresh", now - 5, "eval");
    expect(await onModel(evalFresh)).toBe(403);
    volume(config)(render({ "s-old": now - 60, "s-ok": now - 10 }, now).files);
    await until(async () => ((await onModel(evalFresh)) === 401 ? true : undefined), 30_000);
    expect(await onProxy(evalFresh)).toBe(407);
    expect(await onModel(fresh)).toBe(401);
  });
});
