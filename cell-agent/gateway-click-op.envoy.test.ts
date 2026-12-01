import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request, type Server } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect } from "node:tls";
import { afterAll, describe, expect, it } from "vitest";
import { certKey, GATEWAY, GENERATION_PORT, REVOKED_FILE, renderGateway, SESSIONS_FILE, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { BASE_LIST } from "../src/lib/gateway/base-list.ts";
import { CLICK_OP_PLATFORMS, standInPlatform, type ClickOpPlatform } from "../src/lib/click-op-platforms.ts";
import { driverEntries, type DriverPlan } from "../src/lib/click-op-plan.ts";

/*
 * AFK-10220, criterion 7: a click op driver's own gateway variant, as the
 * hub's orders write it (`clickOpVariantsOf`), run on the gateway's own
 * Envoy. The GitHub driver's session tunnels GitHub's hosts, github.com
 * included, with nothing put in, and meets nothing else: no base-list host,
 * which every other session of its product still meets. A copy's stand-in
 * driver meets the copy's own host inspected, its /stand-in/ paths alone,
 * and the board's routes refused. Once its run ends the orders hold no
 * variant for it, and its token meets its product's as any session's does.
 * A platform a product declared (AFK-11816, criterion 6) has its own host
 * tunnelled, and a host it inspects admits only the methods and paths it
 * declared for it, with nothing put in.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const COPY = "do-copy-fixture.example.test";
const github = CLICK_OP_PLATFORMS.find((p) => p.name === "GitHub")!;
const githubPlan: DriverPlan = { platform: github, hosts: github.hosts, origins: [] };
const standIn = standInPlatform(`https://${COPY}`);
const standInPlan: DriverPlan = { platform: standIn, hosts: standIn.hosts, origins: [] };
/** A declared platform: its own host tunnelled, and a challenge host inspected to its reCAPTCHA paths, GET alone. */
const RC = "rc.example.test";
const declared: ClickOpPlatform = {
  name: "Fixture tickets",
  hosts: ["tickets.example.test", RC],
  signIn: "https://tickets.example.test/sign-in",
  account: { url: "https://tickets.example.test/me", read: { kind: "meta", name: "user-login" } },
  signOut: { url: "https://tickets.example.test/sign-out" },
  kinds: [
    { host: "tickets.example.test", kind: "own" },
    { host: RC, kind: "challenge", inspect: { methods: ["GET"], paths: ["/recaptcha/"] } },
  ],
};
const declaredPlan: DriverPlan = { platform: declared, hosts: declared.hosts, origins: [] };
/** A base-list host no driver reaches, which every other session of its product does. */
const BASE_HOST = "pypi.org";

let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
// The far side of every tunnel: echoes what it is sent.
const echo = createServer((s) => s.pipe(s));
afterAll(() => {
  envoy?.kill();
  echo.close();
  upstream?.close();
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

describe.skipIf(!runnable)("a click op driver's gateway variant holds its hosts and nothing else (AFK-10220)", () => {
  it("tunnels its platform's hosts, refuses the base list's, inspects a stand-in to its own paths, and goes with its run", { timeout: 180_000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-click-op-envoy-"));
    const config = path.join(dir, "config");
    const revokedDir = path.join(dir, "revoked");
    const certs = path.join(dir, "certs");
    mkdirSync(config);
    mkdirSync(revokedDir);
    mkdirSync(certs);
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const key: KeyObject = pair.privateKey;
    const now = Math.floor(Date.now() / 1000);
    const token = (session: string, job: string) => {
      const body = `afkgw1.${session}.c1.p1.${job}.${now - 5}.${now + 3600}`;
      return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
    };
    // The orders while both drivers are live, and once both runs have ended.
    const orders = (live: boolean): GatewayOrders => ({
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: BASE_LIST,
      credentials: [],
      clients: [
        {
          id: "c1",
          model: { header: "x-api-key", credential: "c1-claude" },
          products: [
            { id: "p1", open: false, entries: [] },
            ...(live
              ? [
                  { id: "p1", session: "s-github", open: false, closed: true, entries: driverEntries(githubPlan) },
                  ...[["s-stand-in", standInPlan] as const, ["s-declared", declaredPlan] as const].map(([session, plan]) => ({ id: "p1", session, open: false, closed: true, entries: driverEntries(plan) })),
                ]
              : []),
          ],
        },
      ],
    });

    // Certificates from a CA of the test's own for every inspected host, the stand-in's among them.
    const ssl = (...args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, stdio: "pipe" });
      if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
    };
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
    const ca = readFileSync(path.join(dir, "ca.crt"), "utf8");
    const inspected = [...new Set([...BASE_LIST.filter((e) => e.mode === "inspect" && !e.host.includes("*")).map((e) => e.host), COPY, RC])];
    for (const host of inspected) {
      const k = path.join(certs, `${certKey(host)}.key`);
      ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", k, "-out", "leaf.csr", "-subj", `/CN=${host}`);
      writeFileSync(path.join(dir, "san.ext"), `subjectAltName=DNS:${host}\n`);
      ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", path.join(certs, `${certKey(host)}.crt`), "-days", "1", "-extfile", "san.ext");
    }

    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    const echoPort = (echo.address() as AddressInfo).port;
    const reached: string[] = [];
    upstream = httpServer((req, res) => {
      reached.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(200, { "content-type": "text/html" }).end("stand-in");
    });
    const upPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    const base = 20_000 + Math.floor(Math.random() * 20_000);
    const ports = new Map<number, number>();
    const moved = (files: Record<string, string>): Record<string, string> =>
      Object.fromEntries(
        Object.entries(files).map(([name, text]) => {
          if (!name.endsWith(".yaml")) return [name, text];
          const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.revoked, revokedDir).replaceAll(GATEWAY.certificates, certs));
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
            v.resources = v.resources.map((c: any) => {
              // What the proxy tunnels goes to the echo; the stand-in's inspected host to a plain-HTTP stand-in.
              if (c.name === "dfp") return { "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: echoPort } } } }] }] } };
              if (c.name.startsWith("up-") && [COPY, RC].includes(c.transport_socket?.typed_config?.sni)) {
                return { "@type": c["@type"], name: c.name, connect_timeout: "2s", load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] } };
              }
              return c;
            });
          }
          return [name, JSON.stringify(v)];
        }),
      );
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
    const render = (live: boolean) => {
      const r = renderGateway(orders(live), new Set(inspected), new Set(["c1-claude"]));
      expect(r.short).toEqual([]);
      return { files: moved(r.files), generation: r.generation, revoked: r.revoked, sessions: r.files[SESSIONS_FILE] };
    };

    const first = render(true);
    swap(first.files);
    volume(revokedDir)({ [REVOKED_FILE]: first.revoked });
    const proxy = ports.get(GATEWAY.proxyPort)!;
    const generationPort = ports.get(GENERATION_PORT)!;
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "-l", "warn", "--concurrency", "1"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    const loaded = async (g: string) => ((await (await fetch(`http://127.0.0.1:${generationPort}/generation`)).json()) as { generation: string }).generation === g || undefined;

    const connect = (session: string, job: string, host: string) =>
      new Promise<{ status: number; socket: Socket }>((resolve, reject) => {
        const req = request({ agent: false, host: "127.0.0.1", port: proxy, method: "CONNECT", path: `${host}:443`, headers: { host: `${host}:443`, "proxy-authorization": `Basic ${Buffer.from(`s:${token(session, job)}`).toString("base64")}` } });
        req.on("connect", (res, socket) => resolve({ status: res.statusCode!, socket }));
        req.on("response", (res) => {
          res.resume();
          resolve({ status: res.statusCode!, socket: res.socket });
        });
        req.on("error", reject);
        req.end();
      });
    const status = async (session: string, host: string, job = "click_op") => {
      const { status: s, socket } = await connect(session, job, host);
      socket.destroy();
      return s;
    };
    // A request through the stand-in's inspected host, as the driver's browser makes it.
    const page = async (session: string, method: string, at: string, host = COPY) => {
      const { status: s, socket } = await connect(session, "click_op", host);
      if (s !== 200) {
        socket.destroy();
        return s;
      }
      return await new Promise<number>((resolve, reject) => {
        const tls = tlsConnect({ socket, servername: host, ca, ALPNProtocols: ["http/1.1"] }, () => {
          tls.write([`${method} ${at} HTTP/1.1`, `host: ${host}`, "content-length: 0", "connection: close", "", ""].join("\r\n"));
        });
        let text = "";
        tls.on("data", (d) => (text += d));
        tls.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)));
        tls.on("error", reject);
      });
    };

    await until(() => loaded(first.generation), 60_000);
    await until(async () => ((await status("s-other", BASE_HOST, "do")) === 200 ? true : undefined), 30_000);

    // The GitHub driver: GitHub's own hosts, github.com tunnelled rather than read-only, and nothing else.
    for (const host of github.hosts) expect(await status("s-github", host), host).toBe(200);
    expect(await status("s-github", BASE_HOST)).toBe(403);
    expect(await status("s-github", "unlisted.example.com")).toBe(403);
    expect(await status("s-github", COPY)).toBe(403);
    // Every other session of the product still meets the base list.
    expect(await status("s-other", BASE_HOST, "do")).toBe(200);
    expect(await status("s-other", "github.githubassets.com", "do")).toBe(403);

    // The stand-in's driver: the copy's own host, inspected to /stand-in/ paths alone.
    expect(await page("s-stand-in", "GET", "/stand-in/sign-in")).toBe(200);
    expect(await page("s-stand-in", "POST", "/stand-in/session")).toBe(200);
    expect(await page("s-stand-in", "GET", "/api/version")).toBe(403);
    expect(await page("s-stand-in", "POST", "/api/todos/AFK-1/approve")).toBe(403);
    expect(await page("s-stand-in", "GET", "/")).toBe(403);
    expect(await status("s-stand-in", "github.com")).toBe(403);
    expect(await status("s-stand-in", BASE_HOST)).toBe(403);

    // A declared platform's driver (AFK-11816): its own host tunnelled, its inspected challenge host admitting only GET on /recaptcha/.
    // Only the stand-in's own paths and the challenge host's GET on /recaptcha/ reached the far side.
    expect({ statuses: await declaredReach(status, page), reached }).toEqual({ statuses: [200, 200, 403, 403, 403, 403], reached: ["GET /stand-in/sign-in", "POST /stand-in/session", "GET /recaptcha/api.js"] });

    // The runs end: the orders hold no variant for either, and their tokens meet the product's own.
    const after = render(false);
    expect(first.sessions).toContain("@s-github");
    expect(after.sessions).not.toContain("@s-github");
    expect(after.sessions).not.toContain("@s-stand-in");
    swap(after.files);
    await until(() => loaded(after.generation), 60_000);
    await until(async () => ((await status("s-github", "github.githubassets.com")) === 403 ? true : undefined), 30_000);
    expect(await status("s-github", BASE_HOST)).toBe(200);
  });
});

/** What the declared platform's driver meets, in order: its own host, its challenge host's paths, then a host of another platform and a base-list host. */
async function declaredReach(status: (session: string, host: string) => Promise<number>, page: (session: string, method: string, at: string, host?: string) => Promise<number>): Promise<number[]> {
  const out = [await status("s-declared", "tickets.example.test")];
  for (const [method, at] of [["GET", "/recaptcha/api.js"], ["POST", "/recaptcha/api2/reload"], ["GET", "/search?q=afk"]]) out.push(await page("s-declared", method, at, RC));
  return [...out, await status("s-declared", "github.com"), await status("s-declared", BASE_HOST)];
}
