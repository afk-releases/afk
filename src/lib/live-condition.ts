import { TODO_AWAIT_KINDS } from "./domain/activity";
import { type ListedTodo, type TodoAwait, type TodoWait } from "./domain/todos";

/**
 * A todo's one live condition (AFK-2556, AFK-2599): the one decider every
 * reader of a todo's wait reads — the Roadmap, Releases, the Delivery lead,
 * and target-holds' `deliveryWaitOf`, which is guardrail code — so this
 * module is listed in `.afk/guardrails.yaml` beside it (Verification
 * standard 2.13). What meets each kind, and when it is stuck, stays
 * `awaits.ts`'s `CONDITIONS`.
 */

/** Whether a kind is one the Backlog and a parked Do share: `TODO_AWAIT_KINDS`. */
export function isCondition(kind: string): kind is TodoAwait["kind"] {
  return (TODO_AWAIT_KINDS as readonly string[]).includes(kind);
}

/**
 * The todo's one live condition of a shared kind: its parked Do's unmet
 * wait, else its Backlog wait, with the re-check date it carries, or null.
 * Neither write lets both stand — a wait is refused on a todo whose Do is
 * parked (`scheduleBlock`), and a Start clears a Backlog wait — so an older
 * row carrying both reads the parked wait, deterministically.
 */
export function conditionOf(
  todo: Pick<ListedTodo, "awaits"> & Partial<Pick<ListedTodo, "awaitRecheckOn">> & { waitOn?: TodoWait | null; waitMetAt?: string | null },
): { how: "parked" | "waits"; wait: TodoAwait; recheckOn: string | null } | null {
  const parked = todo.waitOn && !todo.waitMetAt && isCondition(todo.waitOn.kind) ? (todo.waitOn as TodoAwait & { recheckOn?: string }) : null;
  if (parked) return { how: "parked", wait: parked, recheckOn: parked.recheckOn ?? null };
  if (todo.awaits) return { how: "waits", wait: todo.awaits, recheckOn: todo.awaitRecheckOn ?? null };
  return null;
}

/**
 * `conditionOf`'s rule as SQL over the todos row aliased `t` (AFK-2611), so a
 * statement that follows a todo's wait reads the condition `conditionOf`
 * picks rather than a rule of its own: `parked`, whether its parked Do's
 * unmet wait of a shared kind is the live one; `wait`, the live condition's
 * jsonb, that wait else the Backlog's `awaits`, else null. The kinds are
 * `TODO_AWAIT_KINDS`, so they are written once. `conditions.test.ts` holds
 * it to `conditionOf` for every pairing.
 */
export function liveConditionSql(t: string): { parked: string; wait: string } {
  const kinds = TODO_AWAIT_KINDS.map((k) => `'${k}'`).join(", ");
  const parked = `(${t}.wait_on IS NOT NULL AND ${t}.wait_met_at IS NULL AND ${t}.wait_on ->> 'kind' IN (${kinds}))`;
  return { parked, wait: `(CASE WHEN ${parked} THEN ${t}.wait_on ELSE ${t}.awaits END)` };
}
