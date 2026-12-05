import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { APPIUM_BODY_MAX, ASK_TICK_BODY_MAX, JOIN_BODY_MAX, MACHINE_BODY_MAX, PROXY_BODY_MAX, RUNNER_EVENTS_MAX, RUNNER_MCP_MAX } from "./capped-body";
import { TRANSCRIPT_MAX_BYTES } from "./cells/transcripts";
import { RECORDING_MAX_BYTES } from "./recording-bundle";
import { DOOR_HEADER } from "./sign-in";

/**
 * The machine routes' body caps, held on the board's own server before Next
 * sees a request (AFK-8119, Security standard, The fence › Routes).
 *
 * Next copies every body through the sign-in gate (`proxy.ts`) before any
 * route runs, and waits for the whole of it, up to next.config.ts's
 * `proxyClientMaxBodySize` ({@link PROXY_BODY_MAX}), even for a request the
 * gate refuses. The door caps the machines' small routes in Envoy, but a
 * runner's events, MCP uploads and transcript, a cell's recording and
 * Appium stay unbuffered there, since buffering would hold a stream. So
 * here, for each of those, a body past the route's own cap is refused:
 *
 * - a declared `content-length` past it is answered 413 and never handed to
 *   Next, so none of it is held;
 * - otherwise the bytes are counted as Next reads them, and past the cap
 *   the answer is 413, Next is handed an error, so it lets go of the at
 *   most `cap` bytes it copied, and the rest is dropped as it arrives.
 *
 * Every other machine path, and anything that came in by the machines'
 * door, takes {@link MACHINE_BODY_MAX}; the join door {@link JOIN_BODY_MAX};
 * afk's git remote keeps the proxy's own cap, which a push needs. A
 * person's request is left to the proxy's cap, but for an ask's tick and
 * its send-back, which carry what a command printed and are held to
 * {@link ASK_TICK_BODY_MAX} here ({@link PERSON_CAPS}, AFK-10868, AFK-10869).
 *
 * The hook is one patch of `http.Server`'s `emit`, made once, which acts
 * only for the server on `PORT`, as route timings' does (`route-timings.ts`).
 * A request held to its cap goes on through `beforeNext` where the boot
 * names one, which answers runners' outbox posts without Next (AFK-13190).
 */

/** What takes a request before Next, once its cap holds: true where it took it, else what `next` returned. */
export type BeforeNext = (req: IncomingMessage, res: ServerResponse, next: () => boolean) => boolean;

type Cap = { method: string | null; path: RegExp; cap: number };

/** The streamed machine routes, each with its own cap. */
export const STREAMED_CAPS: readonly Cap[] = [
  { method: "POST", path: /^\/api\/runner\/[^/]+\/events$/, cap: RUNNER_EVENTS_MAX },
  { method: "POST", path: /^\/api\/runner\/[^/]+\/mcp\/[^/]+$/, cap: RUNNER_MCP_MAX },
  { method: "PUT", path: /^\/api\/runner\/[^/]+\/transcript$/, cap: TRANSCRIPT_MAX_BYTES },
  { method: "POST", path: /^\/api\/cells\/agent\/recording\/[^/]+$/, cap: RECORDING_MAX_BYTES },
  { method: null, path: /^\/api\/macs\/jobs\/[^/]+\/appium(\/.*)?$/, cap: APPIUM_BODY_MAX },
];

/** The routes a person calls that are held to a cap of their own here, before Next copies the body. */
export const PERSON_CAPS: readonly Cap[] = [
  { method: "POST", path: /^\/api\/todos\/[^/]+\/tick$/, cap: ASK_TICK_BODY_MAX },
  { method: "POST", path: /^\/api\/todos\/[^/]+\/send-back$/, cap: ASK_TICK_BODY_MAX },
];

/** Paths only a runner, a cell or a Mac calls: past the streamed ones, each body is a small one. */
const MACHINE_PATH = /^\/api\/(runner|cells\/agent|macs\/agent|macs\/jobs)(\/|$)/;

/** The path as Next routes it: no query, percent-decoded, without doubled or trailing slashes. */
export function pathOf(url: string): string {
  let p = url.split("?")[0];
  try {
    p = decodeURIComponent(p);
  } catch {
    // Left as sent: Next answers a path it can't decode 400.
  }
  p = p.replace(/\/{2,}/g, "/");
  return p.length > 1 ? p.replace(/\/$/, "") : p;
}

/** The most a body may be, for a request with this method, URL and door; null where only the proxy's cap applies. */
export function bodyCapOf(method: string, url: string, door?: string | null): number | null {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return null;
  const p = pathOf(url);
  if (p === "/git" || p.startsWith("/git/")) return PROXY_BODY_MAX;
  for (const c of [...STREAMED_CAPS, ...PERSON_CAPS]) if ((c.method === null || c.method === m) && c.path.test(p)) return c.cap;
  if (door === "join") return JOIN_BODY_MAX;
  if (MACHINE_PATH.test(p) || door === "machines") return MACHINE_BODY_MAX;
  return null;
}

/** The 413 a body past its cap is answered with, as `bodyTooLarge` in capped-body.ts words it. */
function refuse(res: ServerResponse, cap: number): void {
  if (res.headersSent || res.writableEnded) return;
  // `most` for a caller that reads the cap, as a runner does its transcript's (AFK-8988).
  const body = JSON.stringify({ error: `a body here is at most ${cap} bytes`, most: cap });
  res.writeHead(413, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/** How long a refused request may go on sending, dropped, once its 413 has gone, before its connection is closed. */
export const CUT_LINGER_MS = 30_000;

/**
 * Hold one request to its cap: true where it was refused outright and must
 * not reach Next; false where it goes on, its bytes counted as they're read.
 *
 * Neither refusal closes the connection while the caller is still sending:
 * a close with its body unread resets the connection, and the caller would
 * lose the 413 it needs to send less (AFK-8117). Node reads and drops the
 * rest of a declared body, and the rest of a cut one is dropped here, each
 * for {@link CUT_LINGER_MS} at most. A caller that said `connection: close`
 * has its connection closed once the 413 has gone, as Node always does.
 */
export function holdToCap(req: IncomingMessage, res: ServerResponse, cap: number, lingerMs = CUT_LINGER_MS): boolean {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > cap) {
    lingerThenClose(req, lingerMs);
    refuse(res, cap);
    return true;
  }
  let seen = 0;
  let cut = false;
  const emit = req.emit;
  req.emit = function (this: IncomingMessage, event: string | symbol, ...args: unknown[]): boolean {
    if (cut && (event === "data" || event === "end")) return false;
    if (event === "data") {
      seen += (args[0] as Buffer).length;
      if (seen > cap) {
        cut = true;
        refuse(res, cap);
        // Whatever holds the copy so far gives it up now, rather than
        // waiting on an end it would never be handed.
        if (req.listenerCount("error") > 0) emit.call(this, "error", new Error(`the body ran past its cap of ${cap} bytes`));
        lingerThenClose(req, lingerMs);
        return false;
      }
    }
    return emit.call(this, event, ...args);
  } as typeof req.emit;
  return false;
}

/** A refused request's connection, closed once it has gone on sending for `lingerMs`. */
function lingerThenClose(req: IncomingMessage, lingerMs: number): void {
  const linger = setTimeout(() => req.destroy(), lingerMs);
  linger.unref();
  req.once("close", () => clearTimeout(linger));
}

/** The port the board answers on, as Next's standalone server takes it. */
function boardPort(): number {
  return Number(process.env.PORT || 3000);
}

const g = globalThis as unknown as { __afkBodyCaps?: boolean };

/** Hook the board's server, once per process. */
export function startBodyCaps(beforeNext: BeforeNext = (_req, _res, next) => next()): void {
  if (g.__afkBodyCaps) return;
  g.__afkBodyCaps = true;
  const emit = http.Server.prototype.emit as (this: http.Server, event: string | symbol, ...args: unknown[]) => boolean;
  const boards = new WeakMap<http.Server, boolean>();
  const isBoard = (server: http.Server): boolean => {
    let known = boards.get(server);
    if (known === undefined) {
      const address = server.address();
      known = typeof address === "object" && address !== null && address.port === boardPort();
      if (address) boards.set(server, known);
    }
    return known;
  };
  http.Server.prototype.emit = function (this: http.Server, event: string | symbol, ...args: unknown[]): boolean {
    if (event !== "request" || !isBoard(this)) return emit.call(this, event, ...args);
    const [req, res] = args as [IncomingMessage, ServerResponse];
    const door = req.headers[DOOR_HEADER];
    const cap = bodyCapOf(req.method ?? "GET", req.url ?? "/", typeof door === "string" ? door : null);
    if (cap !== null && holdToCap(req, res, cap)) return true;
    return beforeNext(req, res, () => emit.call(this, event, ...args));
  } as typeof http.Server.prototype.emit;
}
