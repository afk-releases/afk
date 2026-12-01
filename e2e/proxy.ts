/**
 * The browser's proxy for a run against an afk already serving (AFK-5158).
 *
 * A session's pod in a cell reaches a copy only through its gateway, which the
 * pod's HTTPS_PROXY names with the session's id and token as userinfo. Chromium
 * refuses a proxy URL with userinfo, and a password handed to Playwright goes
 * into every trace's context options, so the browser is given neither: the
 * runner's global setup (e2e/proxy-relay.ts) listens on loopback and passes
 * each connection on to the gateway with the token added as
 * `Proxy-Authorization`, and the browser's proxy is that relay, with NO_PROXY
 * as its bypass. A run with no E2E_BASE_URL serves its own build on loopback,
 * and a journey's replay serves its copy on its pod's loopback (`podReplayRun`,
 * src/lib/journey-replay.ts): both go direct, whatever NO_PROXY says. In a
 * session's pod the gateway's CA is in the pod's NSS store (`trustGatewayCa`),
 * which Chromium reads. A round's pod on staging (AFK-6584) has no NSS tool,
 * so the global setup pins the gateway instead: it reaches the base URL's
 * host through the gateway with Node, trusting the gateway's CA file alone and
 * checking the host name, and hands Chromium that verified leaf's key and the
 * CA's as `--ignore-certificate-errors-spki-list` (`gatewayPins`). Chromium
 * matches only certificates the server presents, and the gateway presents its
 * leaf without the CA, so the leaf is pinned too. A leaf the gateway renews
 * mid-run fails the run; no other certificate error is ignored.
 */
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";

/** The variables read, as process.env holds them. */
type Env = Record<string, string | undefined>;

export type BrowserProxy = { server: string; username?: string; password?: string; bypass?: string };

/** Where the global setup's relay listens, for the workers, which load the config again. */
export const RELAY_VAR = "E2E_PROXY_RELAY";

/** The keys the global setup pinned for the browser (`gatewayPins`), for the workers, comma-separated. */
export const PINS_VAR = "E2E_GATEWAY_PINS";

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/;

/** NO_PROXY's entries, lowercased, without a port or a leading `*`. */
function bypassList(noProxy: string): string[] {
  return noProxy
    .split(",")
    .map((e) => e.trim().toLowerCase().replace(/^\*(?=\.)/, ""))
    .filter(Boolean)
    .map((e) => (e.startsWith("[") ? e.replace(/\]:\d+$/, "]") : e.replace(/^([^:]+):\d+$/, "$1")));
}

/** Whether a host goes direct: loopback, or an exact or leading-dot entry of NO_PROXY (`*` for every host). */
function direct(host: string, noProxy: string[]): boolean {
  if (LOOPBACK.test(host)) return true;
  return noProxy.some((e) => e === "*" || e === host || `[${e}]` === host || (e.startsWith(".") ? host.endsWith(e) || host === e.slice(1) : host.endsWith(`.${e}`)));
}

/** The proxy `baseURL` is reached through, split as Chromium takes one, or none where it goes direct. */
export function browserProxy(baseURL: string | null, env: Env = process.env): BrowserProxy | undefined {
  if (!baseURL) return undefined;
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    return undefined;
  }
  const noProxy = bypassList(env.NO_PROXY ?? env.no_proxy ?? "");
  if (direct(url.hostname.toLowerCase(), noProxy)) return undefined;
  const raw = url.protocol === "http:" ? (env.HTTP_PROXY ?? env.http_proxy) : (env.HTTPS_PROXY ?? env.https_proxy);
  if (!raw?.trim()) return undefined;
  let proxy: URL;
  try {
    proxy = new URL(raw.trim());
  } catch {
    return undefined;
  }
  const username = decodeURIComponent(proxy.username);
  const password = decodeURIComponent(proxy.password);
  return {
    server: `${proxy.protocol}//${proxy.host}`,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    // Chromium reads an IPv6 literal in its bypass list only in brackets.
    ...(noProxy.length ? { bypass: noProxy.map((e) => (e.includes(":") && !e.startsWith("[") ? `[${e}]` : e)).join(",") } : {}),
  };
}

/**
 * The proxy the config hands the browser: the relay where the global setup
 * started one, and never a password. The runner's own process loads the config
 * before its setup runs, and writes it into test-results/e2e.json.
 */
export function configProxy(baseURL: string | null, env: Env = process.env): BrowserProxy | undefined {
  const proxy = browserProxy(baseURL, env);
  if (!proxy) return undefined;
  const relay = env[RELAY_VAR];
  if (relay) return { server: relay, ...(proxy.bypass ? { bypass: proxy.bypass } : {}) };
  const { password: _password, ...shown } = proxy;
  return shown;
}

/**
 * A relay on loopback to `target`, adding its credentials to the head of each
 * connection: a CONNECT's tunnel, or one plain request, sent with
 * `Connection: close` so the next comes on a connection of its own.
 */
export async function startRelay(target: BrowserProxy): Promise<{ server: string; close: () => Promise<void> }> {
  const upstream = new URL(target.server);
  const auth = `Proxy-Authorization: Basic ${Buffer.from(`${target.username ?? ""}:${target.password ?? ""}`).toString("base64")}`;
  const relay = net.createServer((client) => {
    let head = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 64 * 1024) client.destroy();
        return;
      }
      client.off("data", read);
      client.pause();
      const lines = head.subarray(0, end).toString("latin1").split("\r\n").filter((l) => !/^proxy-authorization:/i.test(l));
      const tunnel = /^CONNECT /i.test(lines[0]);
      const sent = tunnel ? lines : [...lines.filter((l) => !/^(proxy-)?connection:/i.test(l)), "Connection: close"];
      const out = net.connect(Number(upstream.port || 80), upstream.hostname, () => {
        out.write(Buffer.concat([Buffer.from([sent[0], auth, ...sent.slice(1)].join("\r\n") + "\r\n\r\n", "latin1"), head.subarray(end + 4)]));
        client.pipe(out).pipe(client);
        client.resume();
      });
      out.on("error", () => client.destroy());
      out.on("close", () => client.destroy());
      client.on("close", () => out.destroy());
    };
    client.on("data", read);
    client.on("error", () => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(0, "127.0.0.1", resolve);
  });
  const { port } = relay.address() as net.AddressInfo;
  return { server: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => relay.close(() => resolve())) };
}

/** The browser's launch options: the pinned keys where the global setup pinned any (`gatewayPins`), and nothing otherwise. */
export function pinnedLaunch(env: Env = process.env): { launchOptions?: { args: string[] } } {
  const pins = env[PINS_VAR]?.trim();
  return pins ? { launchOptions: { args: [`--ignore-certificate-errors-spki-list=${pins}`] } } : {};
}

/** A certificate's public key as Chromium's SPKI list takes it: the SHA-256 of its DER SubjectPublicKeyInfo, in base64. */
export function spkiPin(cert: X509Certificate): string {
  return createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
}

/** Each certificate of a PEM file, in order. */
function pemCerts(pem: string): string[] {
  return pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

/**
 * The keys the browser may take a certificate error from (AFK-6584): where
 * `baseURL` is https and reached through a proxy, and the pod has the
 * gateway's CA as NODE_EXTRA_CA_CERTS, the leaf the gateway presents for its
 * host, verified against that CA alone and for that host name, and the CA's
 * own. Empty for any other run, and where the leaf doesn't verify against
 * the CA (a host the gateway tunnels, whose certificate is the host's own),
 * so every other certificate is verified as ever.
 */
export async function gatewayPins(baseURL: string | null, env: Env = process.env, timeoutMs = 20_000): Promise<string[]> {
  if (!baseURL) return [];
  const url = new URL(baseURL);
  if (url.protocol !== "https:") return [];
  const proxy = browserProxy(baseURL, env);
  const caFile = env.NODE_EXTRA_CA_CERTS;
  if (!proxy || !caFile || !existsSync(caFile)) return [];
  const ca = pemCerts(readFileSync(caFile, "utf8"));
  if (ca.length === 0) return [];
  const leaf = await gatewayLeaf(proxy, url.hostname, Number(url.port || 443), ca.join("\n"), timeoutMs).catch((e: Error) => {
    console.log(`[e2e] nothing pinned for ${url.hostname}: ${e.message}`);
    return null;
  });
  if (!leaf) return [];
  return [...new Set([spkiPin(leaf), ...ca.map((c) => spkiPin(new X509Certificate(c)))])];
}

/** The leaf a TLS handshake through `proxy` to host:port meets, verified against `ca` alone and for `host`. */
function gatewayLeaf(proxy: BrowserProxy, host: string, port: number, ca: string, timeoutMs: number): Promise<X509Certificate> {
  const upstream = new URL(proxy.server);
  const auth = proxy.username || proxy.password ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")}\r\n` : "";
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(upstream.port || 80), upstream.hostname);
    const fail = (e: Error) => {
      sock.destroy();
      reject(e);
    };
    sock.setTimeout(timeoutMs, () => fail(new Error(`no answer from the gateway for ${host} within ${timeoutMs} ms`)));
    sock.once("error", fail);
    sock.once("connect", () => sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`));
    let head = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      sock.off("data", read);
      const status = head.subarray(0, end).toString("latin1").split("\r\n")[0];
      if (!/^HTTP\/1\.[01] 2\d\d\b/.test(status)) return fail(new Error(`the gateway refused a tunnel to ${host}: ${status}`));
      const t = tls.connect({ socket: sock, servername: host, ca, rejectUnauthorized: true }, () => {
        const raw = t.getPeerCertificate().raw;
        t.end();
        resolve(new X509Certificate(raw));
      });
      t.once("error", fail);
    };
    sock.on("data", read);
  });
}
