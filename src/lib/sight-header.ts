import { EVERYTHING, type Sight } from "./sight";
import { PERSON_HEADER, personIdOf } from "./sign-in";

/**
 * The sight a request carries from the proxy to the route (AFK-1039), read
 * off its headers: below `access.ts`, whose lazy read of the role world
 * (`sightOfPerson`) reaches the roles, so a reader of the header alone, such
 * as the read memo, loads none of them (AFK-6495).
 */

/** The proxy's sight for this request, as JSON; absent for everything (a Mac, a machine, a test). */
export const SIGHT_HEADER = "x-afk-sight";

/** Header-like, as `whoIs` takes it, so a route, a page's `headers()` and the websocket's upgrade all read it. */
type HeaderLike = { get(name: string): string | null };

/** The sight the proxy carried; {@link EVERYTHING} where it carried none. */
export function sightFrom(headers: HeaderLike | Request): Sight {
  const h = headers instanceof Request ? headers.headers : headers;
  const raw = h.get(SIGHT_HEADER);
  if (!raw) return EVERYTHING;
  try {
    const parsed = JSON.parse(raw) as Sight;
    // The clients where they hold Guest (AFK-14304), which reach nothing and only cut what is addressed to them.
    const guest = Array.isArray(parsed.guest) ? parsed.guest.filter((id): id is string => typeof id === "string") : [];
    return { all: parsed.all ?? null, clients: parsed.clients ?? {}, products: parsed.products ?? {}, ...(guest.length ? { guest } : {}) };
  } catch {
    // The proxy wrote it, so this is never a person's own; read nothing rather than everything.
    return { all: null, clients: {}, products: {} };
  }
}

/** Whether the proxy named a person with a sight of their own: a person on a hub. */
export function hasOwnSight(headers: HeaderLike | Request): boolean {
  const h = headers instanceof Request ? headers.headers : headers;
  return Boolean(h.get(SIGHT_HEADER)) && Boolean(personIdOf(h.get(PERSON_HEADER)));
}
