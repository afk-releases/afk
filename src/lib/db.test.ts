import { describe, expect, it } from "vitest";
import { createProduct, getTodo, setTodoAcceptance } from "@/lib/store/bound/products";
import { createTodo, updateTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";

/*
 * The route trap, tested at the wrapper the route actually calls: the todo
 * PATCH handler runs updateTodo on every request — a state-only or kind-only
 * PATCH arrives here as { title: undefined, body: undefined } — so "the
 * UPDATE ran" must never be what bumps updated_at. The store's diff is what
 * makes that harmless; this pins it from the caller's side of the seam.
 */
describe("updateTodo through its wrapper", () => {
  it("leaves updated_at alone when a PATCH carried no text", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "A thought", BY_HUMAN);
    const after = (await updateTodo(BY_PLATFORM, todo.id, { title: undefined, body: undefined }))!;
    expect(after.updatedAt).toBe(todo.createdAt);
    expect((await getTodo(todo.id))!.updatedAt).toBe(todo.createdAt);
  });
});

/* AFK-375: the product manager's write, not the todo's own words — clearing
   on empty text, and never moving updated_at. */
describe("setTodoAcceptance through its binding", () => {
  it("writes and clears acceptance criteria without moving updated_at", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "A thought", BY_HUMAN);
    const written = (await setTodoAcceptance(BY_PLATFORM, todo.id, "Tapping Save shows a receipt"))!;
    expect(written.acceptance).toBe("Tapping Save shows a receipt");
    expect(written.updatedAt).toBe(todo.createdAt);
    expect((await setTodoAcceptance(BY_PLATFORM, todo.id, "  "))!.acceptance).toBeNull();
    expect(await setTodoAcceptance(BY_PLATFORM, "nope", "x")).toBeNull();
  });
});
