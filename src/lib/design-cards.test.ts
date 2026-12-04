import { describe, expect, it } from "vitest";
import { designCard, designCardsOf } from "./design-cards";
import { createProduct } from "./store/bound/products";
import { publishDesign } from "./store/bound/designs";

// AFK-11927: a card opens the design page at a board only where a board was
// asked for, as a pinned question's or a slide's design always is.
describe("a design card's href", () => {
  async function published() {
    const product = await createProduct(`Cards ${Math.random().toString(36).slice(2)}`);
    const { design } = await publishDesign({
      owner: { productId: product.id },
      manifest: {
        title: "Two boards",
        boards: [
          { file: "a.html", title: "A", frame: "desk", w: 10, h: 10 },
          { file: "screens/b two.html", title: "B", frame: "phone", w: 10, h: 10 },
        ],
        notes: [],
      },
      files: [],
      note: "x",
      sessionId: null,
    });
    return design.id;
  }

  it("names the board asked for after #", async () => {
    const id = await published();
    expect((await designCard(id, 1, "screens/b two.html"))?.href).toBe(`/designs/${id}?v=1#screens/b%20two.html`);
    expect((await designCard(id, undefined, "a.html"))?.href).toBe(`/designs/${id}#a.html`);
  });

  it("opens at the top where no board, or no such board, was asked for", async () => {
    const id = await published();
    expect((await designCard(id, 1))?.href).toBe(`/designs/${id}?v=1`);
    expect((await designCard(id, 1, "gone.html"))?.href).toBe(`/designs/${id}?v=1`);
    expect((await designCardsOf([id]))[0].href).toBe(`/designs/${id}`);
  });
});
