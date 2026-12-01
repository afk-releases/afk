import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** One GET: its status, or null where nothing answered. A `*.localhost` host is asked on the Mac's loopback, as the environments' ingress is. */
function status(url: URL): Promise<number | null> {
  const local = url.hostname.endsWith(".localhost");
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    const req = request(
      {
        host: local ? "127.0.0.1" : url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        headers: { host: url.host },
        timeout: 10_000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? null);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

/** GET a target's health URL until it answers a success or a redirect, and say what it answered. */
export async function waitHealthy(url: string, ms = 3 * 60_000): Promise<number> {
  const u = new URL(url);
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const s = await status(u);
    if (s !== null && s < 400) return s;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`${url} didn't answer a success within ${Math.round(ms / 60_000)} minutes`);
}

/**
 * GET a target's health URL until it stops answering a success or a redirect,
 * as a take-down leaves it (AFK-5452), and say what it answers instead:
 * nothing, or an error's status. Within `ms`, asking every `every`.
 */
export async function waitDown(url: string, { ms = 3 * 60_000, every = 3000 }: { ms?: number; every?: number } = {}): Promise<string> {
  const u = new URL(url);
  const until = Date.now() + ms;
  do {
    const s = await status(u);
    if (s === null) return "nothing";
    if (s >= 400) return String(s);
    await new Promise((r) => setTimeout(r, every));
  } while (Date.now() < until);
  throw new Error(`${url} still answered a success after ${ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${ms} ms`}, where the take-down had taken its door down`);
}
