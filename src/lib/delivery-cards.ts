import { listAllOpenDeferredQuestions } from "./store/bound/deferred-questions";
import { askerKey } from "./store/inbox-cutover";
import type { DeferredQuestion } from "./domain/cards";

/* ---------------------------------------------------------------------------
 * The Deliveries stored in a person's Inbox, by target and version: what
 * Releases' gates name as `your approval` and what a version's line names
 * as waiting on approval in the Inbox (AFK-9690), read once for both.
 * ------------------------------------------------------------------------- */

const DELIVERY_CARD = "mcp__harness__delivery";

/** A Delivery stored for a person: its target, its version, and the key its Inbox item opens by. */
export interface DeliveryCard {
  target: string;
  version: string;
  key: string;
}

/** The stored Deliveries among open questions. */
export function deliveryCards(open: DeferredQuestion[]): DeliveryCard[] {
  return open.flatMap((q) => {
    const p = q.card?.tool === DELIVERY_CARD ? q.card.proposal : null;
    if (!p || p.kind !== "delivery" || typeof p.target !== "string" || typeof p.version !== "string") return [];
    return [{ target: p.target, version: p.version, key: askerKey(q) }];
  });
}

/** A product's open questions, from the one read across every product, kept until its table is written (AFK-2129). */
export const openQuestionsOf = async (productId: string): Promise<DeferredQuestion[]> => (await listAllOpenDeferredQuestions()).filter((q) => q.productId === productId);
