import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "./domain/todos";
import { createClient } from "./store/bound/clients";
import { createProduct } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { scopeOfSession, scopesOfSessions } from "./scope-of";

/* Many sessions' scopes at once (AFK-2033): what `waitsFor` reads for every origin wait in one go. */

describe("scopesOfSessions", () => {
  it("reads each session's scope as scopeOfSession does, a todo's by its todo's product, and leaves out one that isn't there", async () => {
    const client = await createClient(`Scoped ${Date.now()}`);
    const product = await createProduct(`Scoped product ${Date.now()}`, { clientId: client.id });
    const todo = await createTodo(product.id, "A todo with a Do", BY_HUMAN);
    const sessions = [
      await createSession("product", product.id, "An exploration"),
      await createSession("client", client.id, "A client's exploration"),
      await createSession("todo", todo.id, "Do", "do"),
    ];
    const read = await scopesOfSessions([...sessions.map((s) => s.id), "no-such-session"]);
    expect([...read.keys()].sort()).toEqual(sessions.map((s) => s.id).sort());
    for (const s of sessions) expect(read.get(s.id)).toEqual(await scopeOfSession(s.id));
    expect(read.get(sessions[0].id)).toEqual({ kind: "product", id: product.id });
    expect(read.get(sessions[1].id)).toEqual({ kind: "client", id: client.id });
    expect(read.get(sessions[2].id)).toEqual({ kind: "product", id: product.id });
    expect(await scopesOfSessions([])).toEqual(new Map());
  });
});
