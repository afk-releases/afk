import type { LoadProofSpend } from "../load-spec";
import type { Product } from "../domain/products";
import { log } from "../log";
import { opsHeard, tellOpsManager, type OpsTell } from "../ops-tell";
import { getSetting, setSetting } from "../store/bound/settings";
import { withStamp } from "../told-stamp";
import { proofSpendNearLimitOpsTask } from "../wakes";

/**
 * The ops manager told before a staging place's release proof key runs out
 * (AFK-11646). A load run on the place reports the proof's account's month
 * on the place's own ledger against the key's monthly limit (`afk-soak:
 * proof-spend`, `load-spec.ts`), and the hub tells its ops manager once that
 * month reaches {@link WARN_SHARE} of the limit, or, at the pace of the 72
 * hours before the reading, the limit is {@link LEAD_DAYS} days or fewer
 * away: early enough to bring a raise to a person before the key stops the
 * proof, and with it every release.
 *
 * Once for each place, month and limit: a raised limit can be told again in
 * the same month, and a new month starts untold. A reading of a month that
 * has ended tells nothing. afk reads no Console, so spend on the key from
 * outside the place's ledger goes unseen, and the words say so.
 *
 * The claim rides on the event as a `setting` stamp (AFK-11851), so a
 * restart that ends the woken ops manager before its first turn puts it
 * back (`lost-tells.ts`), and the next load run's reading tells again.
 */

export const WARN_SHARE = 0.8;
export const LEAD_DAYS = 3;

/** Whether a reading at `now` is due a tell, and the days left at its pace (null where it spent nothing of late). Pure, for the suite. */
export function spendWarning(spend: LoadProofSpend, now: Date): { due: boolean; daysLeft: number | null } {
  if (spend.month !== now.toISOString().slice(0, 7) || spend.limitUsd <= 0) return { due: false, daysLeft: null };
  const perDay = spend.last72hUsd / 3;
  const daysLeft = perDay > 0 ? Math.max(0, spend.limitUsd - spend.usd) / perDay : null;
  return { due: spend.usd >= spend.limitUsd * WARN_SHARE || (daysLeft !== null && daysLeft <= LEAD_DAYS), daysLeft };
}

/** The setting that holds the month and limit last told for `target`. */
export const toldKey = (target: string) => `release_proof_spend_told:${target}`;

/** Tell the ops manager once of a proof key near its limit, where a load run on `target` reported one due. Never throws. */
export async function tellProofSpend(product: Product, target: string, spend: LoadProofSpend | null, { now = new Date(), tell = tellOpsManager }: { now?: Date; tell?: OpsTell } = {}): Promise<void> {
  try {
    if (!spend || !product.rolesOn.includes("ops_manager")) return;
    const { due, daysLeft } = spendWarning(spend, now);
    if (!due) return;
    const stamp = `${spend.month}:${spend.limitUsd.toFixed(2)}`;
    const before = await getSetting(toldKey(target));
    if (before === stamp) return;
    // Claimed before the words, and given back where nobody heard them.
    await setSetting(toldKey(target), stamp);
    const words = proofSpendNearLimitOpsTask(target, spend, daysLeft);
    await tell(
      product.id,
      { key: `proof-spend:${target}`, label: "Release proof key near its limit" },
      async () => ({ message: words, event: withStamp("proof_spend_near_limit", { target, ...spend }, { kind: "setting", key: toldKey(target), value: stamp }) }),
      async (r) => {
        if (!opsHeard(r)) await setSetting(toldKey(target), before ?? "");
      },
    );
    log.info("soak", `${product.slug}'s ops manager told that ${target}'s proof key stands at $${spend.usd.toFixed(2)} of $${spend.limitUsd.toFixed(2)}`);
  } catch (e) {
    log.warn("soak", `the ops manager wasn't told of ${target}'s proof key near its limit: ${(e as Error).message}`);
  }
}
