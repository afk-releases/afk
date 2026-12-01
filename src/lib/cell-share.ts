/**
 * How a full cell's Dos are shared between the clients it serves (AFK-1188),
 * pure so that both the ready sweep (`capacity.ts`) and the projection
 * (AFK-1445) take a free slot the same way.
 */

/** Whole numbers 0–10, 1 where none is set (AFK-1188). */
export const DEFAULT_WEIGHT = 1;
export const MAX_WEIGHT = 10;

/**
 * Of the clients with work to start, the one whose turn it is in a cell:
 * the lowest live Dos over weight once this one starts (`(live + 1) /
 * weight`), so a heavier client takes the tie it would otherwise lose to
 * the order, and the split converges on the weights. A weight of 0 counts
 * as no share at all, so it is picked only where nobody with a share has
 * work. Remaining ties go to whichever client's work comes first in the
 * order given. Pure.
 */
export function pickByShare<T>(
  waiting: readonly T[],
  clientOf: (item: T) => string,
  live: ReadonlyMap<string, number>,
  weights: ReadonlyMap<string, number>,
): T | null {
  let best: T | null = null;
  let bestRatio = Number.POSITIVE_INFINITY;
  for (const item of waiting) {
    const client = clientOf(item);
    const weight = weights.get(client) ?? DEFAULT_WEIGHT;
    const ratio = weight > 0 ? ((live.get(client) ?? 0) + 1) / weight : Number.POSITIVE_INFINITY;
    if (best === null || ratio < bestRatio) {
      best = item;
      bestRatio = ratio;
    }
  }
  return best;
}

/**
 * `pickByShare` taken again and again from one list (AFK-3255): the same
 * pick each time, item for item, as `pickByShare` over what is left, but
 * read off each client's next item rather than the whole list, so a loop
 * that passes over many held items costs the clients, not the list, a
 * pick. `take` hands back the pick and drops it from what is left; `live`
 * is read at each take, so a start counted there moves the next.
 */
export function shareQueue<T>(
  waiting: readonly T[],
  clientOf: (item: T) => string,
  weights: ReadonlyMap<string, number>,
): { readonly size: number; take(live: ReadonlyMap<string, number>): T | null } {
  // Each client's items in the order given, with where each stood in it.
  const queues = new Map<string, { items: { item: T; at: number }[]; head: number }>();
  for (const [at, item] of waiting.entries()) {
    const client = clientOf(item);
    let q = queues.get(client);
    if (!q) queues.set(client, (q = { items: [], head: 0 }));
    q.items.push({ item, at });
  }
  let size = waiting.length;
  return {
    get size() {
      return size;
    },
    take(live) {
      let best: { items: { item: T; at: number }[]; head: number } | null = null;
      let bestRatio = Number.POSITIVE_INFINITY;
      for (const [client, q] of queues) {
        if (q.head >= q.items.length) continue;
        const weight = weights.get(client) ?? DEFAULT_WEIGHT;
        const ratio = weight > 0 ? ((live.get(client) ?? 0) + 1) / weight : Number.POSITIVE_INFINITY;
        // A tie goes to whichever client's next item comes first, as `pickByShare` meets it first.
        if (best === null || ratio < bestRatio || (ratio === bestRatio && q.items[q.head].at < best.items[best.head].at)) {
          best = q;
          bestRatio = ratio;
        }
      }
      if (!best) return null;
      size -= 1;
      return best.items[best.head++].item;
    },
  };
}
