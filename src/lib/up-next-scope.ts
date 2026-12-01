import type { UpNext, UpNextCard } from "./domain/route-contracts";

/*
 * Up next at a scope (AFK-3593): the page's cut of what `/api/activity`
 * sends, with no store behind it, so the browser and the server cut alike.
 */

/** How many cards beyond the slots Up next shows: what starts once the running work frees them. */
export const UP_NEXT_BEYOND_SLOTS = 2;

/** A product's cell as a scope's size reads it: its name and its slots. */
export type CellSize = Pick<UpNext["cells"][string], "name" | "slots">;

/**
 * How many cards a scope shows (decided with AFK-3553, 30 Oct 2026): the
 * slots of every distinct cell its products run in, summed, plus two. `null`
 * is All, every product.
 */
export function upNextSize(cells: Record<string, CellSize>, productIds: readonly string[] | null): number {
  const mine = Object.entries(cells).filter(([id]) => productIds === null || productIds.includes(id));
  const slots = new Map(mine.map(([, c]) => [c.name, c.slots]));
  return [...slots.values()].reduce((n, s) => n + s, 0) + UP_NEXT_BEYOND_SLOTS;
}

/** Up next at a scope: the across list cut to its products, then to its size. */
export function upNextAt(upNext: UpNext, productIds: readonly string[] | null): UpNextCard[] {
  const mine = upNext.cards.filter((c) => productIds === null || productIds.includes(c.product.id));
  return mine.slice(0, upNextSize(upNext.cells, productIds));
}


/** Up next's length at a scope (Overview's tile, decided with AFK-3553): what could start there, at most its size. */
export function upNextCount(counts: { startable: Record<string, number>; cells: Record<string, CellSize> }, productIds: readonly string[] | null): number {
  const startable = Object.entries(counts.startable)
    .filter(([id]) => productIds === null || productIds.includes(id))
    .reduce((n, [, c]) => n + c, 0);
  return Math.min(startable, upNextSize(counts.cells, productIds));
}
