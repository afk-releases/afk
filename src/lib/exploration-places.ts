import type { PageScope } from "./scope";

/**
 * Which places' explorations are on show (AFK-323), as the switcher's scope
 * says (AFK-829): product ids, and client ids for the explorations a client
 * runs at its own altitude. Empty in both is All.
 */
export interface ExplorationPlaces {
  products: string[];
  clients: string[];
}

/** A scope's places: a client's own explorations and its live products', or one product's. */
export function scopePlaces(scope: PageScope): ExplorationPlaces {
  const s = scope.scope;
  if (s.kind === "all") return { products: [], clients: [] };
  if (s.kind === "product") return { products: [s.id], clients: [] };
  return { products: scope.productIds ?? [], clients: [s.id] };
}

/** Whether a row's place is on show. */
export function matchesPlace(
  where: { id: string; altitude: "product" | "client" },
  value: ExplorationPlaces,
): boolean {
  if (value.products.length === 0 && value.clients.length === 0) return true;
  return where.altitude === "client"
    ? value.clients.includes(where.id)
    : value.products.includes(where.id);
}
