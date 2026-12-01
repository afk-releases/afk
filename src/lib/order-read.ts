import { needsForTodos } from "./store/bound/needs";
import { listOpenWork, listProducts } from "./store/bound/products";
import { explorationsAmong, listPlacements, orderEpics, orderItems } from "./store/bound/roadmap";
import type { ListedTodo } from "./domain/todos";
import { isMet } from "./needs";
import { readPaces, type ProductPace } from "./pace-read";
import { remember } from "./read-memo";
import { heldKey, heldTargets, type HeldTarget } from "./range-hold";
import { conditionOf } from "./live-condition";
import { randomUUID } from "node:crypto";
import {
  epicKey,
  journeyKey,
  milestoneKey,
  productOrder,
  rowName,
  startLane,
  type OrderEpic,
  type OrderJourney,
  type ScopedExploration,
  type Placement,
  type ProductOrder,
  type RowKey,
} from "./order";

/**
 * Every live product's order as the store has it now (AFK-1184): the
 * sweep's read, the status bar's and Overview's, and Backlog's bridge. One
 * read of the open work, the placements, the epics and journeys its items
 * are named by, which todos name a journey, each item's done (AFK-3591), the
 * explorations that filed work, and the needs, then `order.ts` derives the
 * rest.
 *
 * A need on another product's work is waiting unless that work is in its
 * own product's order, so the orders are read twice: once for what each
 * holds, and again with the rest of the store's in view.
 */
export interface Orders {
  orders: ProductOrder[];
  byProduct: ReadonlyMap<string, ProductOrder>;
  epics: ReadonlyMap<string, OrderEpic>;
  explorations: ReadonlyMap<string, ScopedExploration>;
  /** The journeys not retired on every live product, by id (AFK-3591). */
  journeys: ReadonlyMap<string, OrderJourney>;
  /** Each open todo's unmet needs, by id. */
  needs: ReadonlyMap<string, ListedTodo[]>;
  /** The open milestones that have held work: a need, met or not (AFK-12521). One with none waits for work. */
  heldWork: ReadonlySet<string>;
  /** The open work every order was read from, by id. */
  todos: ReadonlyMap<string, ListedTodo>;
  /** Each product's pace and what it spent (AFK-1187). */
  paces: ReadonlyMap<string, ProductPace>;
  /** When it was read: the instant its schedule is worked out at, so every reader of one read shares it (AFK-1814). */
  at: number;
  /** Where this is the shared reading (`sharedOrders`), its own key: what its schedule is remembered under. */
  shared?: string;
}

/**
 * Every live product's order, read whole. There is no reading for a few
 * products (AFK-1814): read for a subset, a need placed on another product
 * would read as waiting, and a cell's schedule would leave out its other
 * products. A decider (the sweep, Place, the delivery lead) reads it here,
 * fresh; a nudge's read takes `sharedOrders`.
 */
export async function readOrders(): Promise<Orders> {
  const at = Date.now();
  const products = (await listProducts()).filter((p) => p.status === "active");
  const ids = products.map((p) => p.id);
  const [open, placements] = await Promise.all([listOpenWork(ids), listPlacements(ids)]);
  const [epics, explorations, edges, held, items] = await Promise.all([
    orderEpics([...new Set(open.flatMap((t) => (t.epicId ? [t.epicId] : [])))]),
    explorationsAmong([...new Set(open.flatMap((t) => (t.creatorSessionId ? [t.creatorSessionId] : [])))]),
    needsForTodos(open.map((t) => t.id), open),
    heldTargets(ids),
    orderItems(ids),
  ]);
  const { journeys, journeysOf, doneOf } = itemsOf(items);
  const heldFixes = heldFixesOf(open, held);
  const needs = new Map<string, ListedTodo[]>();
  const heldWork = new Set<string>();
  for (const [id, of] of edges) {
    const unmet = of.needs.filter((n) => !isMet(n));
    if (unmet.length > 0) needs.set(id, unmet);
    if (of.needs.length > 0) heldWork.add(id);
  }
  const placementsOf = new Map<string, Map<RowKey, Placement>>();
  for (const p of placements) {
    let m = placementsOf.get(p.productId);
    if (!m) placementsOf.set(p.productId, (m = new Map()));
    m.set(p.key, p);
  }
  const todosOf = new Map<string, ListedTodo[]>();
  for (const t of open) todosOf.set(t.productId, [...(todosOf.get(t.productId) ?? []), t]);
  const placementsOfProduct = (productId: string) => placementsOf.get(productId) ?? new Map<RowKey, Placement>();
  const paces = await readPaces(products, { epics, placementsOf: placementsOfProduct });
  // As `checksReadiness` in readiness.ts, which this can't import: it reaches the session manager.
  const checks = (p: { rolesOn: readonly string[] }) => p.rolesOn.includes("product_manager") && p.rolesOn.includes("ops_manager");
  const inputOf = (productId: string, upkeepShare: number, checksReadiness: boolean) => {
    // Upkeep's share is of today's starts (AFK-1325).
    const pace = paces.get(productId)!;
    return {
      productId,
      todos: todosOf.get(productId) ?? [],
      epics,
      placements: placementsOfProduct(productId),
      upkeepShare,
      startedToday: pace.starts,
      checksReadiness,
      heldFixes,
      journeysOf,
      done: doneOf(productId),
    };
  };
  // With the needs, so a milestone's closure and what a placed row pulls are in this pass's order too.
  const first = products.map((p) => productOrder({ ...inputOf(p.id, p.upkeepShare, checks(p)), needs }));
  const everywhere = new Set(first.flatMap((o) => [...o.inOrder]));
  const orders = products.map((p) => productOrder({ ...inputOf(p.id, p.upkeepShare, checks(p)), needs, inOrderElsewhere: everywhere }));
  return {
    orders,
    byProduct: new Map(orders.map((o) => [o.productId, o])),
    epics,
    explorations,
    journeys,
    needs,
    heldWork,
    todos: new Map(open.map((t) => [t.id, t])),
    paces,
    at,
  };
}

/**
 * The journeys, which open todos name each, and each item's done, from
 * `orderItems` (AFK-3591), by product.
 */
export function itemsOf(items: Awaited<ReturnType<typeof orderItems>>): {
  journeys: Map<string, OrderJourney>;
  journeysOf: Map<string, string[]>;
  doneOf: (productId: string) => Map<RowKey, number>;
} {
  const journeys = new Map(items.journeys.map((j) => [j.id, { id: j.id, ref: j.ref, title: j.title }]));
  const journeysOf = new Map<string, string[]>();
  for (const n of items.naming) journeysOf.set(n.todoId, [...(journeysOf.get(n.todoId) ?? []), n.journeyId]);
  const done = new Map<string, Map<RowKey, number>>();
  const count = (productId: string, key: RowKey, n: number) => {
    let m = done.get(productId);
    if (!m) done.set(productId, (m = new Map()));
    m.set(key, n);
  };
  for (const j of items.journeyDone) count(j.productId, journeyKey(j.journeyId), j.n);
  for (const e of items.epicDone) count(e.productId, epicKey(e.epicId), e.n);
  for (const m of items.milestoneDone) count(m.productId, milestoneKey(m.milestoneId), m.n);
  return { journeys, journeysOf, doneOf: (productId) => done.get(productId) ?? new Map() };
}

/**
 * How long one shared reading of the orders may stand, at most, while no
 * table it read is written: a start's backoff ending, a schedule surfacing
 * and today's starts move with the clock, not a write. Its bucket in the
 * read memo, as the Inbox's is.
 */
export const ORDERS_KEEP_MS = 10_000;

/**
 * Every live product's order, read once for every read that only draws it
 * (AFK-2752, AFK-1814): Backlog, the pace popover, the Roadmap's rows
 * (`readPlan`, which an unstarted todo's journey reads too), its
 * milestones strip, and the epic and session panes' placings. The first
 * reader works it out, the rest share it, and a later one gets it again
 * while no table it read has been written and the bucket holds. The same
 * object comes back while it stands, with a key of its own (`shared`), so
 * its schedule (`cellSchedules`) is remembered once too. A call the suite is
 * counting reads afresh. The ready sweep and every other read that decides
 * keep `readOrders`, which is never older than its call. What it hands back
 * is shared, so no caller changes it.
 */
export async function sharedOrders(): Promise<Orders> {
  return await remember("orders", async () => ({ ...(await readOrders()), shared: randomUUID() }), { bucketMs: ORDERS_KEEP_MS });
}

/**
 * Each open todo whose delivery wait (a parked Do's, unmet) or delivery
 * await names a held target, to that target's open fixes (AFK-2246): what
 * the order's pull walks beside needs.
 */
export function heldFixesOf(open: readonly ListedTodo[], held: ReadonlyMap<string, HeldTarget>): Map<string, ListedTodo[]> {
  const out = new Map<string, ListedTodo[]>();
  if (held.size === 0) return out;
  const byId = new Map(open.map((t) => [t.id, t]));
  for (const t of open) {
    // Its one live condition (AFK-2556): a parked Do's wait and a Backlog await never stand together.
    const condition = conditionOf(t);
    const target = condition?.wait.kind === "delivery" ? condition.wait.target : null;
    const ids = new Set(target ? (held.get(heldKey(t.productId, target))?.fixes ?? []).map((f) => f.id) : []);
    const fixes = [...ids].flatMap((id) => (id !== t.id && byId.has(id) ? [byId.get(id)!] : []));
    if (fixes.length > 0) out.set(t.id, fixes);
  }
  return out;
}

/** The name of the row a todo is in, as the bridge and the status bar say it. */
export function rowNameOf(orders: Orders, todo: Pick<ListedTodo, "id" | "ref" | "productId">): string {
  const key = orders.byProduct.get(todo.productId)?.rowOf.get(todo.id);
  if (!key) return "";
  if (key === "upkeep") return "Upkeep";
  const row = orders.byProduct.get(todo.productId)!.rows.find((r) => r.key === key);
  return row ? rowName(row, orders, todo.ref) : "";
}

/**
 * The lane a Do's start takes its turn in (AFK-2245), recorded on its
 * session so the pace counts it there for good: an incident's own, the
 * Roadmap's for a todo an item holds or an upkeep todo a placed row pulls,
 * else upkeep's. Null where the todo is in no order, which the pace then
 * reads off its row.
 */
export async function laneAtStart(todo: Pick<ListedTodo, "id" | "productId" | "incidentAt">): Promise<"roadmap" | "upkeep" | "incident" | null> {
  if (todo.incidentAt) return "incident";
  return startLane((await readOrders()).byProduct.get(todo.productId), todo);
}
