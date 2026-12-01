import { describe, expect, it } from "vitest";
import { createProduct, getProduct, getTodo } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { verificationsOf } from "@/lib/store/bound/verifications";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { askVerify } from "./verify";

/** No gitleaks before the round: these cases are about what the round reads (AFK-3541). */
const noScan = async () => null;

/* AFK-2010: a Verify asked on a closed todo would wait for good, so it is refused, saying what to do instead. */
describe("a Verify asked on a closed todo", () => {
  it("is refused, and queues nothing", async () => {
    const product = await createProduct(`Closed ${Math.random()}`);
    const todo = await createTodo(product.id, "closed already", BY_HUMAN);
    const doSession = await createSession("todo", todo.id, "Do", "do");
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    const asked = await askVerify((await getProduct(product.id))!, (await getTodo(todo.id))!, doSession.id, { repo: "app", branch: "b", proof: "p" }, noScan, noScan);
    expect(asked).toBe(
      `${todo.ref} is closed, so no Verify runs on it and nothing more lands under its ref: a change found after a todo has closed is filed as a todo of its own (add_todo), or, where you are its filer answering a loose end, handed back as \`not mine\`.`,
    );
    expect(await verificationsOf(todo.id)).toEqual([]);
  });
});
