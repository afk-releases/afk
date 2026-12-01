import { demoCuesFor, currentDeckForProduct } from "../store/bound/decks";
import type { InboxItem } from "../domain/activity";
import type { Product } from "../domain/products";
import { fresh, roleFrom, type InboxReader } from "./shared";

/** A ready kick-off on a live product, with *Start the kick-off* (AFK-1955; a ready demo until then). */
async function demoItems(products: Product[]): Promise<InboxItem[]> {
  const cues = await demoCuesFor(products.map((p) => p.id));
  const items: InboxItem[] = [];
  for (const p of products) {
    const cue = cues.get(p.id);
    if (!cue) continue;
    items.push({
      ...fresh(),
      key: `demo:${p.id}`,
      kind: "demo",
      ref: null,
      title: `${p.name}'s kick-off is ready: ${slidesWord(cue.slides)}`,
      product: { id: p.id, name: p.name },
      client: null,
      from: roleFrom(p.name, "product_manager"),
      subject: DEMO_SUBJECT,
      snippet: slidesWord(cue.slides),
      at: cue.preparedAt,
      demo: cue,
    });
  }
  return items;
}

const DEMO_SUBJECT = "Kick-off ready";

function slidesWord(n: number): string {
  return `${n} slide${n === 1 ? "" : "s"}`;
}

/** A ready kick-off, and whether it started. */
export const demoReader: InboxReader = {
  open: (ctx) => demoItems(ctx.products),
  settled: {
    key: "demo",
    row: async (_row, id, base, ctx) => {
      const product = ctx.productOf.get(id);
      if (!product) return null;
      const deck = await currentDeckForProduct(id);
      return {
        ...base,
        kind: "demo",
        ref: null,
        title: `${product.name}'s kick-off`,
        product,
        client: null,
        from: roleFrom(product.name, "product_manager"),
        subject: DEMO_SUBJECT,
        snippet: "",
        settled: { how: deck?.currentSlideId ? "Kick-off started" : "No longer ready", at: null, then: "" },
      };
    },
  },
};
