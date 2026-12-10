import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, connect as netConnect, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect, createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GATEWAY, parseLogLine, REVOKED_FILE, renderGateway, UPSTREAM, type GatewayOrders, type GatewayRequest } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";

/*
 * AFK-13667: a listed tunnel on 443 carries only TLS whose ClientHello names
 * its own host, or a name its wildcard covers, since a CDN serves whatever
 * site the SNI names. The config `renderGateway` writes runs as it is, with
 * its ports and directories moved here, a DNS stand-in answering every name
 * with 127.0.0.1 for the forward proxy's cache, and the SNI listeners' port
 * 443 moved to a TLS stand-in that records the SNI each handshake reached it
 * with. A CONNECT to the listed host carrying another SNI, none, or bytes
 * that aren't a ClientHello reaches nothing, and the gateway's log names the
 * SNI it refused; a wildcard entry refuses an SNI outside its wildcard.
 * AFK-13742: the same holds on any other port, since a CDN serves TLS on
 * 8443, 2053 and the like: an entry on a second TLS stand-in's own port,
 * which stands for one of those, is held to its host as an entry on 443 is,
 * and reaches that stand-in, never the one 443 is moved to; and a server-first protocol on such a port reaches
 * nothing. Exempt by design, since they carry no TLS: an SSH entry on 22 (a
 * server-first SSH stand-in, where this machine lets the test listen on 22),
 * whose bytes still pass unread, and an entry on 80, which takes only plain
 * proxied requests, routed by their own Host, and refuses a CONNECT with 403.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const HOST = "files.acme.example";
const WILD = "*.data.acme.example";
const PLAIN = "deb.acme.example";
const SSH = "ssh.acme.example";
const CDN = "cdn.acme.example";
const OTHER = "site.globex.example";
const PRODUCT = "0f7c0b1e-c1-4222-8333-000000000001";

let dir = "";
const envoys: ChildProcess[] = [];
let out = "";
let proxyPort = 0;
let sshPort = 0;
/** The DNS and TLS stand-ins' ports, which every gateway here is given. */
let dnsPort = 0;
let tlsPort = 0;
/** The second TLS stand-in's port, an entry's own port other than 443 (AFK-13742). */
let otherPort = 0;
let key: KeyObject;
let dns: UdpSocket | null = null;
let tls: TlsServer | null = null;
let other: TlsServer | null = null;
let ssh: NetServer | null = null;
/** The SSH stand-in on 22, where this machine lets the test listen there. */
let ssh22: NetServer | null = null;
let outer: NetServer | null = null;
let chainedPort = 0;
/** What each CONNECT the outer gateway stand-in took named, and whether it carried the environment's token. */
const outerSaw: { target: string; token: boolean }[] = [];
/** The SNI of each handshake the TLS stand-in took. */
const reached: string[] = [];
/** The SNI of each handshake the second TLS stand-in took. */
const reachedOther: string[] = [];
/** Each name the DNS stand-in was asked. */
const asked: string[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let last: unknown = null;
    const got = await what().catch((e) => void (last = e));
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`timed out: ${String(last)}\n${out.split("\n").filter((l) => !l.startsWith("{")).join("\n").slice(-3000)}`);
    await sleep(250);
  }
}

function token(session: string): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = `afkgw1.${session}.c1.${PRODUCT}.do.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

/** A CONNECT through the proxy: its status, and the tunnel's socket where it answered 200. */
function connect(session: string, authority: string, port = proxyPort): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const s = netConnect(port, "127.0.0.1", () => {
      const auth = Buffer.from(`afk:${token(session)}`).toString("base64");
      s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
    let head = "";
    const onData = (d: Buffer) => {
      head += d.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      s.off("data", onData);
      // Held until the caller reads, so a server-first protocol's first bytes aren't lost.
      s.pause();
      const rest = Buffer.from(head.slice(end + 4), "latin1");
      if (rest.length) s.unshift(rest);
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), socket: s });
    };
    s.on("data", onData);
    s.on("error", reject);
  });
}

/** A TLS handshake through a CONNECT to `authority`, sending `sni` (none where null): whether it completed. */
async function handshake(session: string, authority: string, sni: string | null, port = proxyPort): Promise<{ status: number; done: boolean }> {
  const { status, socket } = await connect(session, authority, port);
  if (status !== 200) {
    socket.destroy();
    return { status, done: false };
  }
  const done = await new Promise<boolean>((resolve) => {
    // An empty servername sends no SNI at all. Done once the stand-in has closed, so it has recorded the handshake by then.
    const t = tlsConnect({ socket, servername: sni ?? "", rejectUnauthorized: false });
    let secured = false;
    t.on("secureConnect", () => (secured = true));
    t.on("data", () => undefined);
    t.on("error", () => resolve(false));
    t.on("close", () => resolve(secured));
    t.setTimeout(10_000, () => (t.destroy(), resolve(false)));
  });
  return { status, done };
}

function lines(): GatewayRequest[] {
  return out
    .split("\n")
    .map((l) => parseLogLine(l))
    .filter((r): r is GatewayRequest => r !== null);
}

/** A DNS stand-in: every A question answered 127.0.0.1, any other answered with nothing, and each name asked recorded. */
function dnsStandIn(): Promise<number> {
  dns = createSocket("udp4");
  dns.on("message", (q, from) => {
    let i = 12;
    const labels: string[] = [];
    while (q[i] !== 0) {
      labels.push(q.subarray(i + 1, i + 1 + q[i]).toString("latin1"));
      i += q[i] + 1;
    }
    asked.push(labels.join("."));
    const question = q.subarray(12, i + 5);
    const type = q.readUInt16BE(i + 1);
    const head = Buffer.from(q.subarray(0, 12));
    head.writeUInt16BE(0x8180, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(type === 1 ? 1 : 0, 6);
    head.writeUInt32BE(0, 8);
    const answer = type === 1 ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1]) : Buffer.alloc(0);
    dns!.send(Buffer.concat([head, question, answer]), from.port, from.address);
  });
  return new Promise((r) => dns!.bind(0, "127.0.0.1", () => r(dns!.address().port)));
}

/** The gateway's rendered files, written for an Envoy of this test's own under `name`, and started: its proxy's port. */
async function start(r: ReturnType<typeof renderGateway>, name: string, keep: number | null = null): Promise<number> {
  const config = path.join(dir, name);
  mkdirSync(config);
  const portBase = 20_000 + Math.floor(Math.random() * 20_000);
  let next = portBase;
  let proxy = 0;
  for (const [file, text] of Object.entries({ ...r.files, [REVOKED_FILE]: r.revoked })) {
    if (!file.endsWith(".yaml")) {
      writeFileSync(path.join(config, file), text);
      continue;
    }
    const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.revoked, config));
    // Every port moved to one of this test's own, but the outer gateway's.
    const walk = (o: any): void => {
      if (!o || typeof o !== "object") return;
      const p = o.socket_address?.port_value;
      if (p !== undefined && p !== keep) {
        if (p === GATEWAY.proxyPort) proxy = next;
        o.socket_address.port_value = next++;
      }
      for (const x of Object.values(o)) walk(x);
    };
    // Every user of the forward proxy's one DNS cache asks the stand-in, as each must name the cache the same,
    // and an SNI listener's 443 is the TLS stand-in's port.
    const stand = (o: any): void => {
      if (!o || typeof o !== "object") return;
      for (const x of Object.values(o)) stand(x);
      if (!o.dns_cache_config) return;
      o.dns_cache_config.typed_dns_resolver_config = {
        name: "envoy.network.dns_resolver.cares",
        typed_config: {
          "@type": "type.googleapis.com/envoy.extensions.network.dns_resolver.cares.v3.CaresDnsResolverConfig",
          resolvers: [{ socket_address: { address: "127.0.0.1", port_value: dnsPort } }],
          dns_resolver_options: { use_tcp_for_dns_lookups: false, no_default_search_domain: true },
        },
      };
      if (o.port_value === 443) o.port_value = tlsPort;
    };
    walk(v);
    stand(v);
    if (file === "envoy.yaml") ownHeap(v);
    writeFileSync(path.join(config, file), JSON.stringify(v));
  }
  const e = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(portBase), "--concurrency", "1", "-l", "warn"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, [UPSTREAM.auth]: Buffer.from("afk:environment-token").toString("base64") },
  });
  envoys.push(e);
  e.stdout!.on("data", (d) => (out += d));
  e.stderr!.on("data", (d) => (out += d));
  return proxy;
}

describe.skipIf(!runnable)("a tunnel's SNI held to its listed host on the gateway's Envoy (AFK-13667)", () => {
  afterAll(() => {
    if (process.env.SNI_DEBUG) console.log(out.split("\n").filter((l) => !l.startsWith("{")).join("\n").slice(-4000));
    for (const e of envoys) e.kill();
    dns?.close();
    tls?.close();
    other?.close();
    ssh?.close();
    ssh22?.close();
    outer?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-sni-envoy-"));
    const ssl = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=stand-in", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem")], { stdio: "ignore" });
    expect(ssl.status).toBe(0);
    tls = createTlsServer({ key: readFileSync(path.join(dir, "k.pem")), cert: readFileSync(path.join(dir, "c.pem")) }, (s) => {
      reached.push((s as unknown as { servername?: string | false }).servername || "");
      s.end();
    });
    tls.on("tlsClientError", () => undefined);
    tlsPort = await new Promise<number>((r) => tls!.listen(0, "127.0.0.1", () => r((tls!.address() as AddressInfo).port)));
    other = createTlsServer({ key: readFileSync(path.join(dir, "k.pem")), cert: readFileSync(path.join(dir, "c.pem")) }, (s) => {
      reachedOther.push((s as unknown as { servername?: string | false }).servername || "");
      s.end();
    });
    other.on("tlsClientError", () => undefined);
    otherPort = await new Promise<number>((r) => other!.listen(0, "127.0.0.1", () => r((other!.address() as AddressInfo).port)));
    // A server-first protocol, as SSH is: it speaks before the client does.
    ssh = createNetServer((s) => s.end("SSH-2.0-stand-in\r\n"));
    sshPort = await new Promise<number>((r) => ssh!.listen(0, "127.0.0.1", () => r((ssh!.address() as AddressInfo).port)));
    const on22 = createNetServer((s) => s.end("SSH-2.0-stand-in\r\n"));
    ssh22 = await new Promise<NetServer | null>((r) => {
      on22.once("error", () => r(null));
      on22.listen(22, "127.0.0.1", () => r(on22));
    });
    dnsPort = await dnsStandIn();

    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    key = pair.privateKey;
    const orders: GatewayOrders = {
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: [
        { host: HOST, mode: "tunnel" },
        { host: WILD, mode: "tunnel" },
        { host: PLAIN, port: 80, mode: "tunnel" },
        { host: CDN, port: otherPort, mode: "tunnel" },
      ],
      clients: [
        {
          id: "c1",
          model: null,
          products: [
            {
              id: PRODUCT,
              open: false,
              entries: [
                { host: SSH, port: sshPort, mode: "tunnel" },
                { host: SSH, port: 22, mode: "tunnel" },
              ],
            },
          ],
        },
      ],
      credentials: [],
    };
    const r = renderGateway(orders, new Set(), new Set());
    expect(r.short).toEqual([]);
    proxyPort = await start(r, "plain");
    // A chained gateway, a copy's (AFK-1562), whose way out is an outer gateway: here a stand-in that records each
    // CONNECT and carries it to the TLS stand-in.
    outer = createNetServer((s) => {
      let head = "";
      const onData = (d: Buffer) => {
        head += d.toString("latin1");
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        s.off("data", onData);
        outerSaw.push({ target: /^CONNECT (\S+) /.exec(head)?.[1] ?? "", token: /\r\nproxy-authorization: Basic /i.test(head) });
        const up = netConnect(tlsPort, "127.0.0.1", () => {
          s.write("HTTP/1.1 200 OK\r\n\r\n");
          const rest = Buffer.from(head.slice(end + 4), "latin1");
          if (rest.length) up.write(rest);
          s.pipe(up).pipe(s);
        });
        up.on("error", () => s.destroy());
      };
      s.on("data", onData);
      s.on("error", () => undefined);
    });
    const outerPort = await new Promise<number>((r) => outer!.listen(0, "127.0.0.1", () => r((outer!.address() as AddressInfo).port)));
    const chained = renderGateway(orders, new Set(), new Set(), [], { address: `127.0.0.1:${outerPort}`, token: true, noProxy: [] });
    chainedPort = await start(chained, "chained", outerPort);
    // Up once each proxy answers a CONNECT.
    for (const port of [proxyPort, chainedPort]) {
      await until(async () => {
        const { status, socket } = await connect("s0", `${PLAIN}:80`, port);
        socket.destroy();
        return status > 0 ? true : undefined;
      }, 30_000);
    }
  }, 120_000);

  it("carries a ClientHello naming the listed host to it", { timeout: 30_000 }, async () => {
    const before = reached.length;
    expect(await handshake("s1", `${HOST}:443`, HOST)).toEqual({ status: 200, done: true });
    expect(reached.slice(before)).toEqual([HOST]);
  });

  it("refuses an SNI other than the listed host, and logs the SNI it refused", { timeout: 30_000 }, async () => {
    const before = reached.length;
    expect(await handshake("s2", `${HOST}:443`, OTHER)).toEqual({ status: 200, done: false });
    expect(reached.slice(before)).toEqual([]);
    // Envoy's stdout logger writes on its own flush, every few seconds.
    const refused = await until(async () => lines().find((l) => l.layer === "sni" && l.session === "s2"), 15_000);
    expect(refused).toMatchObject({ host: OTHER, verdict: "refused", product: PRODUCT });
    expect(refused.details).toContain(`for CONNECT ${HOST}`);
  });

  it("refuses a ClientHello with no SNI", { timeout: 30_000 }, async () => {
    const before = reached.length;
    expect(await handshake("s3", `${HOST}:443`, null)).toEqual({ status: 200, done: false });
    expect(reached.slice(before)).toEqual([]);
  });

  it("refuses bytes on 443 that aren't a ClientHello", { timeout: 30_000 }, async () => {
    const { status, socket } = await connect("s4", `${HOST}:443`);
    expect(status).toBe(200);
    const said = await new Promise<string>((resolve) => {
      let got = "";
      socket.on("data", (d) => (got += d));
      socket.on("close", () => resolve(got));
      socket.on("error", () => resolve(got));
      socket.resume();
      socket.write(`GET / HTTP/1.1\r\nHost: ${OTHER}\r\n\r\n`);
      setTimeout(() => (socket.destroy(), resolve(`still open: ${got}`)), 10_000);
    });
    expect(said).toBe("");
  });

  it("takes on a wildcard entry only the SNI its CONNECT named, so none outside its wildcard", { timeout: 30_000 }, async () => {
    const before = reached.length;
    expect(await handshake("s5", "eastus.data.acme.example:443", "eastus.data.acme.example")).toEqual({ status: 200, done: true });
    expect(await handshake("s5", "eastus.data.acme.example:443", OTHER)).toEqual({ status: 200, done: false });
    expect(await handshake("s5", "eastus.data.acme.example:443", "data.acme.example")).toEqual({ status: 200, done: false });
    expect(await handshake("s5", "eastus.data.acme.example:443", "westus.data.acme.example")).toEqual({ status: 200, done: false });
    expect(reached.slice(before)).toEqual(["eastus.data.acme.example"]);
  });

  it("refuses a CONNECT to a listed host on 80 with 403, and still routes its plain proxied request", { timeout: 30_000 }, async () => {
    const { status, socket } = await connect("s6", `${PLAIN}:80`);
    socket.destroy();
    expect(status).toBe(403);
    // Nothing listens on 80 here, so the forward proxy fails to connect: it was routed, not refused.
    const plain = await new Promise<number>((resolve, reject) => {
      const s = netConnect(proxyPort, "127.0.0.1", () => {
        const auth = Buffer.from(`afk:${token("s6")}`).toString("base64");
        s.write(`GET http://${PLAIN}/dists/stable/Release HTTP/1.1\r\nHost: ${PLAIN}\r\nProxy-Authorization: Basic ${auth}\r\nConnection: close\r\n\r\n`);
      });
      let text = "";
      s.on("data", (d) => (text += d));
      s.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)));
      s.on("error", reject);
    });
    expect(plain).not.toBe(403);
    expect(plain).toBeGreaterThanOrEqual(500);
  });

  /** What a server-first protocol said through a CONNECT to `authority`, within 10 s. */
  async function heard(session: string, authority: string): Promise<{ status: number; said: string }> {
    const { status, socket } = await connect(session, authority);
    const said = await new Promise<string>((resolve) => {
      let got = "";
      socket.on("data", (d) => (got += d));
      socket.on("close", () => resolve(got));
      socket.resume();
      setTimeout(() => (socket.destroy(), resolve(got)), 10_000);
    });
    return { status, said };
  }

  it("leaves a listed tunnel on 22 unread, so a server-first protocol still speaks", { timeout: 30_000 }, async (ctx) => {
    if (!ssh22) ctx.skip();
    expect(await heard("s7", `${SSH}:22`)).toEqual({ status: 200, said: "SSH-2.0-stand-in\r\n" });
  });

  it("carries a ClientHello naming the listed host on a port other than 443 to it, on that port (AFK-13742)", { timeout: 30_000 }, async () => {
    const [before, beforeOther] = [reached.length, reachedOther.length];
    expect(await handshake("s9", `${CDN}:${otherPort}`, CDN)).toEqual({ status: 200, done: true });
    expect(reachedOther.slice(beforeOther)).toEqual([CDN]);
    expect(reached.slice(before)).toEqual([]);
  });

  it("refuses on a port other than 443 an SNI other than the listed host, or none, and logs the SNI it refused (AFK-13742)", { timeout: 30_000 }, async () => {
    const [before, beforeOther] = [reached.length, reachedOther.length];
    expect(await handshake("s10", `${CDN}:${otherPort}`, OTHER)).toEqual({ status: 200, done: false });
    expect(await handshake("s10", `${CDN}:${otherPort}`, null)).toEqual({ status: 200, done: false });
    expect(reached.slice(before)).toEqual([]);
    expect(reachedOther.slice(beforeOther)).toEqual([]);
    const refused = await until(async () => lines().find((l) => l.layer === "sni" && l.session === "s10"), 15_000);
    expect(refused).toMatchObject({ host: OTHER, verdict: "refused", product: PRODUCT });
    expect(refused.details).toContain(`for CONNECT ${CDN}`);
  });

  it("refuses a server-first protocol on a port other than 22 or 80, since no ClientHello opens it (AFK-13742)", { timeout: 30_000 }, async () => {
    expect(await heard("s11", `${SSH}:${sshPort}`)).toEqual({ status: 200, said: "" });
  });

  it("in a chained gateway, CONNECTs to the outer gateway for the SNI it took alone, with the environment's token", { timeout: 30_000 }, async () => {
    const before = outerSaw.length;
    expect(await handshake("s8", `${HOST}:443`, HOST, chainedPort)).toEqual({ status: 200, done: true });
    expect(await handshake("s8", `${HOST}:443`, OTHER, chainedPort)).toEqual({ status: 200, done: false });
    expect(await handshake("s8", "eastus.data.acme.example:443", "eastus.data.acme.example", chainedPort)).toEqual({ status: 200, done: true });
    expect(await handshake("s8", `${CDN}:${otherPort}`, CDN, chainedPort)).toEqual({ status: 200, done: true });
    expect(await handshake("s8", `${CDN}:${otherPort}`, OTHER, chainedPort)).toEqual({ status: 200, done: false });
    expect(outerSaw.slice(before)).toEqual([
      { target: `${HOST}:443`, token: true },
      { target: "eastus.data.acme.example:443", token: true },
      { target: `${CDN}:${otherPort}`, token: true },
    ]);
  });

  it("never resolves, nor asks the outer gateway for, an SNI it refused", { timeout: 30_000 }, async () => {
    expect(asked).toContain(HOST);
    expect(asked.filter((n) => n === OTHER || n.endsWith(".data.acme.example") && n !== "eastus.data.acme.example")).toEqual([]);
    expect(outerSaw.map((o) => o.target).filter((t) => !t.startsWith(`${HOST}:`) && t !== "eastus.data.acme.example:443" && t !== `${CDN}:${otherPort}`)).toEqual([]);
  });
});
