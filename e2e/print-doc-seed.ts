/**
 * The e2e board's document to print (AFK-13840), for `print-doc.still.spec.ts`:
 * the product *Prints a document*, whose one document holds a table, a code
 * block and a mermaid diagram, as the printed page is to show them.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { openConnection } from "../src/lib/store";
import { storeOver } from "../src/lib/store";

export const PRINT_PRODUCT = "Prints a document";
export const PRINT_DOC = "How a receipt reaches the till";

export async function seedPrintDoc(connection: ReturnType<typeof openConnection>, clientId: string): Promise<{ productId: string; docId: string }> {
  const store = storeOver(connection);
  const product = await store.createProduct(PRINT_PRODUCT, { clientId, ask: "Holds a document to print, with a table, a code block and a diagram (AFK-13840).", todoPrefix: "PRD" });
  const doc = await store.createDoc(
    { productId: product.id },
    PRINT_DOC,
    [
      "A receipt is drawn on the server and sent to the till that took the order. Nothing here is real.",
      "",
      "## The path",
      "",
      "```mermaid",
      "flowchart LR",
      "  order[Order closed] --> draw[Receipt drawn]",
      "  draw --> queue[Print queue]",
      "  queue --> till[The till's printer]",
      "```",
      "",
      "## What each part keeps",
      "",
      "| Part | Keeps | For how long |",
      "| --- | --- | --- |",
      "| Receipt | The lines, the total and the tax | Seven years |",
      "| Print queue | Each job until the till answers | An hour |",
      "| Till | Nothing once printed | — |",
      "",
      "## Sending one by hand",
      "",
      "```sh",
      "curl -X POST https://till.example.test/api/receipts/print --data '{\"receipt\": \"r_0123456789abcdef\", \"copies\": 1, \"printer\": \"front-counter\", \"cut\": true}'",
      "```",
      "",
      "A till that doesn't answer within the hour leaves the job in the queue, and the receipt reads *not printed*.",
    ].join("\n"),
    // At the tree's top, where a fresh page shows it: a folder opens collapsed.
    "",
    null,
    { description: "The path a receipt takes from a closed order to paper, and what each part keeps." },
  );
  return { productId: product.id, docId: doc.id };
}
