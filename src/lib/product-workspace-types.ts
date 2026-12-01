/**
 * Why a repo's checkout couldn't be given back, declared below
 * `product-workspace.ts` so the wakes that word it take the type without
 * reaching above themselves (AFK-5216).
 */

/** Why the sweep can't make a repo's checkout from afk's remote (AFK-3943): stable, so it is told once. */
export type CheckoutRefusal =
  /** afk's remote has no bare repo for it, or one with no main. */
  | { reason: "no-main" }
  /** Its bare repo's main shares no history with its git of record's: likely another repo's, left at this name. */
  | { reason: "unrelated" }
  | { reason: "failed"; error: string };
