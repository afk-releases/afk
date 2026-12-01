import type { ListedTodo } from "./domain/todos";
import { inLine, rowWithPulled, startLane, UPKEEP, type ProductOrder, type RowKey } from "./order";
import type { Orders } from "./order-read";
import { startableNow } from "./start-order";
import { itemOfKey } from "./up-next";
import type { SweepStart, SweepStartAhead, SweepStartItem, SweepStartLane, SweepStartPassed } from "./domain/sweep-starts";
export type { SweepStart, SweepStartAhead, SweepStartItem, SweepStartLane, SweepStartPassed } from "./domain/sweep-starts";

/**
 * Why the ready sweep started what it started (AFK-4458): one record of each
 * fresh Do the sweep starts, written in the tick that starts it, so a day of
 * starts can be held against Plan's order after the order has moved on. A
 * placement keeps only its last move (`roadmap_rows`) and the hub's log goes
 * with its leader, so nothing else says what stood ahead of a start when it
 * was made. A revive, a retry and a person's Start write none: they are not
 * the order's choice.
 *
 * The verdict is worked out as the record is made, from what the tick read:
 * whether the start came from the first item with work able to start, and
 * why not where it didn't. A day's reading is then a query (`startsReading`).
 */

/** What one start is read from: the tick's own reads, and what the tick has done so far. */
export interface SweepStartFacts {
  orders: Orders;
  todo: ListedTodo;
  /** The sweep's list this tick (its candidates), in the order it would take them. */
  list: readonly ListedTodo[];
  /** The todos the tick has already started or revived. */
  started: ReadonlySet<string>;
  /** What the tick tried before this and did not start. */
  passed: readonly SweepStartPassed[];
  /** The lanes of the sweep's starts this tick before this one, by product. */
  tickStarts: readonly { productId: string; lane: SweepStartLane }[];
  now: number;
  release: string | null;
  sessionId?: string | null;
}

/** An item by its key, as the record names it: Up next's card's words, and its place on Plan. */
function itemAt(orders: Orders, order: ProductOrder, key: RowKey): SweepStartItem {
  const card = itemOfKey(orders, order, key);
  const place = order.rows.find((r) => r.key === card.key)?.place ?? null;
  return { key: card.key, kind: card.kind, ref: card.ref, title: card.title, place };
}

/** The record of one sweep start, with its verdict. */
export function sweepStartOf(f: SweepStartFacts): SweepStart {
  const { orders, todo, now } = f;
  const order = orders.byProduct.get(todo.productId)!;
  const lane: SweepStartLane = todo.incidentAt !== null ? "incident" : startLane(order, todo) === "upkeep" ? "upkeep" : "item";
  const item = itemAt(orders, order, order.rowOf.get(todo.id) ?? UPKEEP);
  const pullKey = order.pulled.get(todo.id);
  const pulledBy = pullKey ? itemAt(orders, order, pullKey) : null;

  // Work able to start, as Up next reads it, less what this tick started and the start itself.
  const able = new Set(
    order.sequence
      .filter((t) => t.id !== todo.id && t.incidentAt === null && inLine(t) && !f.started.has(t.id) && startableNow(order, t, now))
      .map((t) => t.id),
  );
  // Above an item's start: the placed items before its own (or the one pulling it). Above upkeep's: every placed item.
  const at = lane === "item" ? (pulledBy?.place ?? item.place ?? Infinity) : Infinity;
  const ahead: SweepStartAhead[] =
    lane === "incident"
      ? []
      : order.rows
          .filter((r) => r.state === "placed" && r.place !== null && r.place < at)
          .flatMap((r) => {
            const refs = rowWithPulled(order, r).filter((t) => able.has(t.id)).map((t) => t.ref);
            return refs.length > 0 ? [{ ...itemAt(orders, order, r.key), refs }] : [];
          });

  const left = f.list.filter((t) => t.id === todo.id || !f.started.has(t.id));
  const place = left.findIndex((t) => t.id === todo.id) + 1;
  const productPlace = left.filter((t) => t.productId === todo.productId).findIndex((t) => t.id === todo.id) + 1;

  // Today's starts on its product as the share counts them (`startedToday`), and the tick's own before this one.
  const today = orders.paces.get(todo.productId)?.starts ?? [];
  const tick = f.tickStarts.filter((s) => s.productId === todo.productId);
  const upkeep = {
    share: order.upkeep.share,
    item: today.filter((l) => l === "roadmap").length + tick.filter((s) => s.lane === "item").length,
    upkeep: today.filter((l) => l === "upkeep").length + tick.filter((s) => s.lane === "upkeep").length,
  };

  const passed = f.passed.map(({ ref, hold, line }) => ({ ref, hold, line }));
  const { first, why } = verdictOf(lane, ahead, productPlace, passed);
  return {
    todoId: todo.id,
    ref: todo.ref,
    productId: todo.productId,
    sessionId: f.sessionId ?? null,
    at: new Date(now).toISOString(),
    release: f.release,
    lane,
    item,
    pulledBy,
    place: place > 0 ? place : left.length + 1,
    productPlace: productPlace > 0 ? productPlace : left.length + 1,
    ahead,
    passed,
    upkeep,
    first,
    why,
  };
}

const itemWords = (a: Pick<SweepStartItem, "kind" | "ref" | "title">) => (a.ref ? `${a.kind} ${a.ref}` : a.title || a.kind);

/**
 * The verdict (AFK-4458): an incident goes first, so it always came first;
 * an item's start came first where no placed item above its own still held
 * work able to start; upkeep's came first where it was its product's head,
 * the share's turn, or where no placed item held work able to start. Where
 * not, `why` names the first item it jumped and what held that item's work,
 * where this tick tried it.
 */
export function verdictOf(
  lane: SweepStartLane,
  ahead: readonly SweepStartAhead[],
  productPlace: number,
  passed: readonly SweepStartPassed[] = [],
): { first: boolean; why: string | null } {
  if (lane === "incident" || ahead.length === 0) return { first: true, why: null };
  if (lane === "upkeep" && productPlace === 1) return { first: true, why: null };
  const top = ahead[0];
  const held = passed.filter((p) => top.refs.includes(p.ref));
  const words = `${itemWords(top)} (place ${top.place}) still held work able to start: ${top.refs.join(", ")}`;
  if (held.length === 0) return { first: false, why: words };
  return { first: false, why: `${words}; this tick held ${held.map((p) => `${p.ref} (${p.hold})`).join(", ")}` };
}

/** One start as a day's reading says it. */
export interface StartReading {
  ref: string;
  at: string;
  lane: SweepStartLane;
  item: string;
  first: boolean;
  why: string | null;
}

/**
 * A reading over a day of starts (AFK-4458): each start, in the order it was
 * made, with whether it came from the first item with work able to start;
 * and each product's starts by lane against its share.
 */
export function startsReading(starts: readonly SweepStart[]): {
  starts: StartReading[];
  notFirst: number;
  products: Record<string, { share: number; item: number; upkeep: number; incident: number }>;
} {
  const sorted = [...starts].sort((a, b) => a.at.localeCompare(b.at) || a.ref.localeCompare(b.ref));
  const products: Record<string, { share: number; item: number; upkeep: number; incident: number }> = {};
  for (const s of sorted) {
    const p = (products[s.productId] ??= { share: s.upkeep.share, item: 0, upkeep: 0, incident: 0 });
    p.share = s.upkeep.share;
    p[s.lane] += 1;
  }
  return {
    starts: sorted.map((s) => ({
      ref: s.ref,
      at: s.at,
      lane: s.lane,
      item: s.lane === "upkeep" ? "upkeep" : itemWords(s.pulledBy ?? s.item),
      first: s.first,
      why: s.why,
    })),
    notFirst: sorted.filter((s) => !s.first).length,
    products,
  };
}
