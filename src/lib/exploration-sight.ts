import type { ExplorationsPayload } from "./domain/activity";
import type { ExplorationPlace } from "./domain/sessions";
import { explorationFor } from "./ref-sight";
import { seesClient, seesProduct, type Sight } from "./sight";

/**
 * The Explorations screen's poll as one person may see it (AFK-1156): the
 * explorations at the places they read, the counts of those places, and
 * the picker's rows cut to the products they read, under their clients.
 * The gate checks only the `product=`/`client=` a read names, and the
 * answer is remembered once for everyone, so every live exploration, the
 * `?session=` one and every place's name are cut here. A page before the
 * latest carries only its rows and its token.
 */
export function explorationsFor(
  payload: Partial<ExplorationsPayload> & Pick<ExplorationsPayload, "sessions">,
  sight: Sight,
): Partial<ExplorationsPayload> & Pick<ExplorationsPayload, "sessions"> {
  const sees = (altitude: string, id: string) =>
    altitude === "client" ? seesClient(sight, id) : altitude === "product" ? seesProduct(sight, id) : false;
  const cut = { ...payload, sessions: payload.sessions.filter((s) => sees(s.where.altitude, s.where.id)).map((s) => explorationFor(s, sight)) };
  const seen = (counts: Record<string, Record<ExplorationPlace, number>>) =>
    Object.fromEntries(
      Object.entries(counts).filter(([key]) => {
        const at = key.indexOf(":");
        return at > 0 && sees(key.slice(0, at), key.slice(at + 1));
      }),
    );
  if (payload.counts) cut.counts = seen(payload.counts);
  if (payload.found) cut.found = seen(payload.found);
  if (payload.unmatched) {
    const kept = new Set(cut.sessions.map((s) => s.id));
    cut.unmatched = payload.unmatched.filter((id) => kept.has(id));
  }
  if (payload.places) {
    cut.places = payload.places
      .map((c) => ({ ...c, products: c.products.filter((p) => seesProduct(sight, p.id)) }))
      .filter((c) => c.products.length > 0 || seesClient(sight, c.id));
  }
  return cut;
}
