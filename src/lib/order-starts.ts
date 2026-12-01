import type { ListedTodo } from "./domain/todos";
import { inLine, rowWithPulled, upkeepLane, type ProductOrder } from "./order";
import { startableNow } from "./start-order";
import type { Orders } from "./order-read";
import { projectOrder } from "./order-horizon";

/**
 * The order's starts (AFK-1186, P6 of epic AFK-1179's plan), as a todo's
 * schedule (`todo-schedule.ts`) reads them: each product's order spelled
 * out todo by todo, with when each starts at the product's pace (AFK-1187's
 * `projectOrder`). Backlog read more of it, its horizons and what sat outside
 * the order, until Up next on Activity retired the page (AFK-3593) and
 * AFK-3901 its API. Read only: nothing here writes.
 *
 * The order shown is the sweep's (`ProductOrder.sequence`), but for one
 * thing: a todo a person stopped or reopened keeps its place, marked held,
 * though the sweep and the projection skip it until a person starts it.
 */

/** Whether a todo is in line but for a person's stop: held, keeping its place. */
function inLineOrHeld(t: ListedTodo): boolean {
  return inLine(t.stoppedAt === null ? t : { ...t, stoppedAt: null });
}

/**
 * The order as it is shown: the sweep's own sequence (AFK-1325), so
 * what is listed first is what the sweep starts next, with incidents
 * and waiting work aside and each stopped todo kept just ahead of the next
 * todo of its own lane.
 */
export function shownOrder(order: ProductOrder): ListedTodo[] {
  // Waiting work sits apart (decision 37), though the sweep's list carries it and checks its needs at the start.
  const lane = (todos: ListedTodo[]) => todos.filter((t) => t.incidentAt === null && inLineOrHeld(t) && !order.waiting.has(t.id));
  const lanes = [
    lane([...order.rows.filter((r) => r.state === "placed").flatMap((r) => rowWithPulled(order, r))]),
    lane(upkeepLane(order)),
  ];
  const laneOf = new Map(lanes.flatMap((l, i) => l.map((t, at) => [t.id, { i, at }] as const)));
  const next = lanes.map(() => 0);
  const out: ListedTodo[] = [];
  // Every held todo of a lane up to `until`, in its lane's order.
  const heldUpTo = (i: number, until: number) => {
    for (; next[i] < until; next[i]++) if (lanes[i][next[i]].stoppedAt !== null) out.push(lanes[i][next[i]]);
  };
  for (const t of order.sequence) {
    const at = laneOf.get(t.id);
    if (!at) continue;
    heldUpTo(at.i, at.at);
    out.push(t);
    next[at.i] = Math.max(next[at.i], at.at + 1);
  }
  lanes.forEach((l, i) => heldUpTo(i, l.length));
  return out;
}

/**
 * The shown order sorted by when each starts, so the horizons fall between
 * rows: a todo the pace schedules by its start, a held one just behind the
 * todo before it, whether or not that one has a start (AFK-2956), and what
 * the pace never reaches after, in the order's own order. Stable, so equal
 * starts keep the order's.
 */
export function byStart(todos: readonly ListedTodo[], starts: Readonly<Record<string, string | null>>): ListedTodo[] {
  let last = -Infinity;
  const keyed = todos.map((t, i) => {
    const at = starts[t.ref];
    const key = t.stoppedAt !== null ? last : at ? Date.parse(at) : Infinity;
    if (t.stoppedAt === null) last = key;
    return { t, i, key };
  });
  keyed.sort((a, b) => a.key - b.key || a.i - b.i);
  return keyed.map((k) => k.t);
}

/**
 * What a todo's schedule reads of one product's order (`todo-schedule.ts`):
 * what the sweep starts next, the order by when each starts, and each start.
 */
export interface ProductStarts {
  /** What the sweep starts next, or null with nothing to start. */
  next: string | null;
  /** The order, by when each starts: placed rows' todos with upkeep's interleaved, held ones kept in place. */
  order: string[];
  /** When each in the order starts at the pace; null for a held one, or one the pace never reaches. */
  starts: Record<string, string | null>;
}

/** One product's starts, at now and at its pace. */
export async function productStartsOf(order: ProductOrder, orders: Orders, now: number = orders.at): Promise<ProductStarts> {
  const shown = shownOrder(order);
  const starts: Record<string, string | null> = {};
  // At the product's own pace (AFK-1187): the one chosen, else last week's rate; London's day, as the sweep's stop.
  const read = await projectOrder(order, orders, now);
  if (read) {
    for (const t of shown) {
      const p = read.projection.todos[t.ref];
      starts[t.ref] = t.stoppedAt === null && p ? p.startsAt : null;
    }
  }
  // What the sweep starts next (AFK-1421): never a todo its needs still hold, nor one backing off a failed start (AFK-548).
  const next = order.sequence.find((t) => startableNow(order, t, now));
  return { next: next?.ref ?? null, order: byStart(shown, starts).map((t) => t.ref), starts };
}
