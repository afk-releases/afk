import { owesAnswersFor, restsOver, waitChainsFor } from "./activity";
import type { TodoSessionSummary } from "./domain/sessions";
import type { ListedTodo } from "./domain/todos";
import { sharedOrders, type Orders } from "./order-read";
import { standingOf, waitingOf, type Standing, type StandingFacts } from "./standing";
import { liveTodoSessionsFor, todoVerifyFor } from "./todo-maps";

/**
 * The facts `standingOf` reads (AFK-2011), gathered once for a list of
 * todos, by id. Only the todos on Activity, or with a session live on them,
 * cost a read beyond the order: their due and held rests, their chains of
 * waits, the answers owed them and their Verify, in about five statements
 * whatever the list. The rest come off the shared reading of the orders
 * (`sharedOrders`, AFK-1814): in the order, the readiness check pending, and
 * the open needs, read only where nothing about a todo itself decides. A
 * surface that holds the live map or the orders already hands them in, or
 * says where to read the orders, only where they are needed (the journey's
 * kept reading, AFK-1832).
 */
export async function standingFactsFor(
  todos: ListedTodo[],
  given: { live?: Record<string, TodoSessionSummary>; orders?: Orders | (() => Promise<Orders>); now?: number } = {},
): Promise<Map<string, StandingFacts>> {
  const live = given.live ?? (await liveTodoSessionsFor(todos));
  const board = todos.filter((t) => t.state === "open" && (t.onActivityAt !== null || live[t.ref]));
  const rests = board.length > 0 ? await restsOver(given.now) : { due: new Set<string>(), held: new Map<string, string[]>() };
  // The order's facts decide only where nothing about the todo itself does
  // (`waitingOf` says none), so a hold, a stop, the icebox or a day reads no
  // order at all: a journey of an ask asks the Roadmap nothing (AFK-2203).
  const ordered = todos.filter((t) => t.state === "open" && !board.includes(t) && waitingOf(t, 0) === null);
  const [chains, owes, verify, orders] = await Promise.all([
    board.length > 0 ? waitChainsFor(board, new Set(rests.held.keys())) : new Map(),
    board.length > 0 ? owesAnswersFor(board) : new Set<string>(),
    todoVerifyFor(board.filter((t) => t.waitOn?.kind === "verify")),
    ordered.length > 0 ? (typeof given.orders === "function" ? given.orders() : (given.orders ?? sharedOrders())) : null,
  ]);
  const out = new Map<string, StandingFacts>();
  for (const t of todos) {
    const order = orders?.byProduct.get(t.productId);
    out.set(t.id, {
      live: live[t.ref] ?? null,
      verify: verify[t.ref] ?? null,
      chain: chains.get(t.id) ?? null,
      owesAnswers: owes.has(t.id),
      due: rests.due.has(t.id),
      held: rests.held.has(t.id),
      queued: order?.inOrder.has(t.id) ?? false,
      unchecked: order?.unchecked.has(t.id) ?? false,
      needs: (orders?.needs.get(t.id) ?? []).filter((n) => n.state === "open").length,
    });
  }
  return out;
}

/** One todo's standing, as its hover card and its journey read it. */
export async function standingOfTodo(
  todo: ListedTodo,
  given: { orders?: () => Promise<Orders> } = {},
): Promise<{ standing: Standing; facts: StandingFacts }> {
  const facts = (await standingFactsFor([todo], given)).get(todo.id)!;
  return { standing: standingOf(todo, facts), facts };
}
