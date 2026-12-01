/**
 * Deliveries whose confirming call waits on a person's live item, in this
 * process (AFK-7403). The call waits off its target's queue meanwhile, so the
 * item holds the target, and its cluster, as a stored one does (`holds`'s
 * `card`); a session's second call on the same delivery joins the open item
 * rather than raising another; and once another call takes the delivery on,
 * such as a person's Install now, the item is dropped. The leader serves
 * every call, so its process holds every open item.
 */
export interface LiveItem {
  /** Aborted to drop the item from the session's slot. */
  stop: AbortController;
  /** How the call that opened it ends, for a call that joins it. */
  done: Promise<unknown>;
}

const open = ((globalThis as unknown as { __afkLiveDeliveryItems?: Map<string, Set<LiveItem>> }).__afkLiveDeliveryItems ??= new Map<string, Set<LiveItem>>());

/** Note an item open on `deliveryId`; the function returned notes it closed. */
export function openLiveItem(deliveryId: string, item: LiveItem): () => void {
  open.set(deliveryId, (open.get(deliveryId) ?? new Set()).add(item));
  return () => {
    const left = open.get(deliveryId);
    left?.delete(item);
    if (left?.size === 0) open.delete(deliveryId);
  };
}

/** The item open on a delivery, the earliest where two are, or null. */
export function liveItemOn(deliveryId: string): LiveItem | null {
  return open.get(deliveryId)?.values().next().value ?? null;
}

/** Drop every item open on a delivery but `except`: the delivery has left `evaluated` under them. */
export function dropLiveItems(deliveryId: string, except?: LiveItem): void {
  for (const item of open.get(deliveryId) ?? []) if (item !== except) item.stop.abort();
}
