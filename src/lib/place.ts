import { getDeferredQuestion } from "./store/bound/deferred-questions";
import { getEpic, setEpicMilestone } from "./store/bound/epics";
import { getJourney } from "./store/bound/journeys";
import { addTodoNeeds, needsOf } from "./store/bound/needs";
import { clearStartFailure, getTodo } from "./store/bound/products";
import { markRowMovedBack, placeRow, setRowIced, setUpkeepPosition, unplaceRow } from "./store/bound/roadmap";
import { getSession, sessionEventAt } from "./store/bound/sessions";
import { bySessionOr, type ListedTodo, type TodoActor } from "./domain/todos";
import { epicKey, isMilestone, itemKeyOfTodo, journeyKey, milestoneKey, parseRowKey, rowName, todoKey, UPKEEP, type ItemSpot, type OrderRow, type RowIdentity, type RowKey, type RowMove, type RowSpot } from "./order";

export type { ItemSpot } from "./order";
import { readOrders, type Orders } from "./order-read";
import { readyClosure, readyClosures, readySelfBlock, type ReadyBlock, type ReadyClosure } from "./ready";
import { may, type Sight } from "./sight";
import { liveTodoIds } from "./todo-maps";

/**
 * Place, as a person presses it on Backlog (AFK-1184, the bridge until P5's
 * Roadmap page; the product manager places epics instead, `placeEpic`):
 * put the todo's row in its product's hand order — or, for upkeep, the
 * todo in upkeep's order — and the rows of the needs it brings along just
 * ahead of it, each on its own product. Refused where the todo itself can't
 * be in the order. A need that waits on a person's decision, or on the day
 * set for it, is left as it is, and the placed work waits on it (AFK-12885;
 * AFK-12976).
 */
export interface PlaceResult {
  /** The refs whose rows (or upkeep places) this press put in the order, the root first. */
  placed: string[];
  /** The refs whose rows were in the order already and moved where `at` said. */
  moved: string[];
  /** The needs left as they are, each with its word, oldest filed first. */
  waiting: WaitingNeed[];
}

/**
 * A need a placing left as it is because it waits on a person's decision,
 * or on the day set for it (AFK-12885; AFK-12976): the placed work waits on it. `productId` lets an answer cut
 * it for a reader who can't see that product (AFK-1131).
 */
export interface WaitingNeed {
  ref: string;
  productId: string;
  why: ReadyBlock;
}

/** The needs in these closures that take a decision, once each, oldest filed first as the closures list them. */
function waitingIn(closures: Iterable<ReadyClosure>): WaitingNeed[] {
  const out = new Map<string, WaitingNeed>();
  for (const c of closures) for (const b of c.blockedBy) out.set(b.todo.id, { ref: b.todo.ref, productId: b.todo.productId, why: b.why });
  return [...out.values()];
}

/** A tool's answer's field naming the needs left waiting, `AFK-1 (parked)`, or nothing where none was. */
export function waitingField(waiting: readonly WaitingNeed[]): { waitingOnADecision?: string[] } {
  return waiting.length > 0 ? { waitingOnADecision: waiting.map((w) => `${w.ref} (${w.why})`) } : {};
}

/** Why nothing was placed: the words a route or a tool answers with. */
export class PlaceRefused extends Error {}

const PRODUCT_MANAGER: RowMove = { by: "product_manager" };

async function placeOne(
  actor: TodoActor | null,
  orders: Orders,
  todo: ListedTodo,
  spot: RowSpot,
  move: boolean,
  by: RowMove | null = { by: "person" },
): Promise<"placed" | "moved" | null> {
  const order = orders.byProduct.get(todo.productId);
  const key = order?.rowOf.get(todo.id);
  if (!order || !key) return null;
  if (key === UPKEEP) {
    const was = todo.upkeepPosition !== null;
    if (was && !move) return null;
    await setUpkeepPosition(actor, todo.id, spot === "front" ? "front" : "end");
    return was ? "moved" : "placed";
  }
  const was = order.rows.find((r) => r.key === key)?.state === "placed";
  if (was && !move) return null;
  await placeRow(actor, todo.productId, key, spot, by);
  return was ? "moved" : "placed";
}

/**
 * Place the todo's row, with its needs' rows ahead of it. `withRefs`, where
 * given, is the needs the caller was shown it would bring: a press whose
 * reading moved under it is refused rather than placing something unseen.
 * `at: "front"` puts it at the head of its product's order instead of the
 * end, and its needs ahead of that. A row already in the order keeps its
 * place, unless `move` sends it to `at` — always so at the front.
 */
export async function placeTodo(
  actor: TodoActor | null,
  todo: ListedTodo,
  { withRefs, at = "end", move = false }: { withRefs?: string[]; at?: "end" | "front"; move?: boolean } = {},
): Promise<PlaceResult> {
  const self = readySelfBlock(todo);
  if (self) throw new PlaceRefused(`${todo.ref} can't be placed: ${self}`);
  // Every product's order: a need may be on another product, placed there.
  const orders = await readOrders();
  const inOrder = new Set(orders.orders.flatMap((o) => [...o.inOrder]));
  // A need its Do is working is on Activity and live, not parked, as the pane reads it (AFK-2776).
  const closure = await readyClosure(todo.id, await liveTodoIds(), inOrder);
  // A need that takes a decision refuses nothing: it is left as it is, and the todo waits on it (AFK-12885).
  if (withRefs && [...closure.marks.map((m) => m.ref)].sort().join(",") !== [...withRefs].sort().join(",")) {
    throw new PlaceRefused("the needs that come with it have changed");
  }
  const placed: string[] = [];
  const moved: string[] = [];
  // The root at the front first, then its needs ahead of it; at the end,
  // the needs first, so they land ahead of it.
  const sequence = at === "front" ? [todo, ...[...closure.marks].reverse()] : [...closure.marks, todo];
  const done = new Set<RowKey>();
  for (const t of sequence) {
    const listed = orders.todos.get(t.id) ?? t;
    const key = `${t.productId} ${orders.byProduct.get(t.productId)?.rowOf.get(t.id) ?? ""}`;
    if (done.has(key) && !key.endsWith(UPKEEP)) continue;
    done.add(key);
    // Only the root moves: a need already in the order is ahead of it, or
    // being placed at the front now, wherever it is.
    const moving = t.id === todo.id ? move || at === "front" : at === "front";
    const did = await placeOne(actor, orders, listed, at, moving);
    if (did === "placed") placed.push(t.ref);
    if (did === "moved") moved.push(t.ref);
  }
  // A placing changes the facts a failed start's backoff was counting
  // (AFK-548), as the Ready mark's press did.
  await clearStartFailure(todo.id);
  // The root first: what was pressed, then what it brought.
  return { placed: placed.sort((a, b) => Number(b === todo.ref) - Number(a === todo.ref)), moved, waiting: waitingIn([closure]) };
}

/**
 * Who a write that brings needs along is by (AFK-1375): a person, the
 * product manager, or null for any other session, so the product manager's
 * moved-back rule reads its placings as nobody's hand. `reaches` says which
 * products' rows it may place: a session its own product's, a person the
 * products they may steer.
 */
export interface BringBy {
  by: RowMove | null;
  /** Who writes, as the todos' history records it (AFK-3142). */
  actor: TodoActor | null;
  reaches: (productId: string) => boolean;
}

/** A person's write: recorded as theirs, reaching the products they may steer (AFK-1039). */
export function bringByPerson(sight: Sight, actor: TodoActor | null): BringBy {
  return { by: { by: "person" }, actor, reaches: (productId) => may(sight, "steer", { kind: "product", id: productId }) };
}

/**
 * A session's write: the product manager's is recorded as its own, any
 * other's as nobody's, since an agent never poses as a person. It reaches
 * its own product only (ADR 0012), or, with none of its own, the product of
 * the todo it wrote.
 */
export async function bringBySession(
  sessionId: string | null | undefined,
  ownProductId: string | undefined,
  writtenProductId: string,
): Promise<BringBy> {
  const session = sessionId ? await getSession(sessionId) : null;
  const own = ownProductId ?? writtenProductId;
  return { by: session?.job === "product_manager" ? PRODUCT_MANAGER : null, actor: bySessionOr(sessionId), reaches: (productId) => productId === own };
}

/**
 * Bring these todos' outside needs into the order (AFK-1375), after a write
 * that may have left one of them in the order needing an open todo outside
 * it: a need added, an epic joined, an incident marked, a held row placed.
 * The rule is that a todo in the order never has an open need outside it
 * that a Place would bring, so each `mark` of its closure is placed as
 * Place places it: a need's row on the same product just ahead of the
 * dependent's row where that row is placed, otherwise at the end; an
 * upkeep need at the end of upkeep's order; a need on another product at
 * the end of its own. An upkeep need of a placed row's todo is no mark: the
 * row pulls it (AFK-2245), so it is in the order already and keeps no upkeep
 * place it didn't have. It lands ahead of the row that needs it, so it moves
 * no row back and asks no why.
 *
 * Nothing refuses: a need that takes a decision is left where it is, and
 * the todo reads stalled on it. A todo not in the order brings nothing,
 * and nor does a need on a product the writer can't reach. Returns the
 * refs whose rows (or upkeep places) it put in the order.
 */
export async function bringNeedsAlong(todoIds: string[], { by, actor, reaches }: BringBy): Promise<string[]> {
  if (todoIds.length === 0) return [];
  const orders = await readOrders();
  const inOrder = new Set(orders.orders.flatMap((o) => [...o.inOrder]));
  const roots = [...new Set(todoIds)].filter((id) => inOrder.has(id));
  if (roots.length === 0) return [];
  const closures = await readyClosures(roots, await liveTodoIds(), inOrder, [...orders.todos.values()]);
  const brought: string[] = [];
  const done = new Set<string>();
  for (const rootId of roots) {
    const root = orders.todos.get(rootId);
    const marks = closures.get(rootId)?.marks ?? [];
    if (!root || marks.length === 0) continue;
    const order = orders.byProduct.get(root.productId);
    const rootKey = order?.rowOf.get(rootId);
    const rootPlaced = !!rootKey && rootKey !== UPKEEP && order!.rows.find((r) => r.key === rootKey)?.state === "placed";
    let any = false;
    // Oldest filed first, each just ahead of the dependent, so they stand in that order ahead of it.
    for (const m of marks) {
      if (!reaches(m.productId)) continue;
      const listed = orders.todos.get(m.id) ?? m;
      const key = orders.byProduct.get(m.productId)?.rowOf.get(m.id);
      if (!key) continue;
      const id = `${m.productId} ${key}`;
      if (done.has(id) && key !== UPKEEP) continue;
      done.add(id);
      const spot: RowSpot = m.productId === root.productId && rootPlaced ? { before: rootKey! } : "end";
      if (await placeOne(actor, orders, listed, spot, false, by)) {
        brought.push(m.ref);
        any = true;
      }
    }
    if (any) await clearStartFailure(rootId);
  }
  return brought;
}

/** Take the todo's row out of the order, back to *Not placed yet* — or the todo out of upkeep's order. */
export async function unplaceTodo(by: TodoActor | null, todo: ListedTodo): Promise<void> {
  const orders = await readOrders();
  const key = orders.byProduct.get(todo.productId)?.rowOf.get(todo.id);
  if (!key) return;
  if (key === UPKEEP) await setUpkeepPosition(by, todo.id, null);
  else await unplaceRow(by, todo.productId, key);
}

/** Ice the todo's row, or thaw it. Upkeep is no row: a todo there is iced on its own. */
export async function iceRowOf(by: TodoActor | null, todo: ListedTodo, on: boolean): Promise<void> {
  const orders = await readOrders();
  const key = orders.byProduct.get(todo.productId)?.rowOf.get(todo.id);
  if (!key || key === UPKEEP) throw new PlaceRefused(`${todo.ref} is in upkeep, which has no row to ice — ice the todo itself`);
  await setRowIced(by, todo.productId, key, on);
}

/** Where the product manager puts an epic's row: the end, the front, just ahead of another epic, or out of the order. */
export type EpicSpot = "end" | "front" | { before: string } | "out";

export interface PlaceEpicResult {
  /** It was held, and is placed now. */
  placed: boolean;
  /** It was placed, and moved. */
  moved: boolean;
  /** The move put it later in the order, or out of it. */
  back: boolean;
  /** The refs whose rows (or upkeep places) came along as needs, ahead of it. */
  needs: string[];
  /** The needs left as they are, which its work waits on (AFK-12885). */
  waiting: WaitingNeed[];
  /** The keys of rows a person moved last that it landed ahead of, moving them back. */
  pushed: RowKey[];
}

/**
 * The product manager's placing (AFK-1190, P10 of epic AFK-1179's plan):
 * an epic's row on this product's Roadmap, the epic homed here or on
 * another product with members here. Its members' needs' rows come along
 * just ahead of it, as Place's do, and a need that waits on a person's
 * decision or on its day is left as it is, the epic's work waiting on it. A move that puts a placed epic later, or out to *Not placed
 * yet*, is moving it back, and is refused without `why`; the row keeps the
 * why until anyone moves it again. So is landing ahead of a row a person
 * moved last, which moves that row back: it keeps the why too. Icing stays a person's alone.
 */
export async function placeEpic(
  by: TodoActor | null,
  productId: string,
  epicId: string,
  spot: EpicSpot,
  why?: string | null,
): Promise<PlaceEpicResult> {
  return await placeByManager(by, productId, epicKey(epicId), spot, why);
}

/**
 * The product manager's placing of a milestone's row (AFK-12521), as it
 * places an epic's. Refused where the milestone has never held work, no
 * need at all, met or not: placed empty, its own Do would start at once on
 * nothing built. One whose work has all closed done has held work, and
 * placing it starts its final act.
 */
export async function placeMilestone(
  by: TodoActor | null,
  productId: string,
  milestoneId: string,
  spot: EpicSpot,
  why?: string | null,
): Promise<PlaceEpicResult> {
  if (spot !== "out" && (await needsOf(milestoneId)).needs.length === 0) {
    throw new PlaceRefused("it has never held work, so placed it would start its own Do on nothing built: put its epics into it first");
  }
  return await placeByManager(by, productId, milestoneKey(milestoneId), spot, why);
}

/**
 * The product manager's *Into a milestone* (AFK-12521): the epic's open
 * todos on this product become the milestone's needs, added by the
 * session, and the milestone holds the epic, as a person's press does.
 */
export async function epicIntoMilestone(by: TodoActor | null, productId: string, epicId: string, milestoneId: string): Promise<PlaceItemResult> {
  return await placeItem(productId, epicKey(epicId), { milestone: milestoneId }, { move: PRODUCT_MANAGER, actor: by });
}

/**
 * The product manager's placing of a lone todo an exploration filed, as an
 * item of its own (AFK-10210): where its product manager is on, an
 * exploration no longer places what it files, so the product manager places
 * it as it places an epic. Every other lone todo is upkeep's, or a person's.
 */
export async function placeLoneTodo(
  by: TodoActor | null,
  productId: string,
  todoId: string,
  spot: EpicSpot,
  why?: string | null,
): Promise<PlaceEpicResult> {
  return await placeByManager(by, productId, todoKey(todoId), spot, why);
}

async function placeByManager(
  by: TodoActor | null,
  productId: string,
  key: RowKey,
  spot: EpicSpot,
  why?: string | null,
): Promise<PlaceEpicResult> {
  const orders = await readOrders();
  const order = orders.byProduct.get(productId);
  const row = order?.rows.find((r) => r.key === key) ?? heldTodoRow(orders, productId, key);
  if (!order || !row) throw new PlaceRefused("it has no open work on this product, so there is no item of it in this Plan to place");
  if (row.state === "iced") throw new PlaceRefused("the user iced it — thawing it is theirs");
  const placedKeys = order.rows.filter((r) => r.state === "placed").map((r) => r.key);
  const was = placedKeys.indexOf(key);
  const reason = why?.trim() || null;

  if (spot === "out") {
    if (row.state !== "placed") throw new PlaceRefused("it is not in the order, so there is nothing to take out");
    if (!reason) throw new PlaceRefused("taking an epic out of the order moves it back, so say why");
    await unplaceRow(by, productId, key, { by: "product_manager", why: reason });
    return { placed: false, moved: true, back: true, needs: [], waiting: [], pushed: [] };
  }

  const target: RowSpot = spot === "end" || spot === "front" ? spot : { before: spot.before };
  if (typeof target === "object") {
    if (target.before === key) throw new PlaceRefused("an item can't go ahead of itself");
    if (!placedKeys.includes(target.before)) throw new PlaceRefused("before names an epic that isn't in this product's order");
  }
  // Where it lands among the rows already placed, itself left out.
  const others = placedKeys.filter((k) => k !== key);
  const lands = target === "end" ? others.length : target === "front" ? 0 : others.indexOf(target.before);
  if (was !== -1 && lands === was) return { placed: false, moved: false, back: false, needs: [], waiting: [], pushed: [] };
  const back = was !== -1 && lands > was;
  if (back && !reason) throw new PlaceRefused("that puts it later in the order than it was, which moves it back, so say why");
  // Landing ahead of a row a person moved last moves that row back too
  // (settled with AFK-1123): the rows it lands ahead of that were ahead of it.
  // A row an exploration placed was placed on a person's answer, so is theirs too (AFK-3594).
  const lastBy = new Map(order.rows.map((r) => [r.key, r.moved?.by ?? null]));
  const pushed = others
    .slice(lands)
    .filter((k) => (was === -1 || placedKeys.indexOf(k) < was) && (lastBy.get(k) === "person" || lastBy.get(k) === "exploration"));
  if (pushed.length > 0 && !reason) {
    const names = pushed.map((k) => order.rows.find((r) => r.key === k)!).map((r) => rowName(r, orders));
    throw new PlaceRefused(
      `that lands it ahead of ${names.join(", ")}, which the user put where ${pushed.length === 1 ? "it is" : "they are"}, and moves ${pushed.length === 1 ? "it" : "them"} back, so say why`,
    );
  }

  const self = { by: "product_manager" as const, why: back ? reason : null };
  const { needs, waiting } = await placeWithNeeds(by, orders, productId, key, row.todos, target, self, PRODUCT_MANAGER);
  // The person's rows it moved back keep the why, as a row it moved itself does.
  for (const k of pushed) await markRowMovedBack(productId, k, reason!);
  return { placed: was === -1, moved: was !== -1, back, needs, waiting, pushed };
}

/**
 * Put a row at `target`, with the rows of its todos' needs outside the order
 * just ahead of it (AFK-1190's placing, shared with `placeItem` since
 * AFK-3594). A need that waits on a person's decision or on its day is left
 * as it is, and
 * the row's work waits on it (AFK-12885). The row is recorded as `self`'s
 * move and each need's as `needBy`'s. Returns the refs whose rows (or
 * upkeep places) came along, and the needs left waiting.
 */
async function placeWithNeeds(
  by: TodoActor | null,
  orders: Orders,
  productId: string,
  key: RowKey,
  rowTodos: readonly ListedTodo[],
  target: RowSpot,
  self: RowMove,
  needBy: RowMove,
): Promise<{ needs: string[]; waiting: WaitingNeed[] }> {
  const inOrder = new Set([...orders.orders.flatMap((o) => [...o.inOrder]), ...rowTodos.map((t) => t.id)]);
  const closures = await readyClosures(rowTodos.map((t) => t.id), await liveTodoIds(), inOrder, [...orders.todos.values()]);
  const marks = new Map<string, ListedTodo>();
  for (const c of closures.values()) for (const m of c.marks) marks.set(m.id, m);
  const needs: string[] = [];
  const done = new Set<string>([`${productId} ${key}`]);
  const placeNeed = async (t: ListedTodo) => {
    const listed = orders.todos.get(t.id) ?? t;
    const needKey = orders.byProduct.get(t.productId)?.rowOf.get(t.id);
    if (!needKey) return;
    const id = `${t.productId} ${needKey}`;
    if (done.has(id) && needKey !== UPKEEP) return;
    done.add(id);
    // A need on another product goes at the end of its own order: no order reaches into another's.
    const did = await placeOne(by, orders, listed, t.productId === productId ? target : "end", false, needBy);
    if (did) needs.push(t.ref);
  };
  if (target === "front") {
    // The row to the front, then each need to the front ahead of it, the last first.
    await placeRow(by, productId, key, "front", self);
    for (const t of [...marks.values()].reverse()) await placeNeed(t);
  } else {
    // At the end or ahead of another row, the needs go first, so they land ahead of it.
    for (const t of marks.values()) await placeNeed(t);
    await placeRow(by, productId, key, target, self);
  }
  for (const t of rowTodos) await clearStartFailure(t.id);
  return { needs, waiting: waitingIn(closures.values()) };
}


/** Who places an item: the row's move, and who the needs *Into a milestone* adds are added by (AFK-2904). */
export interface ItemHand {
  move: RowMove;
  /** Who places it, as the todos' history records it (AFK-3142), and who adds the needs. */
  actor: TodoActor | null;
}

export interface PlaceItemResult {
  /** The item placed, or put into the milestone. */
  key: RowKey;
  /** It was not in the order, and is placed now. */
  placed: boolean;
  /** It was placed, and moved. */
  moved: boolean;
  /** The refs whose rows (or upkeep places) came along as needs, ahead of it. */
  needs: string[];
  /** The needs left as they are, which its work waits on (AFK-12885). */
  waiting: WaitingNeed[];
  /** Into a milestone: the refs the milestone needs now that it didn't before. */
  added: string[];
}

/**
 * The row a lone todo in upkeep becomes once placed (AFK-3594): none holds it
 * yet, so it is made here, held. Null for any other key. Refused where the
 * todo isn't this product's open work, an epic or its own milestone row
 * holds it, or it can't be readied.
 */
function heldTodoRow(orders: Orders, productId: string, key: RowKey): OrderRow | null {
  const item = parseRowKey(key);
  if (item?.kind !== "todo") return null;
  const todo = orders.todos.get(item.todoId!);
  if (!todo || todo.productId !== productId) throw new PlaceRefused("that todo isn't open work on this product");
  if (itemKeyOfTodo(todo) !== key) throw new PlaceRefused(`${todo.ref} is held by ${todo.epicId ? "its epic" : "its own milestone row"}, so place that instead`);
  const self = readySelfBlock(todo);
  if (self) throw new PlaceRefused(`${todo.ref} can't be placed: ${self}`);
  return { ...item, state: "held", place: null, todos: [todo], since: todo.createdAt, onlyWaiting: false, moved: null, counts: { done: 0, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0 }, band: null };
}

/**
 * An epic's open todos on this product as a row, where the order holds none
 * of its own because a milestone holds them (AFK-12521): what *Into a
 * milestone* puts into another. Null where none is open here.
 */
function heldEpicRow(orders: Orders, productId: string, item: RowIdentity): OrderRow | null {
  const todos = [...orders.todos.values()].filter((t) => t.productId === productId && t.epicId === item.epicId && t.icedAt === null);
  if (todos.length === 0) return null;
  return { ...item, state: "held", place: null, todos, since: todos[0].createdAt, onlyWaiting: false, moved: null, counts: { done: 0, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0 }, band: null };
}

/** Where a spot puts an item among the placed rows, itself left out: the top, the end, or just after another. */
function spotTarget(spot: Exclude<ItemSpot, { milestone: string }>, key: RowKey, others: readonly RowKey[]): RowSpot {
  if (spot === "top") return "front";
  if (spot === "end") return "end";
  if (spot.after === key) throw new PlaceRefused("an item can't go after itself");
  const at = others.indexOf(spot.after);
  if (at === -1) throw new PlaceRefused("after names an item that isn't in this product's Plan");
  const next = others[at + 1];
  return next ? { before: next } : "end";
}

/**
 * Place an item on its product's Plan (AFK-3594). An epic, a milestone or a
 * journey is placed as its row; `todo:<id>` makes a todo in no epic and no
 * milestone an item of its own. The rows of its todos' needs outside the
 * order come along just ahead of it, as `placeEpic`'s do, and a need that
 * waits on a person's decision or on its day is left as it is, the item's work waiting on it
 * (AFK-12885). *Into a milestone* places nothing:
 * the milestone needs each of the item's open todos from then on, so they
 * start with it wherever it stands. An iced item is refused: thawing is a
 * person's, and a separate press. Unlike `placeEpic`, nothing asks why: a
 * placing is a person's, or rests on a person's answer.
 */
export async function placeItem(productId: string, key: RowKey, spot: ItemSpot, hand: ItemHand): Promise<PlaceItemResult> {
  const item = parseRowKey(key);
  if (!item) throw new PlaceRefused(`${key} names no item: an item is an epic, a milestone, a journey or a todo`);
  const orders = await readOrders();
  const order = orders.byProduct.get(productId);
  const into = typeof spot === "object" && "milestone" in spot ? spot.milestone : null;
  // An epic a milestone already holds has no row of its own, its todos being the milestone's: it may still go
  // into another milestone, its open todos here read as its row's (AFK-12521).
  const row =
    order?.rows.find((r) => r.key === key) ??
    heldTodoRow(orders, productId, key) ??
    (into && item.kind === "epic" ? heldEpicRow(orders, productId, item) : null);
  if (!order || !row) throw new PlaceRefused("it holds no open work on this product, so there is no item of it in this Plan to place");
  if (row.state === "iced") throw new PlaceRefused("it is iced — thaw it first, and it is back where it was");
  if (into) return await intoMilestone(orders, { productId, item, todos: row.todos, milestoneId: into, hand });

  const placedKeys = order.rows.filter((r) => r.state === "placed").map((r) => r.key);
  const was = placedKeys.indexOf(key);
  const others = placedKeys.filter((k) => k !== key);
  const target = spotTarget(spot as Exclude<ItemSpot, { milestone: string }>, key, others);
  const lands = target === "end" ? others.length : target === "front" ? 0 : others.indexOf(target.before);
  if (was !== -1 && lands === was) return { key, placed: false, moved: false, needs: [], waiting: [], added: [] };
  const { needs, waiting } = await placeWithNeeds(hand.actor, orders, productId, key, row.todos, target, hand.move, hand.move);
  return { key, placed: was === -1, moved: was !== -1, needs, waiting, added: [] };
}

/**
 * *Into a milestone* (AFK-3594): the milestone needs each of the item's
 * open todos from then on, added by `hand.actor`, so they start with it
 * wherever it stands, and an epic put there is recorded as the one the
 * milestone holds (AFK-12521). A loop the needs would close is refused.
 */
async function intoMilestone(
  orders: Orders,
  { productId, item, todos, milestoneId, hand }: { productId: string; item: RowIdentity; todos: readonly ListedTodo[]; milestoneId: string; hand: ItemHand },
): Promise<PlaceItemResult> {
  const key = item.key;
  const milestone = orders.todos.get(milestoneId);
  if (!milestone || !isMilestone(milestone)) throw new PlaceRefused("milestone names no open milestone");
  if (milestone.productId !== productId) throw new PlaceRefused("a milestone holds work on its own product only, and this item is on another");
  if (key === milestoneKey(milestone.id)) throw new PlaceRefused("a milestone can't go into itself");
  const wanted = todos.filter((t) => t.id !== milestone.id);
  if (wanted.length === 0) throw new PlaceRefused("it holds no open todo to put into the milestone");
  const before = await milestoneNeeds(milestone.id);
  // A loop the needs would close is refused in the store's own words, as a refusal of the placing.
  await addTodoNeeds(hand.actor, milestone.id, wanted.map((t) => t.id), undefined).catch((e: unknown) => {
    throw new PlaceRefused(e instanceof Error ? e.message : String(e));
  });
  // The milestone holds the epic from now on, so a todo joining the epic later joins it too (AFK-12521).
  if (item.kind === "epic") await setEpicMilestone(item.epicId!, milestone.id);
  for (const t of wanted) await clearStartFailure(t.id);
  return { key, placed: false, moved: false, needs: [], waiting: [], added: wanted.filter((t) => !before.has(t.id)).map((t) => t.ref) };
}

/** The todos a milestone needs already, by id. */
async function milestoneNeeds(milestoneId: string): Promise<Set<string>> {
  return new Set((await needsOf(milestoneId)).needs.map((n) => n.id));
}

/**
 * The item a ref names on a product (AFK-3594): an epic, a journey, or a
 * todo, which is read as the item that holds it (`itemKeyOfTodo`). Refused
 * where it names none, or names a todo on another product.
 */
export async function itemOfRef(ref: string, productId: string): Promise<RowKey> {
  const epic = await getEpic(ref);
  if (epic) return epicKey(epic.id);
  const todo = await getTodo(ref);
  if (todo) {
    if (todo.productId !== productId) throw new PlaceRefused(`${todo.ref} is on another product, whose Plan is its own`);
    if (todo.state !== "open") throw new PlaceRefused(`${todo.ref} is closed`);
    return itemKeyOfTodo(todo);
  }
  const journey = await getJourney(ref);
  if (journey) return journeyKey(journey.id);
  throw new PlaceRefused(`${ref} names no epic, todo or journey`);
}

/**
 * Whether `answerId` is a person's answer to a question this session asked
 * (AFK-3594): the refusal's words where it isn't, null where it is. It is a
 * stored question's id, or `event:<seq>` for the `question_answered` event
 * a live card wrote, as the asker heard it.
 */
export async function personAnswerRefusal(sessionId: string, answerId: string): Promise<string | null> {
  const live = /^event:(\d+)$/.exec(answerId.trim());
  if (live) {
    const event = await sessionEventAt(sessionId, Number(live[1]));
    if (!event || event.type !== "question_answered") return `${answerId} is no answer to a question this session asked`;
    const by = (event.payload as { by?: { id?: string } } | null)?.by;
    return by?.id ? null : `${answerId} was answered by no person`;
  }
  const stored = await getDeferredQuestion(answerId.trim()).catch(() => null);
  if (!stored || stored.sessionId !== sessionId) return `${answerId} is no question this session asked`;
  if (!stored.answeredAt) return `${answerId} is not answered yet`;
  if (!stored.answeredBy) return `${answerId} was answered by no person`;
  return null;
}
