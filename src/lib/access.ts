import type { RoleScope } from "./domain/jobs";
import { onHub } from "./hub";
import { EVERYTHING, may, type Need, type Sight } from "./sight";
import { sightFrom } from "./sight-header";
export { hasOwnSight, SIGHT_HEADER, sightFrom } from "./sight-header";

/**
 * What a person can reach, on the server (AFK-1039, P3): their {@link Sight}
 * worked out from their roles, carried from the proxy to the route in
 * {@link SIGHT_HEADER}, and the one check every route makes of it.
 *
 * The proxy works the sight out once per request, beside `whoIs`, and checks
 * the route manifest against it (`route-manifest.ts`). A route that lists or
 * reads across products filters what it sends by the same sight
 * (`sightFrom`), so a person reads only the scopes they hold.
 *
 * Only a person on a hub has a sight of their own. A Mac stays one person,
 * Admin at All clients; a machine (a runner, a Mac's agent, a cell) is held
 * by its own gate (`whoIs`, `reach.ts`), not by a person's roles. Both read
 * as {@link EVERYTHING} here, which is what keeps a Mac exactly as it was.
 */

/** A person's sight now, from the store; everything for a Mac's person. */
export async function sightOfPerson(personId: string, hub = onHub()): Promise<Sight> {
  if (!hub) return EVERYTHING;
  const { loadRoleWorld, sightIn } = await import("./roles");
  return sightIn(await loadRoleWorld(hub), personId);
}

/** What a refusal says: what the act needs, at which scope. */
export function needWords(need: Need, where: string): string {
  if (need === "adminAll") return "only an Admin at All clients may do this";
  if (need === "admin") return `only an Admin of ${where} may do this`;
  if (need === "steer") return `only a Member or Admin of ${where} may do this; a Viewer reads`;
  return `you hold no role on ${where}`;
}

/**
 * A route's own check, where only its body says which scope it touches (a
 * new session's product, say): null to go ahead, or the 403 to send.
 */
export function refusal(req: Request, need: Need, scope: RoleScope | null, where = "this"): Response | null {
  const sight = sightFrom(req);
  // A scope nobody can name (a product that isn't there) is the route's own 404 to give.
  if (!scope) return null;
  if (may(sight, need, scope)) return null;
  return Response.json({ error: `afk refused this request: ${needWords(need, where)}.` }, { status: 403 });
}
