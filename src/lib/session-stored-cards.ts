import { approvalsLapsed } from "./approvals";
import type { QuestionImages } from "./asset-ingest";
import { holdAccept } from "./card-claims";
import { matchStoredCards, sameCard } from "./card-match";
import { COMMAND_ANSWERS, CARD_ANSWERS, type DeferredQuestion } from "./domain/cards";
import { isRoleJob } from "./domain/sessions";
import type { Forwarded } from "./grill";
import { livePresence } from "./live-presence";
import { log } from "./log";
import { newerCardOn } from "./newer-card";
import { storedFields } from "./question-routes";
import { ROLE_COPY } from "./role-copy";
import { sessionFactory } from "./session-factories";
import { originRef } from "./session-rows";
import type { StoredCardId } from "./session-spec";
import { resolveSubject } from "./staged-subjects";
import { deferQuestion, unspentCardsFor, spendDeferredCard, claimedCardsFor, standingCardsFor } from "./store/bound/deferred-questions";
import { getTodo, getProduct } from "./store/bound/products";
import { getClient } from "./store/bound/clients";
import { getSession, listSessionsFor } from "./store/bound/sessions";
import { afkCallsOnAccept, proposalLine, type CardVerdict, CARD_HELD, CARD_MOVED, formatCardWaiting, withAfkCall } from "./stored-card";
import type { RequestCommandCall } from "./session-channels";
import type { AskQuestionSpec } from "./question-types";
import { askeeOf } from "./owners";
import { randomUUID } from "node:crypto";

/**
 * A session's questions, commands and cards stored for a user who is not
 * in its turn (AFK-528, AFK-890, AFK-891), and the verdict a stored card
 * left for the call it was about, moved out of `session-manager.ts` by
 * AFK-5222 (SM5 of AFK-5132's plan). The browser's half of a stored card
 * is `stored-card.ts`.
 */

/**
 * A stored command's row (AFK-890): its title as the question, the card's two
 * answers as its options — neither recommended, since nothing is premised on
 * either — and the call itself, which the card places.
 */
function storedCommandRow(productId: string, todoId: string | null, sessionId: string, input: RequestCommandCall) {
  return {
    productId,
    todoId,
    sessionId,
    question: input.title,
    options: [{ label: COMMAND_ANSWERS.ran }, { label: COMMAND_ANSWERS.notRun }],
    command: {
      title: input.title,
      why: input.why,
      command: input.command,
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      productId: input.productId,
      ref: input.ref,
      ...(input.then ? { then: input.then } : {}),
      ...(input.paste_back ? { pasteBack: true } : {}),
    },
  };
}

/**
 * A stored card's row (AFK-891): the proposal's one line as the question,
 * Accept and Decline as its options — neither recommended — and the
 * proposal, which the card draws and the identical call must match.
 */
function storedCardRow(productId: string, todoId: string | null, sessionId: string, tool: string, proposal: Record<string, unknown>) {
  return {
    productId,
    todoId,
    sessionId,
    question: proposalLine(tool, proposal),
    options: [{ label: CARD_ANSWERS.accept }, { label: CARD_ANSWERS.decline }],
    card: { tool, proposal },
  };
}

/**
 * What a stored row copies from a question as asked, but for a command the
 * ops manager placed (AFK-7220): that is stored as a command, answered Done
 * or Didn't, as one stored off-turn is.
 */
function userFields(q: AskQuestionSpec, images: QuestionImages) {
  // The person it is for (AFK-13842): only a row a person answers keeps it.
  const fields = { ...storedFields(q, images), toPerson: q.toPerson ?? null };
  return q.command ? { ...fields, options: [{ label: COMMAND_ANSWERS.ran }, { label: COMMAND_ANSWERS.notRun }] } : fields;
}

/** Who placed a routed command (AFK-7220): the role that forwarded it, as the role; null where nobody did. */
function placedBy(forwarded: Forwarded[], question: string): string | null {
  const by = forwarded.findLast((f) => f.question === question);
  if (!by?.by) return null;
  return by.role ? `the ${by.role}` : by.by;
}

/** Store a card, and read whether anybody can answer it (AFK-2912). */
async function storeCard(productId: string, todoId: string | null, sessionId: string, tool: string, proposal: Record<string, unknown>): Promise<StoredCardId> {
  const { id } = await deferQuestion(storedCardRow(productId, todoId, sessionId, tool, proposal));
  // A read that fails costs the warning, never the card.
  const nobody = await (async () => await sessionFactory("nobodyToAnswer")(productId, tool, proposal))().catch((e: unknown) => {
    log.error("session-manager", `could not read who answers card ${id}`, e);
    return null;
  });
  return { id, nobody };
}

export class SessionStoredCards {
  /** Whether the person a batch asks is in the session's turn, so it goes live rather than stored (AFK-13842). */
  private userPresent(sessionId: string, questions: AskQuestionSpec[]): boolean {
    return livePresence.askeePresent(sessionId, askeeOf(questions));
  }

  /** Whether the person a command or a card waits on, its work's owner, is in the session's turn (AFK-1040). */
  private ownerPresent(sessionId: string): boolean {
    return livePresence.userPresent(sessionId);
  }

  /**
   * A Do's questions that would card a user who is not in its turn, stored
   * instead (AFK-528; every product since AFK-588): each written as a
   * deferred question with who forwarded it and why, a stored card in the
   * Inbox. Null — the card holds the Do as before — where the user is in
   * this turn, where a card interrupts nothing.
   */
  async storeQuestions(
    doSessionId: string,
    todoId: string,
    questions: AskQuestionSpec[],
    forwarded: Forwarded[],
    images: QuestionImages = new Map(),
  ): Promise<string[] | null> {
    if (this.userPresent(doSessionId, questions)) return null;
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") return null;
    // A forward is labelled by the session's ref; the card names a role as the role.
    const sessions = await listSessionsFor("product", todo.productId);
    const refs = await Promise.all(await Promise.all(sessions.map(async (r) => await originRef(r))));
    const named = (label: string): string => {
      const row = sessions.find((_, i) => refs[i] === label);
      return row && isRoleJob(row.job) ? `the ${ROLE_COPY[row.job].self}` : label;
    };
    // One batch, a chain as the live one was (AFK-761).
    const batchId = randomUUID();
    for (const [position, q] of questions.entries()) {
      const by = forwarded.findLast((f) => f.question === q.question);
      await deferQuestion({
        productId: todo.productId,
        todoId: todo.id,
        sessionId: doSessionId,
        ...userFields(q, images),
        forwardedBy: by?.by ? named(by.by) : null,
        why: by?.why ?? null,
        batchId,
        position,
      });
    }
    return questions.map((q) => q.question);
  }

  /**
   * The questions of a session above a todo — an exploration, a pass
   * (AFK-284), a role (AFK-535) — that would card a user who is not in its
   * turn, stored instead (AFK-530; every product since AFK-588): the same
   * deferred question a Do's get, keyed on the session since it has no
   * todo, drawn as a stored card. The session ends
   * its turn and answers whatever reaches it next. Null — the card holds
   * the session as before — where the user is in this turn.
   */
  async storeOriginQuestions(
    sessionId: string,
    productId: string,
    questions: AskQuestionSpec[],
    images: QuestionImages = new Map(),
    forwarded: Forwarded[] = [],
  ): Promise<string[] | null> {
    if (this.userPresent(sessionId, questions)) return null;
    if (!await getProduct(productId)) return null;
    // One batch, a chain as the live one was (AFK-761).
    const batchId = randomUUID();
    for (const [position, q] of questions.entries()) {
      await deferQuestion({
        // What it is about (AFK-1231), checked when it was asked; one that
        // no longer resolves is stored without, as a carded one is.
        subject: await resolveSubject(productId, q.subject, sessionId).catch(() => null),
        productId,
        todoId: null,
        sessionId,
        ...userFields(q, images),
        // A command the ops manager placed (AFK-7220) names it as its sender.
        ...(q.command ? { forwardedBy: placedBy(forwarded, q.question) } : {}),
        batchId,
        position,
      });
    }
    return questions.map((q) => q.question);
  }

  /**
   * A client session's questions that would card a user who is not in its
   * turn (AFK-8606), stored as `storeOriginQuestions` stores a product
   * session's, keyed on the session and naming its client, since it has no
   * product. Null where the user is in this turn, or the client is gone.
   */
  async storeClientQuestions(
    sessionId: string,
    clientId: string,
    questions: AskQuestionSpec[],
    images: QuestionImages = new Map(),
  ): Promise<string[] | null> {
    if (this.userPresent(sessionId, questions)) return null;
    if (!await getClient(clientId)) return null;
    // One batch, a chain as the live one was (AFK-761).
    const batchId = randomUUID();
    for (const [position, q] of questions.entries()) {
      await deferQuestion({
        productId: null,
        clientId,
        todoId: null,
        sessionId,
        ...userFields(q, images),
        batchId,
        position,
      });
    }
    return questions.map((q) => q.question);
  }

  /**
   * A Do's `request_command` that would card a user who is not in its turn,
   * stored instead (AFK-890): a deferred question carrying the command,
   * answered Done or Didn't on its card, and delivered as a stored
   * question's answer is. Its id, or null — the card holds the Do as before
   * — where the user is in this turn or the todo is not open.
   */
  async deferCommand(doSessionId: string, todoId: string, input: RequestCommandCall): Promise<string | null> {
    if (this.ownerPresent(doSessionId)) return null;
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") return null;
    return (await deferQuestion(storedCommandRow(todo.productId, todo.id, doSessionId, input))).id;
  }

  /**
   * An exploration's, a pass's or a role's `request_command` that would
   * card a user who is not in its turn, stored instead (AFK-890), keyed on
   * its session as its questions are. Null where the user is in this turn.
   */
  async deferOriginCommand(sessionId: string, productId: string, input: RequestCommandCall): Promise<string | null> {
    if (this.ownerPresent(sessionId)) return null;
    if (!await getProduct(productId)) return null;
    return (await deferQuestion(storedCommandRow(productId, null, sessionId, input))).id;
  }

  /**
   * A Do's card that would hold a user who is not in its turn (AFK-891),
   * stored instead: a deferred question carrying the proposal, answered
   * Accept or Decline on its card and delivered as a stored question's
   * answer is. Its id, or null — the card holds the Do as before — where the
   * user is in this turn or the todo is not open.
   */
  async deferCard(doSessionId: string, todoId: string, tool: string, proposal: Record<string, unknown>): Promise<StoredCardId | null> {
    if (this.ownerPresent(doSessionId)) return null;
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") return null;
    return await storeCard(todo.productId, todo.id, doSessionId, tool, proposal);
  }

  /** An exploration's, a pass's or a role's card, stored as `deferCard` stores a Do's (AFK-891). */
  async deferOriginCard(sessionId: string, productId: string, tool: string, proposal: Record<string, unknown>): Promise<StoredCardId | null> {
    if (this.ownerPresent(sessionId)) return null;
    if (!await getProduct(productId)) return null;
    const stored = await storeCard(productId, null, sessionId, tool, proposal);
    if (!stored || !afkCallsOnAccept(tool, proposal)) return stored;
    // A role's Delivery item: afk's tick makes its call on an Accept, which wakes the role only where afk leaves it the call (AFK-12333).
    return isRoleJob((await getSession(sessionId))?.job) ? { ...stored, afkCalls: true } : stored;
  }

  /**
   * The verdict a stored card left for this exact call (AFK-891), spent once:
   * an Accept lets the call through without a card, and a Decline is the
   * live card's no. Null where no answer waits for it, and the call is put
   * on a card as usual. Where an Accept of the same kind waits that this
   * call does not match, what it changes has moved since it was proposed or
   * the call differs: nothing runs, the Accept is spent, and the call is
   * refused, so the session reads it as it stands and proposes again. An
   * approval card's Accept whose approvers have since left its group is
   * spent as a refusal saying so (AFK-1041).
   *
   * An Accept is held, not spent, by the call that takes it (AFK-2452): the
   * verdict's `held` spends it in the transaction of the write it licensed,
   * and puts it back where the call ends without one. An identical call
   * while another holds it is refused, and stores no second card.
   */
  async takeStoredCard(
    sessionId: string,
    todoId: string | null,
    tool: string,
    proposal: Record<string, unknown>,
    role: { productId: string; jobs: string[] } | null = null,
  ): Promise<CardVerdict | null> {
    const by = { todoId, sessionId };
    const mine = await unspentCardsFor(by);
    let { same, void: moved } = matchStoredCards(mine, tool, proposal);
    // A role is one asker across its sessions (AFK-2784): an earlier session's
    // answer to exactly this call is this call's too, unless a newer card on
    // its subject has been stored since, which is what the user decides now
    // (AFK-3613's rule). Another session's card is only ever taken, never
    // voided: it may be about a proposal this session never made.
    if (!same && role) {
      const others = (await unspentCardsFor({ ...by, role })).filter((q) => !mine.some((m) => m.id === q.id));
      const theirs = matchStoredCards(others, tool, proposal).same;
      if (theirs && !(await this.newerCardOn(theirs))) same = theirs;
    }
    if (same) {
      if ((same.labels ?? []).includes(CARD_ANSWERS.accept)) {
        const held = await holdAccept(same.id);
        if (!held) throw new Error(CARD_HELD);
        // An approval stands only while enough of its approvers are still in
        // its group, re-read now (AFK-1041, ADR 0079).
        // A read that throws puts it back, as a call ending before its write does.
        const short = await approvalsLapsed(same).catch(async (e: unknown) => {
          await held.release();
          throw e;
        });
        if (short) {
          await held.void();
          return { approved: false, reason: short };
        }
        return { approved: true, held, ...(same.answeredAt ? { acceptedAt: same.answeredAt } : {}), ...(same.answeredBy ? { by: same.answeredBy } : {}) };
      }
      // A Decline is the no however many calls read it.
      await spendDeferredCard(same.id);
      return same.typed ? { approved: false, reason: same.typed } : { approved: false };
    }
    // Held by another call right now: that call's outcome is the answer, not a second card.
    const holding = (await claimedCardsFor({ ...by, role })).some((q) => q.card?.tool === tool && sameCard(tool, q.card.proposal, proposal));
    if (holding) throw new Error(CARD_HELD);
    // Only cards about the same thing are touched (AFK-3074): an Accept this call no longer
    // matches is void, and a Decline of what it was asks nothing of this call. A held Accept
    // is never among them: it is read as spent while its call runs.
    let voided = false;
    for (const q of moved) {
      if (await spendDeferredCard(q.id) && (q.labels ?? []).includes(CARD_ANSWERS.accept)) voided = true;
    }
    if (voided) throw new Error(CARD_MOVED);
    // Exactly this call already waits on the user's card, stored by this session or an
    // earlier one of its role (AFK-2784): the user is asked once.
    if (role) {
      const waiting = (await standingCardsFor({ ...by, productId: role.productId, role })).find(
        (q) => q.answeredAt === null && q.card?.tool === tool && sameCard(tool, q.card.proposal, proposal),
      );
      if (waiting) return waitingVerdict(waiting.id, tool, proposal);
    }
    return null;
  }

  /** The card on the same subject stored since this one was answered (`newer-card.ts`). */
  newerCardOn(q: DeferredQuestion): Promise<DeferredQuestion | null> {
    return newerCardOn(q);
  }
}

/** What an identical call reads while its role's card waits (AFK-2784): a role's Delivery item in afk's call's words (AFK-12333). */
function waitingVerdict(id: string, tool: string, proposal: Record<string, unknown>): CardVerdict {
  const note = formatCardWaiting(id, proposalLine(tool, proposal));
  return { approved: false, stored: afkCallsOnAccept(tool, proposal) ? withAfkCall(note) : note };
}

export const sessionStoredCards = new SessionStoredCards();
