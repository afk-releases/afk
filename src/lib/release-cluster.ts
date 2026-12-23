import { listAllDeliveryTargets } from "./store/bound/deliveries";
import type { Product } from "./domain/products";
import { releaseTarget } from "./release-target";
import { holdScope } from "./target-holds";

/**
 * The release target, where `target` is it or acts in its cluster on the
 * release train's product (AFK-14846): a Delivery item on such a target
 * holds afk's own prepare (`prepareHold`). Null on any other product or
 * target, and on a board naming no release target. Read from the targets
 * the store caches by table, so it costs no query while they stand.
 */
export async function releaseClusterOf(product: Pick<Product, "id" | "slug">, target: string): Promise<string | null> {
  const train = releaseTarget();
  if (!train || train.product !== product.slug) return null;
  const targets = (await listAllDeliveryTargets()).filter((t) => t.productId === product.id);
  const release = targets.find((t) => t.name === train.target);
  const mine = targets.find((t) => t.name === target);
  return release && mine && holdScope(product.id, mine) === holdScope(product.id, release) ? train.target : null;
}
