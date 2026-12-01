import { listProductNames, todosByIds } from "./store/bound/products";
import { holdsOfFixes, rangeHolds } from "./store/bound/range-reviews";
import type { ListedTodo, TargetHold, TodoNeed } from "./domain/todos";

/**
 * What a failed release Verify's fixes hold (AFK-2246, B2 of AFK-2237's plan).
 * A fail files a fix todo per finding (`range-review.ts`) and writes no edge,
 * so this reads the hold instead: a target is held by the open fix todos of
 * its newest failed review, while no later review of it has passed. Queued,
 * running and lapsed reviews are set aside, as `coveringReview` sets lapsed
 * ones aside, so a new evaluation's queued review doesn't end the hold while
 * the delivery is still held, and a pass ends it by itself.
 *
 * Every reader that follows a wait to what holds it follows a delivery wait,
 * or a delivery await, on a held target on to its open fixes through here:
 * a fix todo's pane today (`todoNeedsFor`), and the order's pull, Activity's
 * chain and the stuck check's walk as each lands.
 */

/** One held target and its open fixes, in its findings' order. */
export interface HeldTarget {
  productId: string;
  target: string;
  /** The failed review whose fixes hold it. */
  reviewId: string;
  fixes: { id: string; ref: string; title: string }[];
}

/** The key `heldTargets` files a target under. */
export const heldKey = (productId: string, target: string) => `${productId}\u0000${target}`;

/** Each held target of these products, every product's where none are named, in one statement. */
export async function heldTargets(productIds: string[] | null = null): Promise<Map<string, HeldTarget>> {
  const out = new Map<string, HeldTarget>();
  for (const row of await rangeHolds(productIds)) {
    const key = heldKey(row.product_id, row.target);
    let held = out.get(key);
    if (!held) out.set(key, (held = { productId: row.product_id, target: row.target, reviewId: row.review_id, fixes: [] }));
    held.fixes.push({ id: row.todo_id, ref: row.ref, title: row.title });
  }
  return out;
}

/**
 * The targets each of these todos holds as an open fix, with the open todos
 * waiting on each, keyed by todo id: a fix todo's *Needed by*. One statement,
 * and one more for the waiting todos only where any wait. A todo holding
 * nothing is absent.
 */
export async function fixHoldsFor(todos: ListedTodo[], asNeed: (t: ListedTodo) => TodoNeed): Promise<Map<string, TargetHold[]>> {
  const out = new Map<string, TargetHold[]>();
  const rows = await holdsOfFixes(todos.filter((t) => t.state === "open").map((t) => t.id));
  if (rows.length === 0) return out;
  const known = new Map(todos.map((t) => [t.id, t]));
  const missing = [...new Set(rows.flatMap((r) => (r.waiting_id && !known.has(r.waiting_id) ? [r.waiting_id] : [])))];
  const found = missing.length ? await todosByIds(missing) : new Map<string, ListedTodo>();
  const names = await listProductNames();
  const slugs = new Map(names.map((p) => [p.id, p.slug]));
  for (const r of rows) {
    let holds = out.get(r.fix_id);
    if (!holds) out.set(r.fix_id, (holds = []));
    let hold = holds.find((h) => h.target === r.target);
    if (!hold) holds.push((hold = { target: r.target, productId: r.product_id, productSlug: slugs.get(r.product_id) ?? "", reviewId: r.review_id, waiting: [] }));
    const waiting = r.waiting_id ? (known.get(r.waiting_id) ?? found.get(r.waiting_id)) : undefined;
    if (waiting) hold.waiting.push(asNeed(waiting));
  }
  return out;
}
