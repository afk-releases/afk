import { currentDeckForProduct, listSlidesForDeck, markDeckAnnounced } from "./store/bound/decks";
import { getProduct } from "./store/bound/products";
import { assemblyState, type AssemblyState, type DemoDeck } from "./domain/demo-deck";
import { notifyDemoDeck } from "./push";

/**
 * The push for a demo that couldn't be prepared (AFK-382, AFK-446): sent at
 * once, once per deck, `announced_at` being stamped before the send so two
 * callers racing cannot both buzz.
 *
 * A ready demo is an Inbox item (AFK-685) and pushes as one (AFK-686), at
 * the demo hour where it was prepared ahead of it (`inbox-push.ts`). A
 * failed preparation is no Inbox item, but the user still wants to know the
 * demo won't happen, so its push stays here.
 *
 * Its own module rather than the sweep's, so the session manager can call
 * it the moment a rest settles an assembly without importing the sweep,
 * which imports the session manager. The sweep's tick calls it too.
 */

/** Whether this deck is due its push at `now`: only one whose preparation failed. */
export function announcementDue(deck: DemoDeck, _now: Date): AssemblyState | null {
  if (deck.announcedAt || !deck.assemblySessionId) return null;
  const state = assemblyState(deck);
  return state.state === "failed" ? state : null;
}

/** Announce a product's current deck if its preparation failed. A superseded deck is never announced. */
export async function announceDemo(productId: string, now: Date = new Date()): Promise<void> {
  const product = await getProduct(productId);
  const deck = await currentDeckForProduct(productId);
  if (!product || !deck) return;
  const state = announcementDue(deck, now);
  if (state && await markDeckAnnounced(deck.id)) {
    await notifyDemoDeck(product, deck, state, (await listSlidesForDeck(deck.id)).length);
  }
}
