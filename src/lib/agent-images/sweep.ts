import type { Product, ProductRepo } from "../domain/products";
import { onHub } from "../hub";
import { log } from "../log";

/**
 * What a landing builds (AFK-641; ADR 0061): on a hub, the cell that serves
 * the product's client builds its toolchain (AFK-1070), and the release
 * train afk's own release (AFK-638). Off a hub nothing builds (AFK-2282).
 */

/** What the lander calls once a landing reached main. Fire and forget: images never hold a landing. */
export function afterLanding(product: Product, repo: ProductRepo, sha: string): void {
  if (!onHub()) return;
  if (repo.toolchain) void buildAfterLanding(product).catch((e) => log.warn("images", "toolchain after landing", e));
  void import("../cells/release").then((m) => m.releaseAfterLanding(product, repo, sha)).catch((e) => log.warn("images", "release after landing", e));
}

async function buildAfterLanding(product: Product): Promise<void> {
  const { buildInCell, cellOfProduct } = await import("../cells/toolchains");
  const cellId = await cellOfProduct(product);
  if (cellId) await buildInCell(product, cellId);
}
