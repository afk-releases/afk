/**
 * The e2e board's four-step Ask (AFK-11179), for `ask-circle-line.spec.ts`:
 * the product *Ask lines*, holding one open Ask whose steps open on a
 * paragraph, one wrapping past a phone's line and one with a fenced
 * command after its first paragraph, the first ticked, so the circle
 * beside each step, numbered or ticked, can be measured against the step's
 * first line.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { Store } from "../src/lib/store";

export const ASK_LINES_PRODUCT = "Ask lines";
export const ASK_LINES_TITLE = "Read the till's printer line";

type SeedStore = Pick<Store, "createProduct" | "createTodo" | "fileHold" | "tickAskStep">;

export async function seedAskLines(store: SeedStore, clientId: string): Promise<void> {
  const product = await store.createProduct(ASK_LINES_PRODUCT, { clientId, ask: "Holds a four-step Ask whose circles are measured against their lines (AFK-11179).", todoPrefix: "ASL" });
  const waiting = await store.createTodo(product.id, "Print the kitchen's tickets on the new printer", { creator: "human" });
  const { hold } = await store.fileHold({
    productId: product.id,
    hold: "ask",
    title: ASK_LINES_TITLE,
    body: "Only someone at the till can read what its printer prints.",
    action: null,
    check: null,
    steps: [
      { text: "Open the till's settings." },
      { text: "Under **Printers**, pick the kitchen printer, then print a test page from it and keep the page beside the till until the last step." },
      { text: "Run this in the till's terminal:\n\n```sh\nlpstat -p kitchen\n```\n\nIt prints one line." },
      { text: "Come back here and press Done." },
    ],
    working: { wall: "physical", platform: "Till", why: "the printer is only reached at the till", tried: "no session reaches the till's printer" },
    filedBy: { creator: "human" },
    forTodos: [waiting.ref],
  });
  // Its first step ticked, so a check is measured beside a folded line as well as each number beside its words.
  await store.tickAskStep(hold.id, { step: 1, done: true }, { id: "e2e-ask-lines-person", name: "Bea Acme" });
}
