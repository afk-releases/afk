import type http from "node:http";

/**
 * What a simulator lease's page relay (AFK-11888, `page-relay.ts`) refuses,
 * and the headers it sends on and passes back: a client's credentials never
 * reach the origin, no credential comes back, and what names the origin is
 * made the relay's, or the origin's where it names the relay.
 *
 * Erasable TypeScript only, node's own modules: the runner runs it with
 * node's type stripping.
 */

/** A client's headers the relay never sends on: hop-by-hop ones, and any credential, which the gateway alone puts in. */
const DROP_REQUEST = ["proxy-authorization", "proxy-connection", "authorization", "cookie2", "host", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"];
/** Headers an answer never carries back: any credential, and what would send the simulator off the relay. */
const DROP_RESPONSE = ["proxy-authenticate", "proxy-authorization", "authorization", "strict-transport-security", "alt-svc", "connection", "keep-alive", "transfer-encoding"];

/** The Hosts a request to the relay may name: its own loopback, on any port, since the simulator reaches it on its Mac's. */
const OWN_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/** Why a request to the relay is refused, or null where it goes on to the origin. */
export function refusalOf(req: Pick<http.IncomingMessage, "method" | "url" | "headers">): string | null {
  if (req.method === "CONNECT") return "it takes no CONNECT";
  if (!(req.url ?? "").startsWith("/") || (req.url ?? "").startsWith("//")) return "it takes a path alone, never an absolute URI";
  const host = req.headers.host ?? "";
  if (!OWN_HOST.test(host)) return "it answers its own loopback alone, never another host";
  return null;
}

/**
 * A `Set-Cookie` as the simulator keeps it on the relay's plain-http
 * loopback: no `Domain` (it would name the origin's), no `Secure`, and
 * `SameSite=None`, which needs `Secure`, as `Lax`.
 */
export function cookieForRelay(cookie: string): string {
  return cookie
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && !/^domain=/i.test(p) && !/^secure$/i.test(p))
    .map((p) => (/^samesite=none$/i.test(p) ? "SameSite=Lax" : p))
    .join("; ");
}

/** A `Location` naming the origin, as a path on the relay; any other kept as it is. */
export function locationForRelay(location: string, origin: URL): string {
  try {
    const to = new URL(location, origin);
    if (to.origin !== origin.origin) return location;
    return `${to.pathname}${to.search}${to.hash}`;
  } catch {
    return location;
  }
}

/** A Referer naming the relay, made the origin's; any other kept as it is, and one that isn't a URL dropped. */
function refererToOrigin(value: string, origin: URL): string | null {
  try {
    const r = new URL(value);
    return OWN_HOST.test(r.host) ? new URL(`${r.pathname}${r.search}`, origin).href : value;
  } catch {
    return null;
  }
}

/**
 * An Origin naming the relay, made the origin's; any other passed on as it
 * is, so the board's own check refuses a write another site's page sends
 * through the relay.
 */
function originToOrigin(value: string, origin: URL): string {
  try {
    return OWN_HOST.test(new URL(value).host) ? origin.origin : value;
  } catch {
    return value;
  }
}

/** One request header's value as it goes to the origin, or null where it goes nowhere. */
function headerToOrigin(name: string, value: string, origin: URL): string | null {
  if (DROP_REQUEST.includes(name)) return null;
  if (name === "origin") return originToOrigin(value, origin);
  if (name === "referer") return refererToOrigin(value, origin);
  return value;
}

/** The request's headers as they go to the origin: a client's credentials gone, Host the origin's, and an Origin or Referer naming the relay made the origin's. */
export function requestHeaders(raw: string[], origin: URL): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    const value = headerToOrigin(name, raw[i + 1], origin);
    if (value === null) continue;
    const had = out[name];
    out[name] = had === undefined ? value : [...[had].flat(), value];
  }
  out.host = origin.host;
  return out;
}

/** The origin's answer's headers as the relay passes them back. */
export function responseHeaders(headers: http.IncomingHttpHeaders, origin: URL): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || DROP_RESPONSE.includes(name)) continue;
    if (name === "location" && typeof value === "string") out[name] = locationForRelay(value, origin);
    else if (name === "set-cookie" && Array.isArray(value)) out[name] = value.map(cookieForRelay);
    else out[name] = value;
  }
  return out;
}

