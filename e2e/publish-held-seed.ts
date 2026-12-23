/**
 * The e2e board's artefact whose version names no place in Confluence
 * (AFK-14963), for `publish-held.still.spec.ts`: the product *Holds an
 * artefact to publish*, whose one artefact the publish dialog holds its
 * *Publish* for.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { openConnection } from "../src/lib/store";
import { storeOver } from "../src/lib/store";

export const HELD_PRODUCT = "Holds an artefact to publish";
export const HELD_ARTEFACT = "Checkout service overview";

export async function seedPublishHeld(connection: ReturnType<typeof openConnection>, clientId: string): Promise<{ productId: string; docId: string }> {
  const store = storeOver(connection);
  const product = await store.createProduct(HELD_PRODUCT, { clientId, ask: "Holds an artefact with no place in Confluence, whose publish is held (AFK-14963).", todoPrefix: "PUB" });
  const doc = await store.createDoc(
    { productId: product.id, artefact: true },
    HELD_ARTEFACT,
    "An order is priced, paid for and confirmed. Nothing here is real.",
    "",
    null,
    { description: "How an order moves through checkout." },
  );
  return { productId: product.id, docId: doc.id };
}
