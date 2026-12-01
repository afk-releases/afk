import { recordDecision } from "./approvals";
import { acceptJourneyRecording, dropJourneyRedirect, redirectJourneyRecording, redirectStarted } from "./store/bound/journey-answers";
import { getRecording, recordingsOf, todoRecordingsOf } from "./store/bound/journey-recordings";
import { getJourney } from "./store/bound/journeys";
import { getProduct, getTodo } from "./store/bound/products";
import type { Actor } from "./domain/jobs";
import type { Journey, JourneyRedirectTo } from "./domain/journeys";
import { tellRole } from "./role-words";
import { sessionTells } from "./session-tells";
import { sessionStarts } from "./session-starts";
import { toldHow } from "./told-how";
import type { JourneyRecording } from "./store/journey-recordings";
import type { PlatformText } from "./platform-text";
import { journeyRedirectedForDo, journeyRedirectedTask, journeyRedirectPrompt, type JourneyRedirectSaid } from "./wakes";
import { acceptsMoved } from "./accepts-wait";
import { appendTodoBody } from "./store/bound/todo-writes";
import { BY_PLATFORM } from "./domain/todos";

/* ---------------------------------------------------------------------------
 * A person's answers to a changed journey (AFK-1862, P7 of AFK-1826's plan),
 * from its Inbox item or its page. Only their routes call these, and each
 * route refuses anything but a person's press on the board's own origin, so
 * no session, driver or tool writes an acceptance or a redirect.
 *
 * - **Accept** records the recording the person watched and its commit as
 *   the version they saw. Only the journey's newest recording may be
 *   accepted, once: a pane left open across a new recording is refused, so
 *   nobody accepts what they didn't see.
 * - **Redirect at a step** carries their words to the product manager where
 *   it is on (`tellRole`, as by-eye's Redirect reaches the UX manager), and
 *   otherwise starts an exploration seeded with the journey, the recording,
 *   the step and the words. A recording is redirected once: its row is
 *   claimed before anyone is told, and dropped where the exploration fails
 *   to start.
 *
 * A todo's recording, made before it lands (AFK-5505), is answered the same
 * way and counts only for that todo: its Accept lets that todo's Do land,
 * and its Redirect goes to that Do (`redirectToDo`), never to the product
 * manager or an exploration. Only that todo's newest recording of the
 * journey may be answered.
 *
 * Both take the journey's item out of Needs you until it is recorded again.
 * ------------------------------------------------------------------------- */

export type JourneyPress = { ok: true; ref: string; sentTo?: JourneyRedirectTo; sessionId?: string | null } | { ok: false; status: 400 | 404 | 409; error: string };

/** Who pressed it: the person, or the press's own name for them where the board has none (the Mac's loopback). */
export interface JourneyPresser {
  by: Actor | null;
  /** The proxy's name for the presser, kept where no person row stands behind it. */
  as: string;
}

/** What starting an exploration or telling the product manager needs of the world — the suite scripts it. */
export interface JourneyWorld {
  tellManager: (productId: string, key: string, said: JourneyRedirectSaid) => Promise<"message" | "wake" | null>;
  /** A todo's recording redirected before it lands (AFK-5505): to the Do on that todo, else onto its body. */
  tellDo?: (todoId: string, message: PlatformText, event: { type: string; payload: unknown }) => Promise<unknown>;
  startExploration: (productId: string, said: JourneyRedirectSaid, title: string) => Promise<string>;
}

const realWorld: JourneyWorld = {
  tellDo: redirectToDo,
  tellManager: async (productId, key, said) =>
    toldHow(
      await tellRole(
        { productId, job: "product_manager" },
        key,
        { message: journeyRedirectedTask(said), event: { type: "journey_redirected", payload: { ref: said.ref, recording: said.recording, step: said.step } } },
        { wakeLabel: "Journey redirected" },
      ),
    ),
  startExploration: async (productId, said, title) => {
    const session = await sessionStarts.startProductSession(
      productId,
      { text: journeyRedirectPrompt(said), wake: { event: { type: "journey_redirected", payload: { ref: said.ref, recording: said.recording, step: said.step } } } },
      undefined,
      undefined,
      "explore",
      title,
    );
    return session.id;
  },
};

/** The journey on this product, and its newest recording with a clip, or why there is nothing to answer. */
async function answerable(productId: string, ref: string, recordingId: string): Promise<{ journey: Journey; recording: JourneyRecording } | JourneyPress> {
  const journey = await getJourney(ref);
  if (!journey || journey.productId !== productId) return { ok: false, status: 404, error: "no such journey on this product" };
  if (journey.state === "retired") return { ok: false, status: 409, error: `${journey.ref} is retired: it gates nothing, so there is nothing to answer` };
  const asked = await getRecording(recordingId);
  const todoId = asked?.journeyId === journey.id ? asked.todoId : null;
  // A todo's recording is set against that todo's own newest (AFK-5505), never main's.
  const newest = todoId
    ? (await todoRecordingsOf(todoId)).find((r) => r.journeyId === journey.id && r.state === "recorded")
    : (await recordingsOf(journey.id, 20)).find((r) => r.state === "recorded");
  if (!newest) return { ok: false, status: 409, error: `${journey.ref} has no recording yet` };
  if (newest.id !== recordingId) {
    return { ok: false, status: 409, error: `${journey.ref} was recorded again since this pane opened: watch the new recording first` };
  }
  return { journey, recording: newest };
}

/** Accept: the recording watched, and its commit as the version seen. */
export async function acceptAsPerson(productId: string, ref: string, recordingId: string, who: JourneyPresser): Promise<JourneyPress> {
  const found = await answerable(productId, ref, recordingId);
  if ("ok" in found) return found;
  const { journey, recording } = found;
  if (!recording.sha) return { ok: false, status: 409, error: `${journey.ref}'s recording names no commit, so there is no version to accept` };
  const written = await acceptJourneyRecording({ journeyId: journey.id, version: recording.sha, recording: recording.id, personId: who.by?.id ?? who.as });
  if (!written) return { ok: false, status: 409, error: `${journey.ref}'s recording at ${recording.sha.slice(0, 7)} is already accepted` };
  await recordDecision({
    person: who.by,
    kind: "journey",
    what: `accepted the journey ${journey.ref}, ${journey.title}, as recorded at ${recording.sha.slice(0, 7)}`,
    scope: { kind: "product", id: productId },
    on: journey.ref,
  });
  if (recording.todoId) await acceptsMoved(recording.todoId);
  return { ok: true, ref: journey.ref };
}

/**
 * A person's Redirect of a todo's recording or still, to the Do on that todo:
 * as its revival where it is parked on its Accepts, into its turn where it is
 * live or parked on anything else, and else onto the todo's body, dated,
 * for its next Do (AFK-5244's answer to AFK-5505's Q6). What it did.
 */
export async function redirectToDo(todoId: string, message: PlatformText, event: { type: string; payload: unknown }): Promise<"revived" | "told" | "written"> {
  if (await acceptsMoved(todoId)) return "revived";
  if (await sessionTells.tellDoOnTodo(todoId, message, event).catch(() => false)) return "told";
  const at = new Date().toISOString().slice(0, 16).replace("T", " ");
  await appendTodoBody(BY_PLATFORM, todoId, `\n*Redirected at ${at} UTC, before landing:* ${message}`);
  return "written";
}

/** The longest a Redirect's words may run. */
export const JOURNEY_REDIRECT_WORDS_MAX = 4000;


/** Redirect at a step: the words to the product manager, or an exploration started for them. */
export async function redirectAsPerson(
  productId: string,
  ref: string,
  input: { recording: string; step: number; words: string },
  who: JourneyPresser,
  world: JourneyWorld = realWorld,
): Promise<JourneyPress> {
  const words = input.words.trim().slice(0, JOURNEY_REDIRECT_WORDS_MAX);
  if (!words) return { ok: false, status: 400, error: "say what isn't right at that step" };
  const found = await answerable(productId, ref, input.recording);
  if ("ok" in found) return found;
  const { journey, recording } = found;
  const step = recording.steps[input.step - 1];
  if (!Number.isInteger(input.step) || !step) return { ok: false, status: 400, error: `${journey.ref}'s recording has no step ${input.step}` };
  const product = await getProduct(productId);
  if (!product) return { ok: false, status: 404, error: "no such product" };
  const said: JourneyRedirectSaid = {
    ref: journey.ref,
    title: journey.title,
    sha: recording.sha,
    recording: recording.id,
    step: input.step,
    stepTitle: step.title,
    words,
    by: who.by?.name ?? "The person",
    page: `/p/${encodeURIComponent(product.slug)}/journeys/${encodeURIComponent(journey.ref)}`,
  };
  const sentTo: JourneyRedirectTo = recording.todoId ? "do" : product.rolesOn.includes("product_manager") ? "product_manager" : "exploration";
  // The claim first, so two presses arriving together tell the product manager once, or start one exploration.
  const claim = await redirectJourneyRecording({
    journeyId: journey.id,
    recording: recording.id,
    step: input.step,
    stepTitle: step.title,
    words,
    personId: who.by?.id ?? who.as,
    sentTo,
    sessionId: null,
  });
  if (!claim) return { ok: false, status: 409, error: `${journey.ref}'s recording was already redirected: it comes back once it's recorded again` };
  let sessionId: string | null = null;
  if (sentTo === "do" && recording.todoId) {
    const todo = await getTodo(recording.todoId);
    await (world.tellDo ?? redirectToDo)(recording.todoId, journeyRedirectedForDo(todo?.ref ?? "your todo", said), {
      type: "journey_redirected",
      payload: { ref: said.ref, recording: said.recording, step: said.step },
    });
  } else if (sentTo === "product_manager") {
    await world.tellManager(product.id, `journey_redirected:${journey.id}:${recording.id}`, said);
  } else {
    try {
      sessionId = await world.startExploration(product.id, said, `${journey.ref} redirected at step ${input.step}`);
    } catch (e) {
      await dropJourneyRedirect(claim.id);
      return { ok: false, status: 409, error: `the exploration didn't start: ${e instanceof Error ? e.message : String(e)}` };
    }
    await redirectStarted(claim.id, sessionId);
  }
  await recordDecision({
    person: who.by,
    kind: "journey",
    what: `redirected the journey ${journey.ref}, ${journey.title}, at step ${input.step}: ${words}`,
    scope: { kind: "product", id: productId },
    on: journey.ref,
  });
  return { ok: true, ref: journey.ref, sentTo, sessionId };
}
