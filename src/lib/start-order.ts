import { listProducts, todosByIds } from "./store/bound/products";
import type { ListedTodo } from "./domain/todos";
import { acrossProducts, type ProductOrder } from "./order";
import type { Orders } from "./order-read";
import { moneySharesOf } from "./pace-read";
import { startBackingOff } from "./start-failure";

/**
 * Live Dos by the product they are on. A live Do's todo is on Activity and
 * so out of every order, but still open work the orders were read from;
 * one a Do closed while it finishes is read from the store, every such
 * todo in one statement.
 */
export async function liveDosByProduct(orders: Orders, liveDos: readonly { todoId: string }[]): Promise<Map<string, number>> {
  const missing = liveDos.filter((d) => !orders.todos.has(d.todoId)).map((d) => d.todoId);
  const read = missing.length > 0 ? await todosByIds(missing) : new Map<string, ListedTodo>();
  const byProduct = new Map<string, number>();
  for (const { todoId } of liveDos) {
    const productId = (orders.todos.get(todoId) ?? read.get(todoId))?.productId;
    if (!productId) continue;
    byProduct.set(productId, (byProduct.get(productId) ?? 0) + 1);
  }
  return byProduct;
}

/**
 * Everything queued, in the order the sweep would take it (AFK-1187,
 * AFK-1325): incidents first, oldest mark first, then each product's head
 * in turn, products taken against each other in money, a client's spend
 * today on its account for its weight, then a product's for its pace. The
 * one decider of the sweep's list across products: the sweep starts from
 * it, and Backlog's *Starts next* lists it (AFK-1814).
 */
export async function startOrder(orders: Orders, liveByProduct: ReadonlyMap<string, number>): Promise<ListedTodo[]> {
  const clientIds = new Map((await listProducts()).map((p) => [p.id, p.clientId]));
  const money = await moneySharesOf(
    orders.orders.map((o) => ({ id: o.productId, clientId: clientIds.get(o.productId) ?? "" })),
    orders.paces,
  );
  return acrossProducts(orders.orders, liveByProduct, money);
}

/**
 * Whether the sweep could start this todo of its order now, but for a slot:
 * not held by an unmet need or its readiness check (`blocked`), not waiting,
 * and not backing off a failed start (AFK-548). The one decider of "next":
 * Up next and its tile and hover card (AFK-3593), the order's `next` and a
 * milestone's standing all read it.
 */
export function startableNow(order: Pick<ProductOrder, "blocked" | "waiting">, t: ListedTodo, now: number): boolean {
  return !order.blocked.has(t.id) && !order.waiting.has(t.id) && !startBackingOff(t, now);
}
