import { listAllDeliveryTargets } from "./store/bound/deliveries";
import type { Product } from "./domain/products";
import { releaseTarget } from "./release-target";
import { holdScope, personsWaitHolds } from "./target-holds";

/**
 * The release target, where `target` is it or acts in its cluster on the
 * release train's product (AFK-14846), and a Delivery item on it holds
 * afk's own prepare (`prepareHold`). Null on any other product or target, a
 * terraform-job in that cluster among them, whose item holds no helm target
 * (`personsWaitHolds`, AFK-15276), and on a board naming no release target.
 * Read from the targets the store caches by table, so it costs no query while
 * they stand.
 */
export async function releaseClusterOf(product: Pick<Product, "id" | "slug">, target: string): Promise<string | null> {
  const train = releaseTarget();
  if (!train || train.product !== product.slug) return null;
  const targets = (await listAllDeliveryTargets()).filter((t) => t.productId === product.id);
  const release = targets.find((t) => t.name === train.target);
  const mine = targets.find((t) => t.name === target);
  if (!release || !mine) return null;
  const held = holdScope(product.id, mine) === holdScope(product.id, release) && personsWaitHolds(mine, release);
  return held ? train.target : null;
}
