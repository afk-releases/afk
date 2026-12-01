/**
 * A stored card's Accept, held by the call that took it until the write it
 * licensed (AFK-2452). Spent the moment the identical call found it, an
 * Accept was used up by a call a restart cut off before it ran anything: on
 * 24 Oct 2026 an Install now landed between `takeStoredCard` and a hub-bundle
 * delivery's move to running, and the retried call found it spent and stored
 * a second card. Now the call claims it under this server's name, the claim
 * is cleared in the transaction of the write, and a call that ends without
 * writing puts it back; so does the takeover after a restart, for whatever a
 * previous lifetime held.
 */
import { claimDeferredCard, releaseDeferredClaim, releaseStaleCardClaims, spendDeferredClaim } from "./store/bound/deferred-questions";
import { HOLDER } from "./leader-holder";
import type { HeldAccept } from "./stored-card";
import type { InFlightKind } from "./takeover-types";

const g = globalThis as unknown as { __afkCardHolder?: string };

/**
 * This process, as a claim names it: leader.ts's `HOLDER`, kept on
 * `globalThis` so every bundle that evaluates this module claims and
 * releases under one name.
 */
export const CARD_HOLDER: string = (g.__afkCardHolder ??= HOLDER);

/** Claim a stored card's Accept for one call; null where another call took or spent it first. */
export async function holdAccept(id: string, holder = CARD_HOLDER): Promise<HeldAccept | null> {
  if (!await claimDeferredCard(id, holder)) return null;
  let settled = false;
  return {
    async spendWith(write) {
      if (settled) return await write();
      const out = await spendDeferredClaim(id, holder, write);
      settled = true;
      return out;
    },
    async void() {
      if (settled) return;
      settled = true;
      await spendDeferredClaim(id, holder, async () => {}).catch(() => {});
    },
    async release() {
      if (settled) return;
      settled = true;
      await releaseDeferredClaim(id, holder);
    },
  };
}

/**
 * Accepts a previous lifetime held (AFK-2452), put back unspent: its call
 * never reached its write, or the write's transaction would have cleared the
 * claim. First of the kinds, before any kind can start work that takes one.
 * On a hub it runs only as a leader takes the lease, never at a standby's
 * boot, which would free the live leader's claims.
 */
export const cardClaimsInFlight: InFlightKind = {
  name: "stored cards' accepts",
  on: "both",
  takeOver: async () => ({ resumed: await releaseStaleCardClaims(CARD_HOLDER), lost: 0 }),
};
