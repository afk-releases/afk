/**
 * The e2e board's artefact to send for review (AFK-14973), for
 * `artefact-review.still.spec.ts`: the product *Sends an artefact*, whose
 * one artefact holds a diagram and names its place in Confluence, so Send
 * for review reads it and is ready to send.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { openConnection } from "../src/lib/store";
import { storeOver } from "../src/lib/store";

export const REVIEW_PRODUCT = "Sends an artefact";
export const REVIEW_ARTEFACT = "High-level design: order notifications";

export async function seedArtefactReview(connection: ReturnType<typeof openConnection>, clientId: string): Promise<{ productId: string; docId: string }> {
  const store = storeOver(connection);
  const product = await store.createProduct(REVIEW_PRODUCT, { clientId, ask: "Holds an artefact with a diagram to send for review (AFK-14973).", todoPrefix: "SAR" });
  const doc = await store.createDoc(
    { productId: product.id, artefact: true },
    REVIEW_ARTEFACT,
    [
      "An order raises an event, and the notifier sends it to the customer. Nothing here is real.",
      "",
      "```mermaid",
      "flowchart LR",
      "  order[Order] --> event[Event] --> notify[Notifier]",
      "```",
      "",
    ].join("\n"),
    "",
    null,
    { description: "How an order becomes a notification.", confluence: JSON.stringify({ space: "ARCH", parent: "123456" }) },
  );
  return { productId: product.id, docId: doc.id };
}
