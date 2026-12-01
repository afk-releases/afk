import { needsForTodos } from "./store/bound/needs";
import { askReadiness, getProduct, getTodo, handBackAsk } from "./store/bound/products";
import { readOrders } from "./order-read";
import { placeTodo } from "./place";
import { type Actor } from "./domain/jobs";
import { type Product } from "./domain/products";
import { type AskHandBackBy, type Todo, byPersonIf } from "./domain/todos";
import { checksReadiness } from "./readiness";
import { readySelfBlock } from "./ready";
import { toldHow } from "./told-how";
import { keepForRole } from "./role-words";
import { log } from "./log";
import { nudgeTick } from "./ready-sweep";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
import { WALL_LABEL } from "./walls";
import { sayAskSteps } from "./holds";
import { answersOf, sayAnswers } from "./domain/ask-ticks";
import { askHandedBackTask, type PlatformText } from "./wakes";

/**
 * Handing an ask back as work (AFK-464, Decided 5): the user's "an agent can
 * do this" from the ask's pane, or the ops manager's own re-check
 * (`hand_back_ask`). One route for both, so they do the same thing.
 *
 * The hold comes off and the todo stays where it is, so the work that needs
 * it is still held — now behind work a Do can do. It goes into the order
 * where any of that work is in the order or on Activity (AFK-1184), as Place
 * would have brought it along had it never been a hold. A dated line on its body says
 * who, when and why. Then the ops manager is asked to clear its way: on a
 * product that checks readiness (AFK-527) by the readiness ask, whose wake
 * reads the body and so the reason; on any other product with an ops
 * manager, by a message or a wake of its own. The ops manager handing one
 * back has already read it, so it is told nothing.
 *
 * A person's press waits only on its own writes (AFK-8908): the hold off,
 * the dated line, and the ops manager's words saved as words its role owes
 * (`keepForRole`, AFK-8419). What comes back as `rest` places the todo and
 * then says those words, for the route to run once the reply is on its way
 * (`outsideRequest`, as AFK-7883's proposal routes do): placing reads every
 * product's whole order, and a wake can wait out adoption past the door's
 * cut. `rest` never rejects: a place refused or failed is logged, and the
 * words are still said; a server that stops before saying them leaves them
 * owed, for the owed words sweep. One that stops before placing places
 * nothing again: where the waiting work sits in a placed row on the same
 * product, the row pulls the todo as its upkeep need (`pulledByRows`,
 * AFK-2245); otherwise it stays in upkeep's unordered list, which the queue
 * names as what the queued work is stalled on, until the Delivery lead's
 * daily run orders it or a person places it.
 */

/** What the hand-back needs of the world beyond the store — the suite scripts it. */
export interface HandBackWorld {
  /**
   * Save the ops manager's words, and hand back what says them, live or
   * woken (`roleWakes.tell`): how it went, or null where it wasn't.
   */
  keep: (productId: string, task: PlatformText, ref: string) => Promise<() => Promise<"message" | "wake" | null>>;
}

// Any word waits out a finish (AFK-2018); kept until told or woken (AFK-2070), owed from the save (AFK-8419).
const managerWorld: HandBackWorld = {
  keep: async (productId, task, ref) => {
    const say = await keepForRole(
      { productId, job: "ops_manager" },
      `ask_handed_back:${ref}`,
      { message: task, event: { type: "ask_handed_back", payload: { todo: ref } } },
      { wakeLabel: ASK_HANDED_BACK_LABEL },
    );
    return async () => toldHow(await say());
  },
};

/** What a hand-back does after its own writes: the place where its work is moving, then the ops manager's words. */
export interface HandBackRest {
  readied: boolean;
  /** Why the place was refused, where it was: a need that takes a decision first, said as Place says it. */
  refused?: string;
  opsTold: "readiness" | "message" | "wake" | null;
}

export const ASK_HANDED_BACK_LABEL = "Ask handed back";

/** The dated line a hand-back writes on the todo's body: who, when and why, the steps it was, and any answers given. */
export function handedBackLine(todo: Todo, by: AskHandBackBy, reason: string, at: Date): string {
  const day = at.toISOString().slice(0, 16).replace("T", " ");
  const who = by === "user" ? "the user" : "the ops manager, on its own re-check";
  const wall = todo.askWorking ? ` (${WALL_LABEL[todo.askWorking.wall]}, ${todo.askWorking.platform})` : "";
  const steps = sayAskSteps(todo);
  const was = steps ? ` It was an ask${wall}: ${steps}` : "";
  // The answers already given (AFK-10867), so the Do that takes the work starts from them.
  const answers = answersOf(todo);
  const given = answers.length > 0 ? ` Answers given: ${sayAnswers(answers)}.` : "";
  return `**Handed back as work** by ${who}, ${day} UTC: ${reason.trim()}.${was}${given}`;
}

/** Whether any open work that needs this todo is in the order or on Activity. */
async function workIsMoving(todoId: string): Promise<boolean> {
  const waiting = ((await needsForTodos([todoId])).get(todoId)?.neededBy ?? []).filter((w) => w.state === "open");
  if (waiting.some((w) => w.onActivityAt !== null)) return true;
  if (waiting.length === 0) return false;
  const orders = await readOrders();
  return waiting.some((w) => orders.byProduct.get(w.productId)?.inOrder.has(w.id));
}

export async function handBack(
  ref: string,
  by: AskHandBackBy,
  reason: string,
  opts: { productId?: string; now?: Date; world?: HandBackWorld; person?: Actor | null } = {},
): Promise<{ todo: Todo; rest: () => Promise<HandBackRest> }> {
  const why = reason.trim();
  if (!why) throw new Error("say why an agent can do it — the reason is what the ops manager reads");
  const before = await getTodo(ref);
  if (!before || (opts.productId && before.productId !== opts.productId)) {
    throw new Error(`no todo ${ref}${opts.productId ? " on this product" : ""}`);
  }
  const now = opts.now ?? new Date();
  const todo = await handBackAsk(byPersonIf(opts.person), before.id, by, handedBackLine(before, by, why, now), opts.person ?? null);
  const product = await getProduct(todo.productId);
  let opsTold: HandBackRest["opsTold"] = null;
  let say: (() => Promise<"message" | "wake" | null>) | null = null;
  if (product && checksReadiness(product)) {
    await askReadiness([todo.id]);
    opsTold = "readiness";
  } else if (by === "user" && product && hasOpsManager(product)) {
    say = await (opts.world ?? managerWorld).keep(product.id, askHandedBackTask(todo.ref, why), todo.ref);
  }
  const rest = async (): Promise<HandBackRest> => {
    let readied = false;
    let refused: string | undefined;
    try {
      // Read again: the sweep may have started it, or a person iced it, since the press.
      const fresh = await getTodo(todo.id);
      const self = fresh ? readySelfBlock(fresh) : "it is gone";
      if (fresh && self === null && (await workIsMoving(fresh.id))) {
        // Its work is moving, so the act it now is goes in the order too
        // (AFK-1184): its row placed, or upkeep's order where the ops manager filed it.
        const { placed } = await placeTodo(byPersonIf(opts.person), fresh);
        readied = true;
        if (placed.length > 0) nudgeTick();
      }
    } catch (e) {
      refused = (e as Error).message;
      log.error("hand-back", `${todo.ref} was handed back but not placed: ${refused}`);
    }
    try {
      if (say) opsTold = await say();
    } catch (e) {
      log.error("hand-back", `${todo.ref}'s hand-back wasn't told to the ops manager: ${(e as Error).message}`);
    }
    return { readied, opsTold, ...(refused !== undefined ? { refused } : {}) };
  };
  return { todo, rest };
}

/**
 * Start a press's `rest` behind its reply: outside the person's request and
 * its count, as `nudgeTick` runs the sweep, so its statements are the
 * server's own and the press's budget reads the same each run.
 */
export function restAfterReply(rest: () => Promise<HandBackRest>): void {
  outsideRequest(() => outsideCount(() => void rest()));
}

function hasOpsManager(product: Pick<Product, "rolesOn">): boolean {
  return product.rolesOn.includes("ops_manager");
}
