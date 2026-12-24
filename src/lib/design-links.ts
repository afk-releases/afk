import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DESIGN_LINKS_KEY } from "./repo-path.ts";

/**
 * How a design is reached (AFK-845): signed path tokens, never cookies, and
 * the two origins that have to know about each other.
 *
 * **A token** names one design version and an expiry, and optionally the
 * share it was minted for, and is signed with a key of afk's own. The board
 * mints one for a signed-in viewer as it renders a design's page; the share
 * page mints one for its share. It goes in the path (`/d/<token>/<file>`), so
 * a board's relative links carry it with nothing in the page doing anything.
 * A token minted for a share is honoured only while the share is live, which
 * the origin checks at every request, so a revoke closes every frame's next
 * load at once.
 *
 * **The origins.** The board puts a design's frames on the design origin; the
 * design origin names the board in `frame-ancestors` and sends a stray top
 * -level visit back to it. On the M5 both are the tailnet host, the board on
 * 443 and designs on 8443 (Tailscale Serve); on this Mac's loopback, the
 * board's port and the design listener's. `AFK_DESIGN_ORIGIN` and
 * `AFK_BOARD_ORIGIN` name them outright where neither guess holds (the hub,
 * AFK-810), each a comma-separated list where the hub answers at a second
 * name too (AFK-8628), paired by place.
 */

/** How long a viewer's token lasts: long enough to read a design, short enough not to matter if it leaks. */
export const VIEW_TOKEN_MS = 4 * 60 * 60_000;

/** The HTTPS port a Tailscale Serve mapping in front of the design listener answers on. */
export const TAILNET_DESIGN_PORT = 8443;

const g = globalThis as unknown as { __afkDesignKey?: Buffer };

/**
 * The key, made on first use under this afk's own home, so the integration
 * tier's links are never the real board's: the one {@link loadDesignKey}
 * kept, or, in a process that never loaded it, read or made here.
 */
function key(): Buffer {
  if (g.__afkDesignKey) return g.__afkDesignKey;
  const file = DESIGN_LINKS_KEY;
  if (!existsSync(/*turbopackIgnore: true*/ file)) {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      writeFileSync(file, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
    } catch (e) {
      // Another process made it first: read theirs.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  g.__afkDesignKey = Buffer.from(readFileSync(/*turbopackIgnore: true*/ file, "utf8").trim(), "base64url");
  return g.__afkDesignKey;
}

/**
 * Read the key, made where missing, through `node:fs/promises` and keep it:
 * a server does before it leads, since a hub's home is the replicas' shared
 * volume, whose first calls at a new leader can wait seconds (AFK-15076).
 */
export async function loadDesignKey(): Promise<void> {
  if (g.__afkDesignKey) return;
  const file = DESIGN_LINKS_KEY;
  let text = await readFile(/*turbopackIgnore: true*/ file, "utf8").catch(noneWhereMissing);
  if (text === null) {
    await mkdir(path.dirname(file), { recursive: true });
    // Another process made it first: read theirs.
    await writeFile(file, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" }).catch(keptWhereThere);
    text = await readFile(/*turbopackIgnore: true*/ file, "utf8");
  }
  g.__afkDesignKey ??= Buffer.from(text.trim(), "base64url");
}

/** null for a file not there, and any other failure thrown on. */
function noneWhereMissing(e: NodeJS.ErrnoException): null {
  if (e.code === "ENOENT") return null;
  throw e;
}

/** Nothing for a file another writer made first (`wx`), and any other failure thrown on. */
function keptWhereThere(e: NodeJS.ErrnoException): void {
  if (e.code !== "EEXIST") throw e;
}

/**
 * Hold a key in memory instead of under afk's home: for a process that has
 * no home of afk's and signs only links it serves itself, the runner in a
 * pod drawing a design's stills (AFK-962).
 */
export function useDesignKey(k: Buffer): void {
  g.__afkDesignKey = k;
}

function sign(what: string): string {
  return createHmac("sha256", key()).update(`design:${what}`).digest("base64url");
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface DesignGrant {
  designId: string;
  version: number;
  /** Epoch milliseconds. */
  expires: number;
  /** The share it was minted for, whose liveness the origin checks too. */
  shareId?: string;
}

/** `<design>.<version>.<expiry>.<share or nothing>.<signature>`, every part path-safe. */
export function mintDesignToken(grant: DesignGrant): string {
  const body = `${grant.designId}.${grant.version}.${grant.expires.toString(36)}.${grant.shareId ?? ""}`;
  return `${body}.${sign(body)}`;
}

/** What a token grants, or null where it is not afk's or has expired. */
export function readDesignToken(token: string, now = Date.now()): DesignGrant | null {
  const parts = token.split(".");
  if (parts.length !== 5) return null;
  const [designId, v, e, shareId, sig] = parts;
  if (!same(sig, sign(`${designId}.${v}.${e}.${shareId}`))) return null;
  const version = Number(v);
  const expires = parseInt(e, 36);
  if (!Number.isInteger(version) || version < 1 || !Number.isFinite(expires) || expires <= now) return null;
  return { designId, version, expires, ...(shareId ? { shareId } : {}) };
}

/** A header's value, whichever way a framework hands it over. */
type HeaderBag = { get(name: string): string | null } | Record<string, string | string[] | undefined>;

function header(h: HeaderBag, name: string): string | null {
  if (typeof (h as { get?: unknown }).get === "function") return (h as { get(n: string): string | null }).get(name);
  const v = (h as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
}

/** The hostname a request was addressed to, port dropped. */
export function hostnameOf(h: HeaderBag): string {
  const host = (header(h, "x-forwarded-host") ?? header(h, "host") ?? "127.0.0.1").split(",")[0].trim();
  if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1);
  return host.replace(/:\d+$/, "");
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The origins a variable names, a comma-separated list, each without a trailing slash. */
function toldOrigins(name: "AFK_BOARD_ORIGIN" | "AFK_DESIGN_ORIGIN"): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).hostname;
  } catch {
    return null;
  }
}

/**
 * Which pair of the told origins a request came by (AFK-8628): the place in
 * either list whose host it was addressed to, so a board page at one name
 * reaches designs at that name, and a design there names that board. The
 * first pair where it matches neither.
 */
function pairOf(h: HeaderBag): number {
  const host = hostnameOf(h);
  for (const list of [toldOrigins("AFK_BOARD_ORIGIN"), toldOrigins("AFK_DESIGN_ORIGIN")]) {
    const i = list.findIndex((o) => hostOf(o) === host);
    if (i >= 0) return i;
  }
  return 0;
}

/** Reached through Tailscale Serve, or anything else that is not this Mac's loopback. */
function overTailnet(h: HeaderBag): boolean {
  if (header(h, "tailscale-user-login")) return true;
  if ((header(h, "x-forwarded-proto") ?? "").startsWith("https")) return true;
  return !LOOPBACK.has(hostnameOf(h));
}

/**
 * The design origin as the browser that asked for this board page can reach
 * it: the tailnet host's 8443 through Serve, or the listener's own port on
 * loopback. Null where the listener is not up yet.
 */
export function designOriginFor(h: HeaderBag, listenerPort: number | null): string | null {
  const told = toldOrigins("AFK_DESIGN_ORIGIN");
  if (told.length) return told[pairOf(h)] ?? told[0];
  const host = hostnameOf(h);
  if (overTailnet(h)) return `https://${host}:${TAILNET_DESIGN_PORT}`;
  return listenerPort === null ? null : `http://${host}:${listenerPort}`;
}

/**
 * The board, as the design origin names it: the origin a 303 sends a stray
 * visit back to, and every origin that may frame a design. On loopback both
 * spellings of this Mac, since a board on 127.0.0.1 and one on localhost are
 * different origins.
 */
export function boardOriginsFor(h: HeaderBag, boardPort: number | null): { home: string; ancestors: string[] } {
  const told = toldOrigins("AFK_BOARD_ORIGIN");
  if (told.length) return { home: told[pairOf(h)] ?? told[0], ancestors: told };
  const host = hostnameOf(h);
  if (overTailnet(h)) return { home: `https://${host}`, ancestors: [`https://${host}`] };
  const port = boardPort ?? 2350;
  return {
    home: `http://${host}:${port}`,
    ancestors: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
  };
}
