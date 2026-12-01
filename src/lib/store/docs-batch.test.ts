import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

const BY_AGENT = { creator: "agent" as const, creatorSessionId: null };

/* AFK-653. The product page read each todo's documents with a query of its
   own, a round trip per todo on Postgres; one read now serves the list. */
describe("docsOwnedByTodos", () => {
  it("gives each todo its own documents, in listDocsFor's order, and leaves out a role's and a bare todo", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const a = await store.createTodo(product.id, "A", BY_AGENT);
    const b = await store.createTodo(product.id, "B", BY_AGENT);
    const bare = await store.createTodo(product.id, "C", BY_AGENT);
    await store.createDoc({ todoId: a.id }, "zeta", "z");
    await store.createDoc({ todoId: a.id }, "Alpha", "a");
    await store.createDoc({ todoId: b.id }, "Only", "o");
    await store.createDoc({ productId: product.id }, "Elsewhere", "e");
    const byTodo = await store.docsOwnedByTodos([a.id, b.id, bare.id]);
    expect(Object.keys(byTodo).sort()).toEqual([a.id, b.id].sort());
    expect(byTodo[a.id].map((d) => d.title)).toEqual((await store.listDocsFor({ todoId: a.id })).map((d) => d.title));
    expect(byTodo[a.id].map((d) => d.title)).toEqual(["Alpha", "zeta"]);
    expect(await store.docsOwnedByTodos([])).toEqual({});
  });
});
