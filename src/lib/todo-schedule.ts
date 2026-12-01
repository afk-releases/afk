import { isAwaiting } from "./awaits";
import { productStartsOf } from "./order-starts";
import type { Todo } from "./domain/todos";
import { isIced } from "./icebox";
import { projectOrder } from "./order-horizon";
import { sharedOrders } from "./order-read";
import { isScheduled } from "./scheduled";

/**
 * When the schedule has an open todo starting and ending (AFK-3406), as a
 * person reads it: its start, and the end of its bar on Plan.
 * Both from the reading those pages take (`sharedOrders`), never a fresh
 * projection, so an agent and the person beside it see the same dates.
 */
export interface TodoSchedule {
  /** When it starts at the product's pace; null where the pace never reaches it, or a person holds it. */
  startsAt: string | null;
  /** When its bar ends; null where it has no start. */
  endsAt: string | null;
  /** Whether it is what the sweep starts next on its product. */
  next: boolean;
}

/** What a todo's own row says of whether it can be in its product's order at all, read with no statement. */
type Gate = Pick<Todo, "state" | "onActivityAt" | "hold" | "icedAt" | "surfacesOn" | "awaits">;

/**
 * Whether a todo might have dates: open, not on Activity, not an ask or a
 * trust todo, and not iced, scheduled for a later day or waiting, each of
 * which keeps it out of the order. Only such a todo pays for the reading.
 */
export function mayHaveDates(todo: Gate): boolean {
  return todo.state === "open" && todo.onActivityAt === null && todo.hold === null && !isIced(todo) && !isScheduled(todo) && !isAwaiting(todo);
}

/**
 * An open todo's dates, or null for a todo outside its product's order: closed,
 * already on Activity, waiting, iced, not placed, or on a product with no
 * order. The reading is every product's: a cell's schedule shares its slots
 * across the products it serves, so one todo's dates can't be worked out from
 * its own product's order alone (AFK-1814).
 */
export async function todoSchedule(todo: Pick<Todo, "ref" | "productId"> & Gate): Promise<TodoSchedule | null> {
  if (!mayHaveDates(todo)) return null;
  const orders = await sharedOrders();
  const order = orders.byProduct.get(todo.productId);
  if (!order) return null;
  const view = await productStartsOf(order, orders);
  if (!(todo.ref in view.starts) && !view.order.includes(todo.ref)) return null;
  const startsAt = view.starts[todo.ref] ?? null;
  const bar = startsAt ? (await projectOrder(order, orders))?.projection.todos[todo.ref] : undefined;
  return { startsAt, endsAt: bar?.endsAt ?? null, next: view.next === todo.ref };
}
