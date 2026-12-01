import { BY_PLATFORM } from "./domain/todos";
import { log } from "./log";

/* ---------------------------------------------------------------------------
 * A Do parked on its todo's Accepts (AFK-5505): `wait_for({ accepted })`
 * parks it while its journeys and still are recorded at its branch head and
 * put to a person. Whatever moves one of them calls `acceptsMoved`: a
 * recording or still ending, and a person's Accept or Redirect. It meets the
 * wait once every one is accepted, or one needs the Do (redirected, failed,
 * changed), with where each stood in `lines`, which the revival words; the park sweep reads the same
 * rule each minute as the backstop (`PARK_READERS.accepted`).
 *
 * A Redirect reaches the Do whether or not it is parked on this
 * (`redirectToDo` in `journey-answer.ts`, beside the session manager it
 * tells, which this module stays below).
 * ------------------------------------------------------------------------- */

function nudgeReadySweep(): void {
  (globalThis as unknown as { __afkNudgeReadySweep?: () => void }).__afkNudgeReadySweep?.();
}

/**
 * Meet the todo's `accepted` wait where its Accepts have settled. Only a
 * todo parked on one, unmet, is written. Never throws.
 */
export async function acceptsMoved(todoId: string): Promise<boolean> {
  try {
    const { getProduct, getTodo, stampAcceptedWait } = await import("./store/bound/products");
    const todo = await getTodo(todoId);
    const wait = todo?.waitOn;
    if (!todo || wait?.kind !== "accepted" || todo.waitMetAt) return false;
    const product = await getProduct(todo.productId);
    if (!product) return false;
    const { acceptsSettled, allAccepted, todoAccepts } = await import("./todo-accepts");
    const read = await todoAccepts(product, wait.repo, todo, wait.head);
    if (!acceptsSettled(read)) return false;
    const all = allAccepted(read);
    if (await stampAcceptedWait(BY_PLATFORM, todo.id, { outcome: all ? "accepted" : "needs_you", lines: read.owed.map((o) => o.line) })) {
      nudgeReadySweep();
      return true;
    }
    return false;
  } catch (e) {
    log.error("accepts-wait", `${todoId}: its Do's accepted wait wasn't read`, e);
    return false;
  }
}
