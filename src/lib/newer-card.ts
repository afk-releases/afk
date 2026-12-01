import { cardSubject } from "./card-match";
import type { DeferredQuestion } from "./domain/cards";
import { cardsStoredSince } from "./store/bound/deferred-questions";

/**
 * The card on the same subject (`cardSubject`) that any session on the
 * product stored after this answered card was answered (AFK-3613), if
 * any: then that card, not this answer, is the user's latest word.
 */
export async function newerCardOn(q: DeferredQuestion): Promise<DeferredQuestion | null> {
  const card = q.card;
  if (!card || !q.answeredAt || !q.productId) return null;
  const subject = cardSubject(card.tool, card.proposal);
  return (await cardsStoredSince(q.productId, q.answeredAt)).find((o) => o.id !== q.id && o.card && cardSubject(o.card.tool, o.card.proposal) === subject) ?? null;
}
