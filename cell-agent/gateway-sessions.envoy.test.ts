import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GATEWAY, GENERATION_PORT, PROXY_ROUTES, REVOKED_FILE, renderGateway, SESSIONS_FILE, type EgressEntry, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";

/*
 * AFK-8921: a tunnel open through the proxy stays open while a session's
 * own variant (AFK-3726) comes and goes. Envoy cuts every stream still open
 * on a listener it replaced once its drain ends
 * (`filter_chain_is_being_removed`), so the proxy's routes are a file Envoy
 * reads by RDS and the sessions' variants a file its Lua reads, and the
 * proxy listener is the same across a session taking a host of its own and
 * ending. The whole config `renderGateway` writes runs as it is, with only
 * its ports and directories moved here, laid out as kubelet lays out a
 * ConfigMap's volume, and Envoy runs with the chart's drain time. A CONNECT
 * tunnel held open echoes past a drain after each, the session meets its
 * own host while it holds it and nobody else ever does, and a garbled
 * sessions' file refuses every request until a good one is back. Last, a
 * change that does replace the proxy listener (a product's own host) cuts
 * a tunnel held open the same way, so the test sees a cut where there is one.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */

/** The listed hosts' port, whose bytes pass unread: a tunnel on any port but 22 and 80 carries only a ClientHello naming its host (AFK-13667, AFK-13742). */
const TUNNELLED = 22;
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const chart = readFileSync(path.join(__dirname, "../deploy/cell/chart/templates/gateway.yaml"), "utf8");
const DRAIN_S = Number(/--drain-time-s, "(\d+)"/.exec(chart)![1]);

let dir = "";
let envoy: ChildProcess | null = null;
let out = "";
// The far side of every tunnel: echoes what it is sent.
const echo = createServer((s) => s.pipe(s));
afterAll(() => {
  envoy?.kill();
  echo.close();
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

describe.skipIf(!runnable)("a tunnel stays open while a session's own variant comes and goes (AFK-8921)", () => {
  it(`echoes through a tunnel held past a ${DRAIN_S} s drain after a session takes a host of its own and after it ends`, { timeout: (6 * DRAIN_S + 90) * 1000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-sessions-envoy-"));
    const config = path.join(dir, "config");
    const revokedDir = path.join(dir, "revoked");
    mkdirSync(config);
    mkdirSync(revokedDir);
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const key: KeyObject = pair.privateKey;
    const now = Math.floor(Date.now() / 1000);
    const token = (session: string) => {
      const body = `afkgw1.${session}.c1.p1.do.${now - 5}.${now + 3600}`;
      return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
    };
    const listed: EgressEntry = { host: "listed.example.com", port: TUNNELLED, mode: "tunnel" };
    const orders = (o: { holder?: boolean; more?: boolean }): GatewayOrders => ({
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: [],
      credentials: [],
      clients: [
        {
          id: "c1",
          model: { header: "x-api-key", credential: "c1-claude" },
          products: [
            { id: "p1", open: false, entries: [listed, ...(o.more ? [{ host: "more.example.com", port: TUNNELLED, mode: "tunnel" as const }] : [])] },
            ...(o.holder ? [{ id: "p1", session: "s-holder", open: false, entries: [listed, { host: "copy.example.com", port: TUNNELLED, mode: "tunnel" as const }] }] : []),
          ],
        },
      ],
    });

    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    const echoPort = (echo.address() as { port: number }).port;
    // Each of the config's ports moved to one of this test's own, the same in every render.
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    const ports = new Map<number, number>();
    const moved = (files: Record<string, string>): Record<string, string> =>
      Object.fromEntries(
        Object.entries(files).map(([name, text]) => {
          // The sessions' file names no port, only the config's directory nothing reads it from.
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
          // What the proxy tunnels goes to this test's echo rather than the host's address.
          if (name === "cds.yaml")
            v.resources = v.resources.map((c: any) =>
              c.name === "dfp" ? { "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: echoPort } } } }] }] } } : c,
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
    const swap = volume(config);
    // The Lua reads the sessions' file at the config's path: moved here as the yaml files are.
    const render = (o: { holder?: boolean; more?: boolean }) => {
      const r = renderGateway(orders(o), new Set(), new Set());
      return { files: moved(r.files), generation: r.generation, revoked: r.revoked };
    };
    const lua = (files: Record<string, string>) => {
      const proxy = JSON.parse(files["lds.yaml"]).resources.find((l: any) => l.name === "proxy");
      return JSON.stringify(proxy);
    };

    const first = render({});
    swap(first.files);
    volume(revokedDir)({ [REVOKED_FILE]: first.revoked });
    const proxy = ports.get(GATEWAY.proxyPort)!;
    const generationPort = ports.get(GENERATION_PORT)!;
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "-l", "warn", "--drain-time-s", String(DRAIN_S)], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    const loaded = async (g: string) => {
      const got = (await (await fetch(`http://127.0.0.1:${generationPort}/generation`)).json()) as { generation: string };
      return got.generation === g ? true : undefined;
    };

    // A CONNECT through the proxy as a session: its status, and the tunnel where it opened.
    const connect = (session: string, host: string) =>
      new Promise<{ status: number; socket: Socket }>((resolve, reject) => {
        const req = request({ agent: false, host: "127.0.0.1", port: proxy, method: "CONNECT", path: `${host}:${TUNNELLED}`, headers: { host: `${host}:${TUNNELLED}`, "proxy-authorization": `Basic ${Buffer.from(`s:${token(session)}`).toString("base64")}` } });
        req.on("connect", (res, socket) => resolve({ status: res.statusCode!, socket }));
        req.on("error", reject);
        req.end();
      });
    const status = async (session: string, host: string) => {
      const { status: s, socket } = await connect(session, host);
      socket.destroy();
      return s;
    };
    // What the far side sends back through a tunnel, or how it was cut.
    const echoed = (socket: Socket, text: string) =>
      new Promise<string>((resolve) => {
        if (socket.destroyed) return resolve("closed");
        const done = (v: string) => {
          socket.off("data", data);
          socket.off("close", closed);
          resolve(v);
        };
        const data = (d: Buffer) => done(d.toString());
        const closed = () => done("closed");
        socket.on("data", data);
        socket.on("close", closed);
        socket.write(text);
      });
    const closedAt: Record<string, number> = {};
    const hold = async (session: string, host: string) => {
      const t = await connect(session, host);
      expect(t.status).toBe(200);
      t.socket.on("close", () => (closedAt[session] ??= Date.now()));
      expect(await echoed(t.socket, "hello")).toBe("hello");
      return t.socket;
    };

    await until(() => loaded(first.generation), 60_000);
    await until(async () => ((await status("s-other", "listed.example.com")) === 200 ? true : undefined), 30_000);
    const held = await hold("s-other", "listed.example.com");
    expect(await status("s-holder", "copy.example.com")).toBe(403);

    // The holder takes a host of its own: the proxy listener is the same, and only its routes and the sessions' file change.
    const taken = render({ holder: true });
    expect(lua(taken.files)).toBe(lua(first.files));
    expect(taken.files[PROXY_ROUTES]).not.toBe(first.files[PROXY_ROUTES]);
    expect(taken.files[SESSIONS_FILE]).not.toBe(first.files[SESSIONS_FILE]);
    swap(taken.files);
    await until(() => loaded(taken.generation), 10_000);
    await until(async () => ((await status("s-holder", "copy.example.com")) === 200 ? true : undefined), 10_000);
    expect(await status("s-other", "copy.example.com")).toBe(403);
    expect(await status("s-holder", "listed.example.com")).toBe(200);
    await sleep((DRAIN_S + 3) * 1000);
    expect(await echoed(held, "past the first drain")).toBe("past the first drain");

    // A garbled sessions' file alone: every request is refused, and said, until a good one is back; the tunnel stays.
    swap({ ...taken.files, [SESSIONS_FILE]: "-- 0123456789abcdef\nreturn {[\n" });
    await until(async () => ((await status("s-other", "listed.example.com")) === 403 ? true : undefined), 10_000);
    expect(await status("s-holder", "copy.example.com")).toBe(403);
    expect(out).toContain("afk: the sessions' variants file is missing or malformed, so every request is refused");
    swap({ ...taken.files, [SESSIONS_FILE]: "no digest\nreturn {}\n" });
    await sleep(1_000);
    expect(await status("s-other", "listed.example.com")).toBe(403);
    swap(taken.files);
    await until(async () => ((await status("s-other", "listed.example.com")) === 200 ? true : undefined), 10_000);
    expect(await status("s-holder", "copy.example.com")).toBe(200);

    // The holder ends: its host is gone, and the tunnel echoes past another drain.
    const ended = render({});
    expect(ended.files).toEqual(first.files);
    swap(ended.files);
    await until(() => loaded(ended.generation), 10_000);
    await until(async () => ((await status("s-holder", "copy.example.com")) === 403 ? true : undefined), 10_000);
    await sleep((DRAIN_S + 3) * 1000);
    expect(await echoed(held, "past the second drain")).toBe("past the second drain");
    expect(closedAt["s-other"]).toBeUndefined();
    expect(out).not.toContain("filter_chain_is_being_removed");

    // The control: a product's own new host changes the proxy's Lua, so Envoy replaces the listener and cuts the tunnel once its drain ends.
    const more = render({ more: true });
    expect(lua(more.files)).not.toBe(lua(first.files));
    const t0 = Date.now();
    swap(more.files);
    await until(() => loaded(more.generation), 10_000);
    await until(async () => (closedAt["s-other"] ? true : undefined), (DRAIN_S + 15) * 1000);
    expect(closedAt["s-other"] - t0).toBeGreaterThanOrEqual((DRAIN_S - 2) * 1000);
    process.stdout.write(`gateway-sessions: a tunnel held through a session's variant taken and ended, each past a ${DRAIN_S} s drain; a listener replaced cut it ${Math.round((closedAt["s-other"] - t0) / 1000)} s later\n`);
  });
});
