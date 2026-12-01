import { randomBytes, timingSafeEqual } from "node:crypto";
import { isLoopbackAddress, nearestHop } from "./sign-in";

/**
 * Who a server's own warm-up is at its gate (AFK-4636). Before a hub's door
 * is pointed at a server, and before a single server answers anyone, the
 * server asks itself for the routes people open first (`warm-up.ts`), so
 * the first person meets it warm. Those requests have to pass the gate as
 * a person's would, and on a hub nothing but the door's verified ID token
 * does. So each process holds a key of its own:
 *
 * - **Made in memory at boot,** 32 random bytes, and never written, logged
 *   or sent anywhere but in the process's own requests to its own loopback
 *   address. A restarted process has another; nothing outside it can know it.
 * - **Admitted only as asked:** by GET, to one of {@link WARM_ROUTES} exactly,
 *   from loopback (the nearest hop, as `sign-in.ts` reads it), compared in
 *   constant time. A request carrying the header that fails any of these is
 *   refused outright rather than gated as anyone else.
 * - **A Viewer at All clients,** a machine and never a person: it reads the
 *   pages it warms and its answers are thrown away. It reaches no other
 *   route, no write and no git.
 */

/** The header a warm-up request carries its key in. */
export const WARM_UP_HEADER = "x-afk-warm-up";

/** Who a warm-up is, as the proxy tells the route. */
export const WARM_UP_PERSON = "warm-up";

/**
 * The routes people open first, which a server warms before anyone meets it:
 * the chrome every page fetches (the status bar, the Inbox), then the pages
 * people land on. The only routes the warm-up key reaches.
 */
export const WARM_ROUTES: readonly string[] = ["/api/status", "/api/inbox", "/", "/activity", "/inbox", "/plan"];

const g = globalThis as unknown as { __afkWarmUpKey?: string };

/** This process's warm-up key, made on first use. Called only by the warm-up itself, in this process. */
export function warmUpKey(): string {
  g.__afkWarmUpKey ??= randomBytes(32).toString("hex");
  return g.__afkWarmUpKey;
}

/** The request as the gate reads it. */
export interface WarmUpAsk {
  method: string;
  path: string;
  headers: { get(name: string): string | null };
}

/**
 * Whether a request is this process's warm-up: `none` where it carries no
 * warm-up key, `warm-up` where it is admitted, or why it is refused.
 */
export function warmUpVerdict(ask: WarmUpAsk): { kind: "none" } | { kind: "warm-up" } | { kind: "refused"; reason: string } {
  const given = ask.headers.get(WARM_UP_HEADER);
  if (given === null) return { kind: "none" };
  const refused = (reason: string) => ({ kind: "refused" as const, reason });
  const key = g.__afkWarmUpKey;
  if (!key || !sameKey(given, key)) return refused("its warm-up key is not this server's");
  if (ask.method !== "GET") return refused("a warm-up only reads");
  if (!WARM_ROUTES.includes(ask.path)) return refused("a warm-up reaches only the routes it warms");
  const hop = nearestHop(ask.headers.get("x-forwarded-for"), null);
  if (!hop || !isLoopbackAddress(hop)) return refused("a warm-up comes only from this server's own loopback");
  return { kind: "warm-up" };
}

function sameKey(given: string, key: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}
