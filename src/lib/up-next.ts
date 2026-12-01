import { listedTodosByIds, listProductNames } from "./store/bound/products";
import type { UpNext, UpNextCard, UpNextItem } from "./domain/route-contracts";
import type { ListedTodo } from "./domain/todos";
import { inLine, UPKEEP, type ProductOrder } from "./order";
import { ORDERS_KEEP_MS, sharedOrders, type Orders } from "./order-read";
import { activeCellSlots, cellSchedules, cellSlotsOf, cellSlotsOfProducts, type ProductSchedule } from "./order-horizon";
import { scheduleOf } from "./schedule-failed";
import { remember } from "./read-memo";
import { liveDosByProduct, startableNow, startOrder } from "./start-order";
import { UP_NEXT_BEYOND_SLOTS, upNextSize, type CellSize } from "./up-next-scope";
import { todoPinHold } from "./account-holds";
import { readPools, type PoolWorld } from "./pool-read";

/**
 * Up next (AFK-3593, P3 of AFK-3553's plan): the head of the order, as
 * Activity's first column draws it. Read from the kept order read
 * (AFK-1814), never from the on-Activity mark: a card here has never
 * started, so `columnFor` and the session region don't apply to it.
 *
 * At a product the column holds its cell's slots plus two; above one, the
 * slots of every cell the scope's products run in, summed, plus two, in the
 * sweep's one list across products (`acrossProducts`). The scopes are the
 * page's, so the wire carries each product's head up to the most any scope
 * can show, and each product's cell, and the page cuts (`upNextAt`, in `up-next-scope.ts`).
 */


/** The item a todo starts with (AFK-3591): its row's mark and name, or upkeep. */
export function itemOf(orders: Orders, order: ProductOrder, t: ListedTodo): UpNextItem {
  return itemOfKey(orders, order, order.rowOf.get(t.id) ?? UPKEEP);
}

/** An item by its row's key, as Up next's card wears it: what a sweep start's record names (AFK-4458). */
export function itemOfKey(orders: Orders, order: Pick<ProductOrder, "rows">, key: string): UpNextItem {
  const row = key === UPKEEP ? null : order.rows.find((r) => r.key === key);
  if (!row) return { key: UPKEEP, kind: "upkeep", ref: null, title: "Upkeep", epic: null };
  if (row.kind === "epic") {
    const epic = row.epicId ? orders.epics.get(row.epicId) : undefined;
    return {
      key,
      kind: "epic",
      ref: epic?.ref ?? null,
      title: epic?.title ?? "An epic",
      epic: epic ? { ref: epic.ref, label: epic.label, colour: epic.colour, title: epic.title, productId: epic.productId } : null,
    };
  }
  if (row.kind === "journey") {
    const journey = row.journeyId ? orders.journeys.get(row.journeyId) : undefined;
    return { key, kind: "journey", ref: journey?.ref ?? null, title: journey?.title ?? "A journey", epic: null };
  }
  const own = row.todoId ? orders.todos.get(row.todoId) : undefined;
  return { key, kind: row.kind, ref: own?.ref ?? null, title: own?.title ?? (row.kind === "milestone" ? "A milestone" : "A todo"), epic: null };
}

/** A product's cell, as Up next sizes its column by: its name, its slots and how many of them live Dos hold. */
function cellsOf(
  schedules: ReadonlyMap<string, ProductSchedule>,
  liveByProduct: ReadonlyMap<string, number>,
): Record<string, UpNext["cells"][string]> {
  const inUse = new Map<string, number>();
  for (const [productId, s] of schedules) {
    if (!s.cell) continue;
    inUse.set(s.cell.name, (inUse.get(s.cell.name) ?? 0) + (liveByProduct.get(productId) ?? 0));
  }
  const out: Record<string, UpNext["cells"][string]> = {};
  for (const [productId, s] of schedules) {
    if (!s.cell) continue;
    out[productId] = {
      name: s.cell.name,
      slots: s.cell.slots ?? 0,
      inUse: inUse.get(s.cell.name) ?? 0,
      hold: s.projection.poolHold ? { untilAt: s.projection.poolHold.untilAt, clause: s.projection.poolHold.clause } : null,
    };
  }
  return out;
}

/**
 * Up next across every product, as the sweep would take it: its one list
 * (`startOrder`), what it can't start yet left out, each product's head cut
 * at the most any scope shows. `liveDos` are the live Dos holding a slot, as
 * the sweep counts them.
 */
export async function upNextOf(
  orders: Orders,
  liveDos: readonly { todoId: string }[],
  now: number = orders.at,
  given?: ReadonlyMap<string, ProductSchedule>,
): Promise<UpNext> {
  const liveByProduct = await liveDosByProduct(orders, liveDos);
  const [across, schedules, names] = await Promise.all([startOrder(orders, liveByProduct), given ?? cellSchedules(orders, now), listProductNames()]);
  const cells = cellsOf(schedules, liveByProduct);
  // The most any scope shows: All's, every cell's slots summed, plus two.
  const most = upNextSize(cells, null);
  const name = new Map(names.map((p) => [p.id, p.name]));
  const taken = new Map<string, number>();
  const cards: UpNextCard[] = [];
  // The pools are read only where a card is pinned to an account (AFK-7264), whose stop is that card's own.
  let pools: Promise<PoolWorld> | undefined;
  for (const t of across) {
    const order = orders.byProduct.get(t.productId);
    if (!order || !startableNow(order, t, now)) continue;
    const n = taken.get(t.productId) ?? 0;
    if (n >= most) continue;
    taken.set(t.productId, n + 1);
    const pinHeld = t.accountId ? await todoPinHold({ ...t, accountId: t.accountId }, undefined, await (pools ??= readPools(now))) : null;
    cards.push({
      todo: { id: t.id, ref: t.ref, title: t.title, kind: t.kind, productId: t.productId, incident: t.incident },
      product: { id: t.productId, name: name.get(t.productId) ?? "" },
      item: itemOf(orders, order, t),
      // A card of a product whose cell's schedule failed throws that failure, so Up next says it can't be read (AFK-8864).
      startsAt: scheduleOf(schedules, t.productId)?.projection.todos[t.ref]?.startsAt ?? null,
      ...(pinHeld ? { pinHeld } : {}),
    });
  }
  return { cards: await stillUp(cards), cells };
}

/**
 * The cards whose todos still stand where the orders read them (AFK-5094):
 * nothing about the todo itself keeps it from starting (`inLine`), from one
 * fresh read of the cards' own rows. The orders may be the kept schedule's, a
 * refresh behind, so a Start, a stop, an ice, a close, a day or a wait made
 * since shows in the next answer, and a card's title is as it reads now. A
 * move that reaches Up next only through another todo, a need closing,
 * waits for the next reading.
 */
async function stillUp(cards: UpNextCard[]): Promise<UpNextCard[]> {
  if (cards.length === 0) return cards;
  const rows = await listedTodosByIds(cards.map((c) => c.todo.id));
  return cards.flatMap((c) => {
    const t = rows.get(c.todo.id);
    if (!t || !inLine(t)) return [];
    return [{ ...c, todo: { ...c.todo, title: t.title } }];
  });
}

/**
 * The refs in their own product's Up next (AFK-3593): what the hover card
 * reads *Up next* for. A product's own sequence, startable, cut at its
 * cell's slots plus two, which is the across list cut to that product.
 */
export async function upNextRefsOf(orders: Orders, productId: string, now: number = orders.at): Promise<Set<string>> {
  const order = orders.byProduct.get(productId);
  if (!order) return new Set();
  // Its cell's count alone, as the schedule reads it, with no schedule worked out (AFK-3312).
  const size = ((await cellSlotsOf(productId, now)) ?? 0) + UP_NEXT_BEYOND_SLOTS;
  return new Set(order.sequence.filter((t) => startableNow(order, t, now)).slice(0, size).map((t) => t.ref));
}

/**
 * How many each product could start now but for a slot, and each product's
 * cell (AFK-3593): what Overview's *Up next* tile counts at a scope, the
 * column's own length, without the across list (`upNextCount`). Each cell's
 * count is read as the schedule reads it, with no schedule worked out
 * (AFK-7152).
 */
export async function upNextCountsOf(orders: Orders, now: number = orders.at): Promise<UpNextCounts> {
  return countsOf(orders, sizesOf(await cellSlotsOfProducts(orders.orders.map((o) => o.productId), now)), now);
}

/**
 * `upNextCountsOf` over the orders every nudge's read shares (AFK-1814), as
 * Overview reads it: the cells read beside the orders rather than after
 * them (AFK-7740), for every active product, as the orders are, and kept
 * for every nudge's read within the orders' bucket.
 */
export async function sharedUpNextCounts(): Promise<UpNextCounts> {
  const now = Date.now();
  // Keyed by its bucket's start, so the memo's log places the look that worked it out within the bucket.
  const bucket = Math.floor(now / ORDERS_KEEP_MS) * ORDERS_KEEP_MS;
  const [orders, cells] = await Promise.all([
    sharedOrders(),
    remember(`up next cells ${bucket}`, async () => sizesOf(await activeCellSlots(now)), { bucketMs: ORDERS_KEEP_MS }),
  ]);
  return countsOf(orders, cells, orders.at);
}

function countsOf(orders: Orders, cells: Record<string, CellSize>, now: number): UpNextCounts {
  const startableBy: Record<string, number> = {};
  for (const order of orders.orders) startableBy[order.productId] = order.sequence.filter((t) => startableNow(order, t, now)).length;
  return { startable: startableBy, cells };
}

/** Each product's cell, by its name and count, as Up next sizes its column by. */
function sizesOf(slots: ReadonlyMap<string, { name: string; slots: number | null }>): Record<string, CellSize> {
  const out: Record<string, CellSize> = {};
  for (const [productId, cell] of slots) out[productId] = { name: cell.name, slots: cell.slots ?? 0 };
  return out;
}

/** What `upNextCountsOf` reads. */
export interface UpNextCounts {
  startable: Record<string, number>;
  cells: Record<string, CellSize>;
}
