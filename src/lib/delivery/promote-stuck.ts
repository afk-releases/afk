import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import { opsHeard, tellOpsManager, type OpsTell } from "../ops-tell";
import { getSetting, setSetting } from "../store/bound/settings";
import { withStamp } from "../told-stamp";
import { stuckPromotionTask } from "../wakes";

/**
 * The ops manager told once of afk's own evaluation that stays held by a
 * line only an evaluating call lifts (AFK-12481), where afk's evaluation of
 * it again at the same version was refused or its tries there are spent.
 *
 * Once for each evaluation: the setting names the last one told for its
 * target, claimed before the words and given back where nobody heard them.
 * The claim rides on the event as a `setting` stamp, as `proof-spend.ts`'s
 * does, so a restart that ends the woken ops manager before its first turn
 * puts it back (`lost-tells.ts`), and the next tick tells again. On a
 * product with no ops manager on, the claim alone stands, so the caller's
 * log line is said once.
 */

/** The setting that names the evaluation last told of for a target. */
export const stuckKey = (productId: string, target: string) => `afk_promotion_stuck:${productId}/${target}`;

/** Tell the ops manager once of `d`: whether this call claimed it, so the caller logs it once. */
export async function tellStuckPromotion(product: Product, d: Pick<Delivery, "id" | "target" | "version">, { line, why }: { line: string; why: string }, tell: OpsTell = tellOpsManager): Promise<boolean> {
  const key = stuckKey(product.id, d.target);
  const before = await getSetting(key);
  if (before === d.id) return false;
  await setSetting(key, d.id);
  if (!product.rolesOn.includes("ops_manager")) return true;
  await tell(
    product.id,
    { key: `afk-promotion-stuck:${d.target}`, label: "afk's promotion held" },
    async () => ({
      message: stuckPromotionTask({ productName: product.name, target: d.target, version: d.version, deliveryId: d.id, line, why }),
      event: withStamp("afk_promotion_stuck", { target: d.target, version: d.version, delivery: d.id, line }, { kind: "setting", key, value: d.id }),
    }),
    async (r) => {
      if (!opsHeard(r)) await setSetting(key, before ?? "");
    },
  );
  return true;
}
