import { describe, expect, it, vi } from "vitest";

/*
 * AFK-3547 (round 2's F3): a first draft's trust todo is filed inside the
 * transaction that checks for an open one, so nothing in there may schedule
 * work. `classifyLater`'s timer would keep the transaction's context and run
 * on its ended handle. The classifying `fileHold` wrapper is never used
 * there, and the trust todo is classified once, after the commit.
 */
const classified: { id: string; committed: boolean }[] = [];
const state = { inside: false };
vi.mock(import("./todo-kind"), async (actual) => ({
  ...(await actual()),
  classifyLater: (id: string) => void classified.push({ id, committed: !state.inside }),
}));
vi.mock("./store/bound/amendments", async (actual) => {
  const real = await actual<typeof import("./store/bound/amendments")>();
  return ({
  ...real,
  fileFirstDraftOnce: (async (productId: string, document: never, file: () => Promise<unknown>) => {
      return await real.fileFirstDraftOnce(productId, document, async () => {
        state.inside = true;
        try {
          return await file();
        } finally {
          state.inside = false;
        }
      });
    }) as typeof real.fileFirstDraftOnce,
});
});
vi.mock("./store/bound/todo-writes", async (actual) => {
  const real = await actual<typeof import("./store/bound/todo-writes")>();
  return ({
  ...real,
  fileHold: async () => {
      throw new Error("the classifying fileHold ran inside the first draft's transaction");
    },
});
});

const { createProduct } = await import("./store/bound/products");
const { fileFirstDraft } = await import("./amendments");

describe("a first draft's filing", () => {
  it("classifies its trust todo once, after the transaction, never from inside it", async () => {
    const product = await createProduct(`Classified ${Math.random().toString(36).slice(2)}`);
    const { trust, filed } = await fileFirstDraft({ productId: product.id, document: "security_lead", sessionId: null, content: "## Secrets" });
    expect(filed).toBe(true);
    expect(classified).toEqual([{ id: trust.id, committed: true }]);

    // A second create files nothing, so nothing is classified.
    expect((await fileFirstDraft({ productId: product.id, document: "security_lead", sessionId: null, content: "again" })).filed).toBe(false);
    expect(classified).toHaveLength(1);
  });
});
