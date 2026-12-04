import { createEpic, setTodoEpic } from "./store/bound/epics";
import { getTodo, listOpenWork, setTodoIced, setTodoOnActivity, setTodoSurfacesOn, setTodoWait } from "./store/bound/products";
import { listPlacements, placeRow, setRowIced, setUpkeepPosition, unplaceRow } from "./store/bound/roadmap";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import type { ReadyBlock } from "./ready";
import { BY_HUMAN, type Todo, BY_PLATFORM } from "./domain/todos";
import { epicKey, UPKEEP } from "./order";
import { readOrders } from "./order-read";
import { journeySteps } from "./journey-steps";
import { NO_NEEDS, NO_PLACING } from "./todo-reading";

/**
 * The suite's hand on the order (AFK-1184), where it once marked todos
 * Ready: put each todo's Roadmap row at the end of its product's order, or
 * the todo in upkeep's, in the order given — a row already placed stays
 * where it is. Never the needs: a test says what it queues.
 */
export async function queue(ids: string[]): Promise<void> {
  for (const id of ids) {
    const todo = await getTodo(id);
    if (!todo) throw new Error(`no todo ${id}`);
    const key = (await readOrders()).byProduct.get(todo.productId)?.rowOf.get(todo.id);
    if (!key) throw new Error(`${todo.ref} is in no order`);
    if (key === UPKEEP) {
      if (todo.upkeepPosition === null) await setUpkeepPosition(BY_PLATFORM, todo.id, "end");
    } else if (!(await listPlacements([todo.productId])).some((p) => p.key === key && p.position !== null)) {
      await placeRow(BY_PLATFORM, todo.productId, key, "end");
    }
  }
}

/** Take every row out of every order, thaw every iced one, and empty upkeep's: a test's clean line. */
export async function clearOrders(): Promise<void> {
  for (const p of await listPlacements()) {
    if (p.icedAt) await setRowIced(BY_PLATFORM, p.productId, p.key, false);
    if (p.position !== null) await unplaceRow(BY_PLATFORM, p.productId, p.key);
  }
  for (const t of await listOpenWork()) if (t.upkeepPosition !== null) await setUpkeepPosition(BY_PLATFORM, t.id, null);
}

/**
 * Where a todo a part of afk filed stands (AFK-3213): its row in its
 * product's order, and the words its page's Filed step says it with, as the
 * page reads a todo no session filed.
 */
export async function filedByPart(ref: string): Promise<{ part: string | null; row: string | undefined; filed: string }> {
  const todo = await getTodo(ref);
  if (!todo) throw new Error(`no todo ${ref}`);
  const row = (await readOrders()).byProduct.get(todo.productId)?.rowOf.get(todo.id);
  const [filed] = journeySteps(todo, { filedBy: null, needs: NO_NEEDS, session: null, placing: NO_PLACING }, null);
  return { part: todo.filerPart ?? null, row, filed: filed.words ?? "" };
}

const aloneKeys = new Map<string, string>();

/**
 * A todo that is a row of its own in a test, as a person's hand-filed todo
 * was until AFK-3591 made one upkeep: the one member of an epic of its own,
 * titled as it is. `rowKeyOf` names its row.
 */
export async function alone(productId: string, title: string): Promise<Todo> {
  const t = await createTodo(productId, title, BY_HUMAN);
  const e = await createEpic({ productId, title });
  await setTodoEpic(BY_PLATFORM, t.id, e.id);
  aloneKeys.set(t.id, epicKey(e.id));
  return (await getTodo(t.id))!;
}

/** The row of a todo `alone` made. */
export function rowKeyOf(todo: { id: string }): string {
  const key = aloneKeys.get(todo.id);
  if (!key) throw new Error(`${todo.id} was not made by alone()`);
  return key;
}

/** The five words of a need Place leaves as it is, as `readyBlock` words them (AFK-12885): four wait on a person's decision, `scheduled` on its day. */
export const DECISION_WORDS = ["parked", "iced", "stopped", "scheduled", "won't do"] as const satisfies readonly ReadyBlock[];

/**
 * A todo `alone` makes, in the state its word names, as a need that takes a
 * person's decision: on Activity with its Do parked on a question in the
 * Inbox, iced, stopped by a person, scheduled, or closed as won't do.
 */
export async function needTakingDecision(productId: string, why: ReadyBlock): Promise<Todo> {
  const t = await alone(productId, `a need, ${why}`);
  if (why === "parked") {
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    await setTodoWait(BY_PLATFORM, t.id, { on: { kind: "card" }, why: "your answer" });
  } else if (why === "iced") await setTodoIced(BY_PLATFORM, t.id, true);
  else if (why === "stopped") {
    // Taken off Activity by a person's hand: stopped until they lift it.
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    await setTodoOnActivity(BY_PLATFORM, t.id, false);
  } else if (why === "scheduled") await setTodoSurfacesOn(BY_PLATFORM, t.id, "2099-01-01");
  else await setTodoState(BY_PLATFORM, t.id, "closed", "wont_do");
  return (await getTodo(t.id))!;
}

/**
 * What a placing must leave as it was on a need `needTakingDecision` made
 * (AFK-12885): its state, its marks, and whether its own row is placed.
 */
export async function decisionStanding(id: string) {
  const t = (await getTodo(id))!;
  const placed = (await listPlacements([t.productId])).some((p) => p.key === rowKeyOf(t) && p.position !== null);
  return {
    state: t.state,
    outcome: t.outcome,
    icedAt: t.icedAt,
    surfacesOn: t.surfacesOn,
    stoppedAt: t.stoppedAt,
    onActivityAt: t.onActivityAt,
    waitOn: t.waitOn,
    upkeepPosition: t.upkeepPosition,
    placed,
  };
}
