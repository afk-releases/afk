import { needsSinceStart } from "./store/bound/needs";
import { isAbandoned } from "./needs";
import type { ListedTodo } from "./domain/todos";
import { needEndsFor } from "./wait-loops";
import type { Sees } from "./loop-sight";
import { replanActs, sayRefs } from "./wakes";

/**
 * A Do parked on its own needs (AFK-1921). A wait on another todo is a need:
 * `wait_for` on a todo writes the edge and a `needs` wait, and a need the Do
 * adds to its own todo on Activity does the same, so every view that reads
 * needs sees what the Do waits on. `listDueRests` meets the wait once every
 * need written since the card went on Activity has closed, and holds any
 * other wait or rest while one is open.
 *
 * A need closed as won't do is never met, so it revives the Do to re-plan,
 * and until the Do cuts the edge or closes the todo, parking again would
 * only revive it at once: every park and rest is refused while one stands.
 */

/** The why a need-park writes on the card, where the Do gave none (`update_todo`): `Needs AFK-2 and AFK-3`. */
export function needsParkWhy(refs: readonly string[]): string {
  return `Needs ${andList(refs)}`;
}

/** `AFK-2`, `AFK-2 and AFK-3`, `AFK-2, AFK-3 and AFK-4`. */
function andList(refs: readonly string[]): string {
  return refs.length <= 1 ? (refs[0] ?? "") : `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}`;
}

/**
 * Why this Do may not park or rest now, or null: a need written onto its
 * todo since its card went on Activity has closed as won't do, and still
 * stands. `keeping`, where given, is the set of need ids the todo is about to
 * have (an `update_todo` write), so cutting the edge in the same write is
 * enough.
 */
export function abandonedRefusal(
  ref: string,
  since: readonly Pick<ListedTodo, "id" | "ref" | "state" | "outcome">[],
  keeping?: ReadonlySet<string>,
): string | null {
  const dropped = since.filter((n) => isAbandoned(n) && (!keeping || keeping.has(n.id)));
  if (dropped.length === 0) return null;
  const one = dropped.length === 1;
  // The refs alone: `sayNeeds` would say each one's state, which the sentence already says (AFK-2300).
  // One the Do can't see is said as `HIDDEN_TODO`, and only acts it can take are offered (AFK-4540).
  const refs = dropped.map((n) => n.ref);
  return `${sayRefs(refs)} closed as won't do, and ${ref} still needs ${one ? "it" : "them"}, so ${one ? "it" : "they"} will never be met: a park or rest now would only revive you at once. Re-plan first: ${replanActs(ref, refs)}`;
}

/** `abandonedRefusal` for a todo, read from the store: one statement. A need the reader can't see is said, never named (AFK-3831). */
export async function abandonedRefusalOf(todo: Pick<ListedTodo, "id" | "ref">, sees: Sees): Promise<string | null> {
  return abandonedRefusal(todo.ref, needEndsFor((await needsSinceStart([todo.id])).get(todo.id) ?? [], sees));
}
