import { recordDecision } from "./approvals";
import { getProduct, getTodo } from "./store/bound/products";
import { answerStill, dropStillAnswer, getStill, stillAnswerStarted } from "./store/bound/stills";
import type { JourneyRedirectTo } from "./domain/journeys";
import type { JourneyPresser, JourneyPress } from "./journey-answer";
import { tellRole } from "./role-words";
import { sessionStarts } from "./session-starts";
import { toldHow } from "./told-how";
import type { Still } from "./store/stills";
import { stillImageHref } from "./stills-read";
import { stillRedirectedForDo, stillRedirectedTask, stillRedirectPrompt, type StillRedirectSaid } from "./wakes";
import type { PlatformText } from "./platform-text";
import { acceptsMoved } from "./accepts-wait";
import { redirectToDo } from "./journey-answer";

/* ---------------------------------------------------------------------------
 * A person's answers to a todo's still (AFK-1866, P8 of AFK-1826's plan),
 * from its Inbox item. Only their routes call these, and each route refuses
 * anything but a person's press on the board's own origin, so no session,
 * driver or tool writes an answer.
 *
 * - **Accept** records the still and the commit it was taken at as the
 *   version the person saw.
 * - **Redirect** carries their words to the product manager where it is on
 *   (`tellRole`), and otherwise starts an exploration seeded with the still's
 *   todo, its line, its screenshot and the words.
 *
 * A still taken before its todo lands (AFK-5505) counts only for that todo:
 * its Accept lets that todo's Do land, and its Redirect goes to that Do
 * (`redirectToDo`), never to the product manager or an exploration.
 *
 * A still is answered once: the answer's row is claimed before anyone is
 * told, and a Redirect's is dropped where its exploration fails to start.
 * ------------------------------------------------------------------------- */

/** What starting an exploration or telling the product manager needs of the world — the suite scripts it. */
export interface StillWorld {
  tellManager: (productId: string, key: string, said: StillRedirectSaid) => Promise<"message" | "wake" | null>;
  /** A still taken before its todo lands, redirected (AFK-5505): to the Do on that todo, else onto its body. */
  tellDo?: (todoId: string, message: PlatformText, event: { type: string; payload: unknown }) => Promise<unknown>;
  startExploration: (productId: string, said: StillRedirectSaid, title: string) => Promise<string>;
}

const realWorld: StillWorld = {
  tellDo: redirectToDo,
  tellManager: async (productId, key, said) =>
    toldHow(
      await tellRole(
        { productId, job: "product_manager" },
        key,
        { message: stillRedirectedTask(said), event: { type: "still_redirected", payload: { ref: said.todoRef, sha: said.sha } } },
        { wakeLabel: "Still redirected" },
      ),
    ),
  startExploration: async (productId, said, title) => {
    const session = await sessionStarts.startProductSession(
      productId,
      { text: stillRedirectPrompt(said), wake: { event: { type: "still_redirected", payload: { ref: said.todoRef, sha: said.sha } } } },
      undefined,
      undefined,
      "explore",
      title,
    );
    return session.id;
  },
};

/** The still on this product, taken, or why there is nothing to answer. */
async function answerable(productId: string, stillId: string): Promise<Still | JourneyPress> {
  const still = await getStill(stillId);
  if (!still || still.productId !== productId) return { ok: false, status: 404, error: "no such still on this product" };
  if (still.state !== "taken" || !still.sha) return { ok: false, status: 409, error: `${still.todoRef}'s still hasn't been taken, so there is nothing to answer` };
  return still;
}

/** Accept: the still, and the commit it was taken at as the version seen. */
export async function acceptStillAsPerson(productId: string, stillId: string, who: JourneyPresser): Promise<JourneyPress> {
  const found = await answerable(productId, stillId);
  if ("ok" in found) return found;
  const still = found;
  const written = await answerStill({ stillId: still.id, how: "accepted", version: still.sha, words: null, personId: who.by?.id ?? who.as, sentTo: null });
  if (!written) return { ok: false, status: 409, error: `${still.todoRef}'s still is already answered` };
  await recordDecision({
    person: who.by,
    kind: "still",
    what: `accepted ${still.todoRef}'s still, as taken at ${still.sha!.slice(0, 7)}`,
    scope: { kind: "product", id: productId },
    on: still.todoRef,
  });
  if (still.branch) await acceptsMoved(still.todoId);
  return { ok: true, ref: still.todoRef };
}

/** The longest a Redirect's words may run. */
export const STILL_REDIRECT_WORDS_MAX = 4000;

/** Redirect: the words to the product manager, or an exploration started for them. */
export async function redirectStillAsPerson(productId: string, stillId: string, input: { words: string }, who: JourneyPresser, world: StillWorld = realWorld): Promise<JourneyPress> {
  const words = input.words.trim().slice(0, STILL_REDIRECT_WORDS_MAX);
  if (!words) return { ok: false, status: 400, error: "say what isn't right on that screen" };
  const found = await answerable(productId, stillId);
  if ("ok" in found) return found;
  const still = found;
  const [product, todo] = await Promise.all([getProduct(productId), getTodo(still.todoId)]);
  if (!product) return { ok: false, status: 404, error: "no such product" };
  const said: StillRedirectSaid = {
    todoRef: still.todoRef,
    todoTitle: todo?.title ?? still.todoRef,
    line: still.line,
    sha: still.sha,
    image: stillImageHref(productId, still.id),
    words,
    by: who.by?.name ?? "The person",
  };
  const sentTo: JourneyRedirectTo = still.branch ? "do" : product.rolesOn.includes("product_manager") ? "product_manager" : "exploration";
  // The claim first, so two presses arriving together tell the product manager once, or start one exploration.
  const claim = await answerStill({ stillId: still.id, how: "redirected", version: null, words, personId: who.by?.id ?? who.as, sentTo });
  if (!claim) return { ok: false, status: 409, error: `${still.todoRef}'s still is already answered` };
  let sessionId: string | null = null;
  if (sentTo === "do") {
    await (world.tellDo ?? redirectToDo)(still.todoId, stillRedirectedForDo({ todoRef: still.todoRef, sha: still.sha, words, by: said.by }), {
      type: "still_redirected",
      payload: { ref: still.todoRef, sha: still.sha },
    });
  } else if (sentTo === "product_manager") {
    await world.tellManager(product.id, `still_redirected:${still.id}`, said);
  } else {
    try {
      sessionId = await world.startExploration(product.id, said, `${still.todoRef}'s still redirected`);
    } catch (e) {
      await dropStillAnswer(claim.id);
      return { ok: false, status: 409, error: `the exploration didn't start: ${e instanceof Error ? e.message : String(e)}` };
    }
    await stillAnswerStarted(claim.id, sessionId);
  }
  await recordDecision({
    person: who.by,
    kind: "still",
    what: `redirected ${still.todoRef}'s still: ${words}`,
    scope: { kind: "product", id: productId },
    on: still.todoRef,
  });
  return { ok: true, ref: still.todoRef, sentTo, sessionId };
}
