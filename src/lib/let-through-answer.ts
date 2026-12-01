import { recordDecision } from "./approvals";
import { acceptsMoved } from "./accepts-wait";
import { redirectToDo, type JourneyPress, type JourneyPresser } from "./journey-answer";
import { answerLetThrough, letThroughsWaiting } from "./store/bound/journey-answers";
import { getTodo } from "./store/bound/products";
import type { PlatformText } from "./platform-text";
import { letThroughSentBackForDo } from "./wakes";

/* ---------------------------------------------------------------------------
 * A person's answers to a Do's ask to let a failed recording or still
 * through its todo's Accepts gate (AFK-5870, on the tech lead's terms of
 * 8 Nov 2026), from the ask's Inbox item. Only its routes call these, and
 * each refuses anything but a person's press on the board's own origin, so
 * no session, driver or tool answers one.
 *
 * - **Let through** records the person and their reason. The line then
 *   passes the gate for the head it failed at, and later heads with no
 *   change to the journey, and `land` names it on the landing. It is no
 *   Accept: production's `journeys-accepted` never reads it.
 * - **Send to its Do** carries the person's words to the Do, as a Redirect
 *   of a todo's recording does (`redirectToDo`): the line reads `failed`
 *   again, so a Do parked on its Accepts is revived with the words.
 *
 * Both need words, and an ask is answered once, while its line is still the
 * newest for its todo and the todo is open.
 * ------------------------------------------------------------------------- */

/** The longest a person's reason or words may run. */
export const LET_THROUGH_REASON_MAX = 4000;

type Answer = "let_through" | "sent_back";

/** What a Do hears, the tests script it. */
export interface LetThroughWorld {
  tellDo: (todoId: string, message: PlatformText, event: { type: string; payload: unknown }) => Promise<unknown>;
}

const realWorld: LetThroughWorld = { tellDo: redirectToDo };

async function answer(productId: string, id: string, how: Answer, words: string, who: JourneyPresser, world: LetThroughWorld): Promise<JourneyPress> {
  const said = words.trim().slice(0, LET_THROUGH_REASON_MAX);
  if (!said) return { ok: false, status: 400, error: how === "let_through" ? "say why it can be let through: the landing records your reason" : "say what the Do should do about it" };
  const ask = (await letThroughsWaiting([productId])).find((w) => w.id === id);
  if (!ask) return { ok: false, status: 409, error: "this no longer waits on you: it was answered, recorded again, or its todo closed" };
  const what = ask.journey ? `${ask.journey.ref}'s recording` : `${ask.todo.ref}'s still`;
  if (!(await answerLetThrough({ id, answer: how, words: said, personId: who.by?.id ?? who.as }))) {
    return { ok: false, status: 409, error: `${what} at ${ask.sha.slice(0, 7)} was already answered` };
  }
  await recordDecision({
    person: who.by,
    kind: ask.journey ? "journey" : "still",
    what:
      how === "let_through"
        ? `let ${what}, which failed at ${ask.sha.slice(0, 7)}, through ${ask.todo.ref}'s Accepts: ${said}`
        : `sent back ${ask.todo.ref}'s ask to let ${what}, which failed at ${ask.sha.slice(0, 7)}, through: ${said}`,
    scope: { kind: "product", id: productId },
    on: ask.journey?.ref ?? ask.todo.ref,
  });
  if (how === "let_through") {
    await acceptsMoved(ask.todo.id);
  } else {
    const todo = await getTodo(ask.todo.id);
    await world.tellDo(ask.todo.id, letThroughSentBackForDo({ todoRef: todo?.ref ?? ask.todo.ref, what, sha: ask.sha, words: said, by: who.by?.name ?? "The person" }), {
      type: "let_through_sent_back",
      payload: { ref: ask.journey?.ref ?? ask.todo.ref, line: id },
    });
  }
  return { ok: true, ref: ask.journey?.ref ?? ask.todo.ref };
}

/** Let through: the person's reason, which the landing records. */
export function letThroughAsPerson(productId: string, id: string, reason: string, who: JourneyPresser): Promise<JourneyPress> {
  return answer(productId, id, "let_through", reason, who, realWorld);
}

/** Send to its Do: the person's words, which revive the Do. */
export function sendBackAsPerson(productId: string, id: string, words: string, who: JourneyPresser, world: LetThroughWorld = realWorld): Promise<JourneyPress> {
  return answer(productId, id, "sent_back", words, who, world);
}
