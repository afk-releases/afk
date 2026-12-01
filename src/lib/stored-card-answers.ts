import { actorOf } from "./actor";
import { againstRecommendation, droppedReason, recommendedLabel } from "./deferred-questions";
import { answerDeferredQuestion, deferredBatch, getDeferredQuestion, withdrawDeferredQuestion } from "./store/bound/deferred-questions";
import { getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { isDraftCard, settleDraftAnswer } from "./loose-end-drafts";
import { CARD_ANSWERS, type DeferredQuestion } from "./domain/cards";

/*
 * A person's answer to a stored card, from the Inbox or the session's card
 * (AFK-588), above `deferred-questions.ts` (AFK-6048).
 */

/**
 * The user's answer to a stored card (AFK-588), recorded on its question:
 * the card's own option labels, and any words typed into Other. Null where
 * it is not an open card, the pick is empty, or a label is not one of its
 * options. Delivering it to the session that asked is the caller's.
 */
export async function answerStoredCard(
  id: string,
  labels: string[],
  typed: string | null,
  person: string | null = null,
  /** Where Proof session answers (AFK-9601): the ref the proxy handed on of the session whose steps pressed. */
  pressedBy: string | null = null,
): Promise<DeferredQuestion | null> {
  const q = await getDeferredQuestion(id);
  if (!q || q.answeredAt || q.withdrawnAt || q.heldFor || q.awaitsPremise) return null;
  const known = new Set(q.options.map((o) => o.label));
  if (labels.some((l) => !known.has(l))) return null;
  if (labels.length === 0 && !typed) return null;
  if (!q.multiSelect && labels.length > 1) return null;
  await gateOfCard(q, labels, typed, { person, pressedBy });
  const answered = await answerInChain(q, labels, typed, person, pressedBy);
  // A drafted loose end's answer is the platform's to act on (AFK-1162): the
  // Do that drafted it has closed, and nothing revives it for this.
  if (answered && isDraftCard(answered)) await settleDraftAnswer(answered);
  return answered;
}

/**
 * An approval card's gate (AFK-1041, ADR 0079): only its approver group may
 * press it, and an Accept goes ahead once enough different people in the
 * group have given one. Throws `GateHeld` where it holds the press back.
 */
async function gateOfCard(q: DeferredQuestion, labels: string[], typed: string | null, by: { person: string | null; pressedBy: string | null }): Promise<void> {
  if (!q.card) return;
  const { cardVote, heldBack } = await import("./approvals");
  const on = q.todoId ? ((await getTodo(q.todoId))?.ref ?? null) : ((await getSession(q.sessionId))?.ref ?? null);
  heldBack(
    await cardVote({
      key: `card:${q.id}`,
      tool: q.card.tool,
      proposal: q.card.proposal,
      productId: q.productId,
      on,
      person: await actorOf(by.person),
      approve: labels.includes(CARD_ANSWERS.accept),
      note: typed,
      pressedBy: by.pressedBy,
    }),
  );
}

/**
 * Record an answer, and drop what it leaves unasked (AFK-761): a stored
 * batch is a chain, as a live one is (ADR 0005), each question after the
 * first premised on the recommended answer to the one before, and held
 * unseen until that answer is given (AFK-1581). An answer that goes against
 * that recommendation withdraws the batch's questions after it, which were
 * never open, saying what they assumed. Wherever
 * the answer lands — the Inbox or the session's card — it comes through
 * here.
 */
async function answerInChain(
  q: DeferredQuestion,
  labels: string[],
  typed: string | null,
  person: string | null,
  pressedBy: string | null = null,
): Promise<DeferredQuestion | null> {
  const answered = await answerDeferredQuestion(q.id, labels, typed, person, await actorOf(person), pressedBy);
  if (!answered) return null;
  const recommended = recommendedLabel(answered);
  if (answered.batchId === null) return answered;
  // Its premise held, so the next question opens as a card (AFK-1581).
  if (recommended === null || !againstRecommendation(answered)) return answered;
  const reason = droppedReason(recommended, labels, typed);
  for (const later of await deferredBatch(answered.batchId)) {
    if ((later.position ?? 0) <= (answered.position ?? 0) || later.answeredAt || later.withdrawnAt) continue;
    await withdrawDeferredQuestion(later.id, reason);
  }
  return answered;
}
