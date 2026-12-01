import type { ClockSpec } from "./clock";
import type { Product } from "./domain/products";
import { listProducts } from "./store/bound/products";
import { mirrorProduct } from "./mirror";
import { log } from "./log";

/**
 * The mirror sweep (AFK-2651): every five minutes, each unmanaged product's
 * repos fetched from its code host into their mirrors on afk's remote
 * (`mirror.ts`). An archived product is left as it stands.
 */
export const MIRROR_SWEEP_MS = 5 * 60_000;

export async function sweepMirrors(products: () => Promise<Product[]> = listProducts): Promise<number> {
  let fetched = 0;
  for (const product of await products()) {
    if (product.managed !== false || product.status === "archived") continue;
    try {
      fetched += (await mirrorProduct(product)).filter((s) => !s.error && !s.over).length;
    } catch (e) {
      log.warn("mirror", `${product.slug}: the mirror sweep failed: ${(e as Error).message}`);
    }
  }
  return fetched;
}

export const mirrorClock: ClockSpec = {
  name: "mirror sweep",
  everyMs: MIRROR_SWEEP_MS,
  tick: () => sweepMirrors(),
};
