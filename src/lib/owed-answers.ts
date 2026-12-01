import { againstRecommendation, droppedBy } from "./deferred-questions";
import { type DeferredQuestion, HELD_FOR_ORIGIN } from "./domain/cards";
import type { HarnessSession } from "./domain/sessions";
import type { Todo } from "./domain/todos";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { markDoMessageUntold } from "./store/bound/do-messages";
import { ROLE_COPY } from "./role-copy";
import { originRef } from "./session-rows";
import { markDeferredTold, markDeferredUntold, untoldDeferredAnswersFor, openDeferredQuestionsFor, untoldHeldAnswersFor, heldQuestionsFor, untellUnheardTodoAnswers } from "./store/bound/deferred-questions";
import { untoldDoMessagesFor, markDoMessageTold, untellUnheardDoMessages } from "./store/bound/do-messages";
import { getSession, lastTurnBegun, listSessionsFor, loseUnheardCalls } from "./store/bound/sessions";
import type { DoMessage } from "./store/do-messages";
import { type AnsweredOn, todoEditedByMessage, type PlatformText, sittingAnswersMessage, joinedMessages, heldAnswersMessage, savedDoMessage } from "./wakes";

/**
 * What a Do is owed and has not been told (AFK-5222, SM5 of AFK-5132's
 * plan): the sitting's answers, a holder's, and the words saved for it,
 * claimed told as they are read and untold again where they never reach
 * it. Below `reach-run.ts`, which reads it, so a reach takes a Do's owed
 * answers by import rather than through the manager.
 */

/**
 * What a Do is owed and hears ahead of anything else (AFK-625): the answers
 * it was given, claimed told, or one message saved for it while it was
 * parked (AFK-1649), claimed told too.
 */
export interface Owed {
  message: PlatformText;
  event: { type: string; payload: unknown };
  rows: DeferredQuestion[];
  saved?: DoMessage[];
  /** The uuid the message goes under, which its claims name (AFK-10649); absent where they keep the time rule. */
  toldIn?: string | null;
}

/** A platform message a reach says, with the answers and saved words it carries where those were claimed told. */
export interface Said {
  message: PlatformText;
  event: { type: string; payload: unknown };
  rows?: DeferredQuestion[];
  saved?: DoMessage[];
  /** The uuid the message goes under, which its claims name (AFK-10649); absent where they keep the time rule. */
  toldIn?: string | null;
}

/**
 * A uuid for one message telling the session `to` (AFK-10649), minted
 * before the claims it carries: where `to` is live here and its runner
 * frames what its engine takes, so what it tells is heard at that frame.
 * Null otherwise, a revive's or a start's own prompt included, and the
 * tell keeps the time rule.
 */
export function toldInFor(to: string): string | null {
  return liveSessions.live.get(to)?.mintToldIn() ?? null;
}

/** What was claimed told and is untold again where it never reached the session. */
export type Untellable = Pick<Owed, "rows" | "saved">;

export async function untell(owed: Untellable): Promise<void> {
  for (const q of owed.rows) await markDeferredUntold(q.id);
  for (const m of owed.saved ?? []) await markDoMessageUntold(m.id);
}

/**
 * Who holds a held row, as its Do's messages name it (AFK-589): the role
 * it is held for, or the origin it sat with, by ref. `origin` says which.
 */
export async function holderOf(q: Pick<DeferredQuestion, "heldFor" | "deliveredTo">): Promise<{ label: string; origin: boolean }> {
  if (q.heldFor && q.heldFor !== HELD_FOR_ORIGIN) return { label: ROLE_COPY[q.heldFor].self, origin: false };
  const record = q.deliveredTo ? await getSession(q.deliveredTo) : null;
  return { label: await originRef(record) ?? record?.title ?? "the session that filed this todo", origin: true };
}

/** Where these answers were given (AFK-588): on a card if every one was carded, else at the sitting. */
/**
 * The `sitting_answered` event's payload: each answer with its header and
 * whether it took the recommendation, and what an answer against it dropped
 * (AFK-761), so the transcript draws the batch as the card had it.
 */
export function answeredPayload(answers: DeferredQuestion[], dropped: DeferredQuestion[], on: AnsweredOn) {
  return {
    answers: answers.map((q) => ({
      question: q.question,
      ...(q.header ? { header: q.header } : {}),
      labels: q.labels ?? [],
      ...(q.typed ? { typed: q.typed } : {}),
      ...(q.options.some((o) => o.recommended) && !againstRecommendation(q) ? { recommended: true } : {}),
      // Who answered it (AFK-1038), for the transcript's row.
      ...(q.answeredBy ? { by: q.answeredBy } : {}),
      // Proof session's (AFK-9601): the pressing session's ref, which the fold draws as a session's row by.
      ...(q.pressedBy ? { pressedBy: q.pressedBy, options: q.options, ...(q.multiSelect ? { multiSelect: true } : {}) } : {}),
    })),
    ...(dropped.length > 0
      ? {
          dropped: dropped.map((q) => ({
            question: q.question,
            ...(q.header ? { header: q.header } : {}),
            ...(q.withdrawnReason ? { reason: q.withdrawnReason } : {}),
          })),
        }
      : {}),
    ...(on === "card" || on === "here" ? { card: true } : {}),
    ...(on === "here" ? { here: true } : {}),
  };
}

/** Where a stored batch was answered: on its own session's page, or on its card in the Inbox. */
export function answeredOn(here = false): AnsweredOn {
  return here ? "here" : "card";
}

/** The event a Do's edit is saved, and told, under (AFK-2732): AFK-2590's, since it is the same fact. */
export const TODO_EDITED_EVENT = "todo_edited_told";

/** Saved edits told as one message, naming each editor once, at the last edit's time. */
export function todoEditsSaid(ref: string, edits: DoMessage[]): Said & { saved: DoMessage[] } {
  const payloads = edits.map((m) => m.event.payload as { by?: string[]; editedAt?: string });
  const by = [...new Set(payloads.flatMap((p) => p.by ?? []))];
  const editedAt = payloads.map((p) => p.editedAt ?? "").sort().at(-1) || edits[edits.length - 1].createdAt;
  return {
    message: todoEditedByMessage(ref, by, editedAt),
    event: { type: TODO_EDITED_EVENT, payload: { todo: ref, by, editedAt, edits: edits.length } },
    saved: edits,
  };
}

/**
 * What an asker hears of what its holders settled (AFK-555): one message
 * per holder, since a role's answers and an origin's (AFK-589) are
 * attributed apart. `ref` is a Do's todo's, or the session's own where it
 * asked on no todo (AFK-7627), which never parks.
 */
export async function heldAnswersSaid(
  ref: string,
  untold: DeferredQuestion[],
  stillHeld: number,
  parks = true,
): Promise<{ message: PlatformText; event: { type: string; payload: unknown }; rows: DeferredQuestion[] }> {
  const byHolder = new Map<string, DeferredQuestion[]>();
  for (const q of untold) {
    // A role's as the todo's filer apart from its hop's (AFK-4718): what each sent on goes a different way.
    const key = q.heldFor === HELD_FOR_ORIGIN ? `origin:${q.deliveredTo}` : `${q.heldOrigin ? "filer" : "role"}:${q.heldFor}`;
    byHolder.set(key, [...(byHolder.get(key) ?? []), q]);
  }
  const groups = [...byHolder.values()];
  const message = joinedMessages(await Promise.all(groups
    .map(async (rows, i) => {
      const { label, origin } = await holderOf(rows[0]);
      return heldAnswersMessage(ref, label, rows, i === groups.length - 1 ? stillHeld : 0, origin, parks, rows[0].heldOrigin);
    })));
  const first = await holderOf(untold[0]);
  const event = {
    type: "held_answered",
    payload: {
      todo: ref,
      role: first.label,
      ...(first.origin ? { origin: true } : {}),
      answers: untold.map((q) => ({
        question: q.question,
        ...(q.roleForwarded ? { forwarded: true } : { labels: q.labels ?? [] }),
        ...(q.typed ? { typed: q.typed } : {}),
        ...(q.why ? { why: q.why } : {}),
      })),
    },
  };
  return { message, event, rows: untold };
}

export class OwedAnswers {


  /**
   * Claim answers told before they are handed over (AFK-654), so a second
   * delivery — while the first sends, or while its session spawns — never
   * tells them twice: what another delivery claimed first is left out. Told
   * to the session `to`, which is to hear them (AFK-9860).
   */
  async claimTold(answers: DeferredQuestion[], to: string, toldIn: string | null = null): Promise<DeferredQuestion[]> {
    const claimed: DeferredQuestion[] = [];
    for (const q of answers) if (await markDeferredTold(q.id, to, toldIn)) claimed.push(q);
    return claimed;
  }

  /**
   * What a Do is to hear of what the user answered of what it stored (AFK-528, AFK-588),
   * or null where nothing is untold.
   */
  async sittingAnswersFor(
    todo: Todo,
    claim: boolean,
    /** Answered on the Do's own page and told now (AFK-886). */
    here = false,
    /** The Do they are told to, where they are claimed (AFK-9860). */
    to: string | null = null,
  ): Promise<{ message: PlatformText; event: { type: string; payload: unknown }; rows: DeferredQuestion[]; toldIn?: string | null } | null> {
    const listed = await untoldDeferredAnswersFor(todo.id);
    const toldIn = claim && to ? toldInFor(to) : null;
    const untold = claim && to ? await this.claimTold(listed, to, toldIn) : listed;
    if (untold.length === 0) return null;
    const stillOpen = (await openDeferredQuestionsFor(todo.id)).length;
    const on = answeredOn(here);
    const dropped = await droppedBy(untold);
    const message = sittingAnswersMessage(todo.ref, untold, stillOpen, on, dropped);
    const event = { type: "sitting_answered", payload: { todo: todo.ref, ...answeredPayload(untold, dropped, on) } };
    return { message, event, rows: untold, toldIn };
  }

  /**
   * What a Do is to hear of what was held for it and has been settled
   * (AFK-555), or null where nothing is untold: one message per holder,
   * since a role's answers and an origin's (AFK-589) are attributed apart.
   */
  async heldAnswersFor(
    todo: Todo,
    claim: boolean,
    /** The Do they are told to, where they are claimed (AFK-9860). */
    to: string | null = null,
  ): Promise<{ message: PlatformText; event: { type: string; payload: unknown }; rows: DeferredQuestion[]; toldIn?: string | null } | null> {
    const listed = await untoldHeldAnswersFor(todo.id);
    const toldIn = claim && to ? toldInFor(to) : null;
    const untold = claim && to ? await this.claimTold(listed, to, toldIn) : listed;
    if (untold.length === 0) return null;
    return { ...(await heldAnswersSaid(todo.ref, untold, (await heldQuestionsFor(todo.id)).length)), toldIn };
  }

  /**
   * Whether a parked Do on this todo is owed answers it has not been told
   * (AFK-589): the sitting's, or a holder's. The ready sweep holds such a
   * revive rather than demoting it where its product's Ops policy refuses
   * new work, since its wait is met and only the limit stands in the way.
   */
  async owesAnswers(todoId: string): Promise<boolean> {
    return (
      (await untoldDeferredAnswersFor(todoId)).length > 0 ||
      (await untoldHeldAnswersFor(todoId)).length > 0 ||
      // Words saved for it are held the same way (AFK-1649).
      (await untoldDoMessagesFor(todoId)).length > 0
    );
  }

  /**
   * What a Do on this todo is owed and has not been told, as the messages
   * it hears them in — the sitting's, then a holder's, then each message
   * saved for it while it was parked, oldest first (AFK-1649) — for whatever
   * wakes it: the sweep's revive, a human's message, or a fresh Start
   * (AFK-625). Empty where nothing is owed.
   *
   * Claimed told as they are read (AFK-654): two wakes of the same Do at
   * once — the sweep's revive and a human's message — would otherwise both
   * read the same untold rows and tell them twice. The caller sends them,
   * and untells them where that fails (`untellOnFailure`).
   *
   * `held: false` leaves a holder's answers untold, for the revive after a
   * lost runner (AFK-9330): they answer the batch the lost call had out,
   * which the Do asks again and has back from that call (AFK-7558).
   *
   * `to` is the Do session they are told to (AFK-9860), whose runner hears
   * them once it begins a request after the tell.
   */
  async owedAnswersFor(todo: Todo, to: string, { held = true }: { held?: boolean } = {}): Promise<Owed[]> {
    const answers = [await this.sittingAnswersFor(todo, true, false, to), held ? await this.heldAnswersFor(todo, true, to) : null].filter((a) => a !== null);
    const saved: Owed[] = [];
    const edits: DoMessage[] = [];
    // Each message its own uuid (AFK-10649); the edits, told as one, share one.
    const editsIn = toldInFor(to);
    for (const m of await untoldDoMessagesFor(todo.id)) {
      const edit = m.event.type === TODO_EDITED_EVENT;
      const toldIn = edit ? editsIn : toldInFor(to);
      if (!(await markDoMessageTold(m.id, to, toldIn))) continue;
      // Edits made while it ran are told as one, as the live tell folds a burst (AFK-2732).
      if (edit) edits.push(m);
      else saved.push({ message: savedDoMessage(m), event: m.event, rows: [], saved: [m], toldIn });
    }
    if (edits.length > 0) saved.push({ ...todoEditsSaid(todo.ref, edits), rows: [], toldIn: editsIn });
    return [...answers, ...saved];
  }

  /**
   * What `doId`'s last runner was told and never heard, put back (AFK-9958,
   * AFK-9860): by the one record of it, the answers and saved words for its
   * todo told and not marked heard, since the runner never began a request
   * after them (`markHeard`), and what was told into its calls, recorded
   * lost. The sitting's answers and saved words are then told at this
   * start, and a holder's answers come back from the call asked again
   * (`settledFor`). Only for a Do that is not live, at its revive or the
   * start of the Do after it: a live one may still be about to hear what it
   * was told. How many went back.
   */
  async untellUnheard(todoId: string, doId: string): Promise<number> {
    // Only what the release before told, naming no session, is read by when the Do last began a turn.
    const lastTurn = await lastTurnBegun(doId);
    const back =
      (await untellUnheardTodoAnswers(todoId, doId, lastTurn)) + (await untellUnheardDoMessages(todoId, doId, lastTurn)) + (await loseUnheardCalls(doId));
    if (back > 0) log.info("session-manager", `${back} answers and saved words told to ${doId} were never heard, so they are told again`);
    return back;
  }

  /** Answers and saved words claimed told and never handed over are untold again, for whoever next reaches the Do. */
  async untellOnFailure<T>(owed: Untellable[], send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (e) {
      for (const a of owed) await untell(a);
      throw e;
    }
  }

  /**
   * Answers and saved words handed to `session` are untold again if it
   * never comes up (AFK-548), for whoever next reaches it to tell.
   */
  untellIfStartFails(session: LiveSessionFace, owed: Untellable): void {
    if (owed.rows.length === 0 && !owed.saved?.length) return;
    session.ifStartFails(async () => await untell(owed));
    // A start its account held never heard them either (AFK-4513).
    void session.startOutcome.then(async (outcome) => {
      if (!outcome.up && "held" in outcome) await untell(owed);
    }).catch((e) => log.error("session-manager", `could not put back what ${session.id}'s held start was told`, e));
  }

  /** The Do a parked todo would be revived as: its newest `do` row. */
  async parkedDoOf(todoId: string): Promise<HarnessSession | undefined> {
    return (await listSessionsFor("todo", todoId))
      .filter((s) => s.mode === "do")
      .at(-1);
  }
}

export const owedAnswers = new OwedAnswers();
