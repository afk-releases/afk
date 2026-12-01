import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { signInPerson } from "@/lib/store/bound/people";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM, type ListedTodoOnWire } from "@/lib/domain/todos";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { GET } from "./route";

/**
 * A product's Todos (AFK-3785): a row names its epic and its filer by id, so
 * a reader who can't see the epic's product or the filer's is sent neither,
 * in the open half and the closed, and one who sees both is sent both.
 */
async function world() {
  const product = await createProduct(`Todos ${Math.random().toString(36).slice(2)}`);
  const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
  const theirs = await createEpic({ productId: elsewhere.id, title: "Secret plans" });
  const filer = await createSession("todo", (await createTodo(elsewhere.id, "Their Do", BY_HUMAN)).id, "Do", "do");
  const open = await createTodo(product.id, "Open work", { creator: "agent", sessionId: filer.id });
  const closed = await createTodo(product.id, "Closed work", { creator: "agent", sessionId: filer.id });
  for (const t of [open, closed]) await setTodoEpic(BY_PLATFORM, t.id, theirs.id);
  await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
  const as = async (products: Record<string, string>) => {
    const person = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    return { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products }), [PERSON_HEADER]: `person:${person.id}` };
  };
  const read = async (query: string, headers: Record<string, string>) =>
    (await (await GET(new Request(`http://x/api/products/${product.id}/todos${query}`, { headers }), { params: Promise.resolve({ id: product.id }) })).json()) as {
      todos: ListedTodoOnWire[];
    };
  return { product, elsewhere, theirs, filer, open, closed, as, read };
}

describe("GET /api/products/[id]/todos", () => {
  it("sends a reader who can't see the epic or the filer neither id, in either half and either shape", async () => {
    const { product, theirs, filer, open, closed, as, read } = await world();
    const member = await as({ [product.id]: "member" });
    for (const query of ["", "?rows=lean", "?half=closed"]) {
      const body = await read(query, member);
      const row = body.todos.find((t) => t.ref === (query === "?half=closed" ? closed.ref : open.ref))!;
      expect(row.epicId ?? null).toBeNull();
      expect(row.creatorSessionId ?? null).toBeNull();
      expect(JSON.stringify(body)).not.toContain(theirs.id);
      expect(JSON.stringify(body)).not.toContain(filer.id);
    }
  });

  it("sends a reader who sees both products both ids, as before", async () => {
    const { product, elsewhere, theirs, filer, open, closed, as, read } = await world();
    const both = await as({ [product.id]: "member", [elsewhere.id]: "viewer" });
    expect((await read("", both)).todos.find((t) => t.ref === open.ref)).toMatchObject({ epicId: theirs.id, creatorSessionId: filer.id });
    expect((await read("?half=closed", both)).todos.find((t) => t.ref === closed.ref)).toMatchObject({ epicId: theirs.id, creatorSessionId: filer.id });
  });
});
