import type { Product } from "../domain/products";
import { declaredEnvironment } from "./declared";

/**
 * Where a Do of this product runs a copy of its branch to prove on (AFK-1860),
 * as its briefing and its Verify's name it: `pinned_copy` of the branch for a
 * product that declares an environment, which a cell fences as unlanded; its
 * own dev server where nothing is declared, or the declaration doesn't
 * parse. A Mac's afk sent a Do to a tier of its own clone instead, since its
 * copy ran as afk's own process, until AFK-2282.
 */
export async function proofPlaceOf(product: Product): Promise<"branch-copy" | "dev-server"> {
  return (await declaredEnvironment(product))?.spec ? "branch-copy" : "dev-server";
}
