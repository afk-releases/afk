import { describe, expect, it } from "vitest";
import { createClient } from "./store/bound/clients";
import { createProduct } from "./store/bound/products";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { todoMetadata } from "./tab-title-server";

const tag = () => Math.random().toString(36).slice(2);

/**
 * A todo's tab title on a product's path (AFK-1156): the gate checks the
 * product in `/p/<mine>/todos/<ref>`, not the ref, so the title names only a
 * todo of that product, never another client's.
 */
describe("todoMetadata", () => {
  it("names a todo of the product its path is on, and not another client's", async () => {
    const mine = await createProduct(`Website ${tag()}`, { clientId: (await createClient(`Globex ${tag()}`)).id });
    const theirs = await createProduct(`Till ${tag()}`, { clientId: (await createClient(`Acme ${tag()}`)).id });
    const own = await createTodo(mine.id, "Our work", BY_HUMAN);
    const other = await createTodo(theirs.id, "Their secret plan", BY_HUMAN);
    expect((await todoMetadata(own.ref, mine.slug)).title).toContain("Our work");
    expect(await todoMetadata(other.ref, mine.slug)).toEqual({});
    expect((await todoMetadata(other.ref)).title).toContain("Their secret plan");
  });
});
