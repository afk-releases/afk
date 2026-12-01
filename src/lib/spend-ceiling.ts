import { getSpendCeiling, listSpendCeilings, setSpendCeilingCap, setSpendCeilingReading } from "./store/bound/spend-ceilings";
import { spendTotal } from "./store/bound/spend";
import { meteredExcess } from "./store/bound/gateway-log";
import { type SpendCeilingRow } from "./store/spend-ceilings";

/**
 * The per-product weekly spend ceiling (AFK-342, part 7 of AFK-335's plan),
 * in `spend_ceilings` since AFK-1139 took it out of the limits register: a
 * cap the user sets on the product's Settings, and a reading the ready sweep
 * refreshes every tick. A ceiling at or past its cap is a hard stop: the
 * sweep starts no new work on the product.
 *
 * **Rolling seven days, not a calendar week** (grilled with AFK-334
 * 2026-09-22): `spendTotal` over `[now - 7d, now)` on every check, so the
 * block lifts on its own as old spend ages out — no reset day, no
 * timezone, no boundary recompute. The ceiling is an allocation of a
 * monthly budget in any case, so a calendar week would be false precision.
 */

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** How old an unchanged reading may grow before it is written again. */
const UNCHANGED_REWRITE_MS = 60 * 60 * 1000;

/** One millisecond after `iso` — how `spendTotal`'s exclusive `to` is made inclusive of `iso` itself (`limit-readings.ts`'s idiom). */
function afterIso(iso: string): string {
  return new Date(Date.parse(iso) + 1).toISOString();
}

/** This product's ceiling, if anyone has ever set one. Null before that — no ceiling, nothing to show. */
export async function spendCeilingFor(productId: string): Promise<SpendCeilingRow | null> {
  return await getSpendCeiling(productId);
}

/** Set (or clear, with `null`) this product's weekly ceiling: the user's, through the product's Settings. */
export async function setSpendCeiling(productId: string, capUsd: number | null): Promise<SpendCeilingRow> {
  return await setSpendCeilingCap(productId, capUsd);
}

/**
 * Recompute one product's reading from the ledger and the gateway's meter
 * and write it back. Cheap — two indexed queries over the local store — so
 * this runs on every ready-sweep tick. A no-op where the product has no
 * ceiling at all.
 */
export async function refreshSpendCeiling(
  productId: string,
  now: string = new Date().toISOString(),
): Promise<SpendCeilingRow | null> {
  const existing = await spendCeilingFor(productId);
  if (!existing) return null;
  const from = new Date(Date.parse(now) - WEEK_MS).toISOString();
  // `to` is exclusive (`at < @to`, `spend.ts`'s `rollupSpend`), so a row
  // recorded in the same instant as `now` — routine in a fast test, and not
  // impossible in production — needs one millisecond of slack to be seen.
  const ledger = await spendTotal({ productId, from, to: afterIso(now) });
  // And whatever the gateway metered past what the product's sessions' pods
  // reported (AFK-5730): the ceiling never rests on a pod's own word.
  const [excess] = await meteredExcess([{ from, to: afterIso(now), productId }]);
  const costUsd = ledger.costUsd + excess;
  // The ready sweep asks every 15 s, and the reading mostly stands: an
  // unchanged one is written only once it is an hour old, and otherwise not
  // at all (AFK-718).
  if (
    existing.readingUsd === costUsd &&
    existing.readAt !== null &&
    Date.parse(now) - Date.parse(existing.readAt) < UNCHANGED_REWRITE_MS
  ) {
    return existing;
  }
  return await setSpendCeilingReading(productId, costUsd, now);
}

/** Every product carrying a ceiling — what the sweep refreshes each tick. */
export async function spendCeilingProductIds(): Promise<string[]> {
  return (await listSpendCeilings()).map((c) => c.productId);
}
