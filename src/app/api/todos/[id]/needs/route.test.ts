import { describe, expect, it } from "vitest";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import * as route from "./route";

/**
 * A person's hand on a todo's needs (AFK-170): the × cuts one, and nothing
 * here adds one, since sessions do through `add_todo` and `update_todo`
 * (AFK-2904).
 */
async function board() {
  const product = await createProduct(`Needs ${Math.random().toString(36).slice(2)}`);
  const todo = await createTodo(product.id, "the todo", BY_HUMAN);
  const need = await createTodo(product.id, "the need", BY_HUMAN);
  await addTodoNeed(BY_PLATFORM, todo.id, need.ref);
  return { todo, need };
}

const params = (ref: string) => ({ params: Promise.resolve({ id: ref }) });

describe("/api/todos/[id]/needs", () => {
  it("cuts a need with the ×, and answers with what is left", async () => {
    const { todo, need } = await board();
    const res = await route.DELETE(new Request(`http://x/api/todos/${todo.ref}/needs?ref=${need.ref}`, { method: "DELETE" }), params(todo.ref));
    expect(res.status).toBe(200);
    expect((await res.json()).needs.needs).toEqual([]);
  });

  it("adds no need: there is no POST, and a candidate is not checked", async () => {
    const { todo } = await board();
    expect("POST" in route).toBe(false);
    const res = await route.GET(new Request(`http://x/api/todos/${todo.ref}/needs?candidate=AFK-1`), params(todo.ref));
    const body = await res.json();
    expect(body.problem).toBeUndefined();
    expect(body.needs.needs.map((n: { title: string }) => n.title)).toEqual(["the need"]);
  });
});
