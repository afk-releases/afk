import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserProxy, configProxy, gatewayPins, PINS_VAR, pinnedLaunch, RELAY_VAR, spkiPin, startRelay } from "../../e2e/proxy";

/**
 * e2e/playwright.config.ts's proxy (AFK-5158): a cell pod's gateway, split as
 * Chromium takes it, for a copy beyond the pod, and none for a server on
 * loopback, whatever HTTPS_PROXY and NO_PROXY say. The browser is given a
 * relay that adds the token, never the token itself.
 */

const GATEWAY = "http://sess-1:t0k%2Fen@afk-gateway.cell.svc.cluster.local:3128";
const POD = { HTTPS_PROXY: GATEWAY, HTTP_PROXY: GATEWAY, NO_PROXY: "localhost,127.0.0.1,::1,afk-gateway.cell.svc.cluster.local,.svc" };

describe("the e2e browser's proxy", () => {
  it("is none where E2E_BASE_URL is unset, so its own server goes direct", () => {
    expect(browserProxy(null, POD)).toBeUndefined();
  });

  it("is none for a copy on loopback with HTTPS_PROXY set and NO_PROXY unset", () => {
    const env = { HTTPS_PROXY: GATEWAY, HTTP_PROXY: GATEWAY };
    expect(browserProxy("http://127.0.0.1:2899", env)).toBeUndefined();
    expect(browserProxy("http://localhost:2899", env)).toBeUndefined();
    expect(browserProxy("http://127.4.5.6:2899", env)).toBeUndefined();
    expect(browserProxy("http://[::1]:2899", env)).toBeUndefined();
  });

  it("is none for a host NO_PROXY lists, exactly or by a leading dot, whatever its case", () => {
    expect(browserProxy("http://afk-cell-agent.cell.svc:8083", POD)).toBeUndefined();
    expect(browserProxy("https://AFK-GATEWAY.cell.svc.cluster.local", POD)).toBeUndefined();
    expect(browserProxy("https://copy.example.test", { HTTPS_PROXY: GATEWAY, NO_PROXY: "example.test:443" })).toBeUndefined();
    expect(browserProxy("http://[fd00::5]:2899", { HTTPS_PROXY: GATEWAY, HTTP_PROXY: GATEWAY, NO_PROXY: "fd00::5" })).toBeUndefined();
  });

  it("splits the gateway's URL into server, username and password for a copy beyond the pod", () => {
    expect(browserProxy("https://do-copy-1b8cdc2-a505.cell.example.test/", POD)).toEqual({
      server: "http://afk-gateway.cell.svc.cluster.local:3128",
      username: "sess-1",
      password: "t0k/en",
      bypass: "localhost,127.0.0.1,[::1],afk-gateway.cell.svc.cluster.local,.svc",
    });
  });

  it("hands the browser the relay where one runs, and never the token", () => {
    const copy = "https://do-copy-1b8cdc2-a505.cell.example.test/";
    expect(configProxy(copy, { ...POD, [RELAY_VAR]: "http://127.0.0.1:41234" })).toEqual({
      server: "http://127.0.0.1:41234",
      bypass: "localhost,127.0.0.1,[::1],afk-gateway.cell.svc.cluster.local,.svc",
    });
    expect(configProxy(copy, POD)).toEqual({
      server: "http://afk-gateway.cell.svc.cluster.local:3128",
      username: "sess-1",
      bypass: "localhost,127.0.0.1,[::1],afk-gateway.cell.svc.cluster.local,.svc",
    });
    expect(configProxy(null, { ...POD, [RELAY_VAR]: "http://127.0.0.1:41234" })).toBeUndefined();
    expect(configProxy("http://127.0.0.1:2899", { ...POD, [RELAY_VAR]: "http://127.0.0.1:41234" })).toBeUndefined();
  });

  it("relays a tunnel to the gateway with the token added, and the bytes after it both ways", async () => {
    const heads: string[] = [];
    const gateway = net.createServer((s) => {
      let got = "";
      s.on("data", (c) => {
        got += c.toString("latin1");
        if (got.includes("\r\n\r\nping")) {
          heads.push(got.slice(0, got.indexOf("\r\n\r\n")));
          s.end("HTTP/1.1 200 Connection established\r\n\r\npong");
        }
      });
    });
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
    const { port } = gateway.address() as net.AddressInfo;
    const relay = await startRelay({ server: `http://127.0.0.1:${port}`, username: "sess-1", password: "t0k/en" });
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        const url = new URL(relay.server);
        const c = net.connect(Number(url.port), url.hostname, () => c.write("CONNECT copy.example.test:443 HTTP/1.1\r\nHost: copy.example.test:443\r\n\r\nping"));
        let out = "";
        c.on("data", (d) => (out += d.toString("latin1")));
        c.on("close", () => resolve(out));
        c.on("error", reject);
      });
      expect(answer).toBe("HTTP/1.1 200 Connection established\r\n\r\npong");
      expect(heads).toEqual([
        `CONNECT copy.example.test:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from("sess-1:t0k/en").toString("base64")}\r\nHost: copy.example.test:443`,
      ]);
    } finally {
      await relay.close();
      gateway.close();
    }
  });

  it("is none where no proxy is set, and reads the lower-case variables", () => {
    expect(browserProxy("https://copy.example.test", {})).toBeUndefined();
    expect(browserProxy("https://copy.example.test", { https_proxy: "http://gw:3128" })).toEqual({ server: "http://gw:3128" });
  });
});

/**
 * A round's pod on staging (AFK-6584): the gateway re-signs staging's host
 * with its own CA, and the pod has no NSS tool to trust it, so the browser
 * pins the leaf the gateway presents, verified against that CA alone and for
 * the host's name, and the CA's own key. Nothing is pinned for any other run.
 */
describe("the keys the e2e browser pins for a gateway that re-signs", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-e2e-pins-"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  const HOST = "stg.example.test";
  let proxy: net.Server;
  let server: https.Server;
  let proxyUrl = "";
  let tunnels: string[] = [];

  /** A CA of its own. */
  const authority = (ca: string) => openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", `/CN=${ca}`, "-keyout", `${ca}.key`, "-out", `${ca}.crt`);
  /** A leaf `ca` signs for `host`. */
  const issue = (ca: string, leaf: string, host: string) => {
    openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", `/CN=${host}`, "-keyout", `${leaf}.key`, "-out", `${leaf}.csr`);
    writeFileSync(path.join(dir, `${leaf}.ext`), `subjectAltName=DNS:${host}\n`);
    openssl("x509", "-req", "-in", `${leaf}.csr`, "-CA", `${ca}.crt`, "-CAkey", `${ca}.key`, "-CAcreateserial", "-days", "1", "-extfile", `${leaf}.ext`, "-out", `${leaf}.crt`);
  };
  const read = (f: string) => readFileSync(path.join(dir, f), "utf8");
  /** The pod's environment: the gateway as HTTPS_PROXY with its token, and `ca` as NODE_EXTRA_CA_CERTS. */
  const pod = (ca: string) => ({ HTTPS_PROXY: proxyUrl, NO_PROXY: "localhost,127.0.0.1", NODE_EXTRA_CA_CERTS: path.join(dir, `${ca}.crt`) });
  /** The leaf the gateway presents for the next tunnel. */
  const presents = (leaf: string) => server.setSecureContext({ key: read(`${leaf}.key`), cert: read(`${leaf}.crt`) });

  beforeAll(async () => {
    authority("gateway-ca");
    authority("other-ca");
    issue("gateway-ca", "gateway-leaf", HOST);
    issue("other-ca", "other-leaf", HOST);
    issue("gateway-ca", "wrong-host-leaf", "elsewhere.example.test");
    server = https.createServer({ key: read("gateway-leaf.key"), cert: read("gateway-leaf.crt") }, (_q, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    // The gateway: a CONNECT to any host is tunnelled to the server above, its head kept for the test.
    proxy = net.createServer((c) => {
      c.once("data", (head) => {
        tunnels.push(head.toString("latin1"));
        const out = net.connect(port, "127.0.0.1", () => {
          c.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          c.pipe(out).pipe(c);
        });
        out.on("error", () => c.destroy());
        c.on("error", () => out.destroy());
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    proxyUrl = `http://sess-1:t0k%2Fen@127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
  });
  afterAll(() => {
    proxy?.close();
    server?.close();
  });

  it("pins the verified leaf and the CA, tunnelled with the token, for a proxied https base URL", async () => {
    presents("gateway-leaf");
    tunnels = [];
    const pins = await gatewayPins(`https://${HOST}/`, pod("gateway-ca"));
    expect(pins).toEqual([spkiPin(new X509Certificate(read("gateway-leaf.crt"))), spkiPin(new X509Certificate(read("gateway-ca.crt")))]);
    expect(tunnels[0]).toMatch(new RegExp(`^CONNECT ${HOST.replace(/\./g, "\\.")}:443 HTTP/1\\.1\r\n`));
    expect(tunnels[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from("sess-1:t0k/en").toString("base64")}`);
  });

  it("pins nothing where the leaf doesn't chain to the gateway's CA, as a tunnelled host's own certificate doesn't", async () => {
    presents("other-leaf");
    expect(await gatewayPins(`https://${HOST}/`, pod("gateway-ca"))).toEqual([]);
  });

  it("pins nothing where the gateway's leaf names another host", async () => {
    presents("wrong-host-leaf");
    expect(await gatewayPins(`https://${HOST}/`, pod("gateway-ca"))).toEqual([]);
  });

  it("hands the browser the SPKI list only where the global setup pinned keys", () => {
    expect(pinnedLaunch({ [PINS_VAR]: "a=,b=" })).toEqual({ launchOptions: { args: ["--ignore-certificate-errors-spki-list=a=,b="] } });
    expect(pinnedLaunch({})).toEqual({});
    expect(pinnedLaunch({ [PINS_VAR]: " " })).toEqual({});
  });

  it("pins nothing, and opens no tunnel, for a run that goes direct, over http, or has no CA file", async () => {
    presents("gateway-leaf");
    tunnels = [];
    expect(await gatewayPins(null, pod("gateway-ca"))).toEqual([]);
    expect(await gatewayPins("http://127.0.0.1:2899", pod("gateway-ca"))).toEqual([]);
    expect(await gatewayPins(`http://${HOST}/`, pod("gateway-ca"))).toEqual([]);
    expect(await gatewayPins(`https://${HOST}/`, { ...pod("gateway-ca"), NODE_EXTRA_CA_CERTS: undefined })).toEqual([]);
    expect(await gatewayPins(`https://${HOST}/`, { ...pod("gateway-ca"), NODE_EXTRA_CA_CERTS: path.join(dir, "absent.crt") })).toEqual([]);
    expect(await gatewayPins(`https://${HOST}/`, { NODE_EXTRA_CA_CERTS: path.join(dir, "gateway-ca.crt") })).toEqual([]);
    expect(tunnels).toEqual([]);
  });
});
