import { describe, expect, it } from "vitest";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createClient } from "@/lib/store/bound/clients";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { signInPerson } from "@/lib/store/bound/people";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { randomUUID } from "node:crypto";
import { GET } from "./route";
import { GET as tree } from "../../products/[id]/docs/route";

async function read(id: string, headers: Record<string, string> = {}) {
  const res = await GET(new Request(`http://x/api/docs/doc?id=${id}`, { headers }));
  return (await res.json()).doc;
}

/**
 * The byline's writer (AFK-233): the session that wrote the doc, or null —
 * never the unawaited Promise that serialised as `{}` (AFK-731).
 */
describe("GET /api/docs/doc", () => {
  it("names the session that wrote it", async () => {
    const product = await createProduct(`Doc ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do", "do");
    const doc = await createDoc({ productId: product.id }, "Notes", "body", "", session.id);
    expect(await read(doc.id)).toMatchObject({
      writtenBy: { ref: session.ref, sessionId: session.id, title: "Do" },
    });
  });

  it("is null where a human wrote it", async () => {
    const product = await createProduct(`Doc ${Math.random().toString(36).slice(2)}`);
    const doc = await createDoc({ productId: product.id }, "Notes", "body");
    expect((await read(doc.id)).writtenBy).toBeNull();
  });

  /* AFK-3785: a writer the reader can't see is said, and its id goes too, here and on the product's Docs. */
  it("sends a reader who can't see the writer no id of it, here and on the product's Docs, and one who sees it the id as before", async () => {
    const product = await createProduct(`Doc ${Math.random().toString(36).slice(2)}`);
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("todo", (await createTodo(elsewhere.id, "their work", BY_HUMAN)).id, "Do", "do");
    const doc = await createDoc({ productId: product.id }, "Notes", "body", "", session.id);
    const as = async (products: Record<string, string>) => {
      const person = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
      return { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products }), [PERSON_HEADER]: `person:${person.id}` };
    };
    const docs = async (headers: Record<string, string>) =>
      ((await (await tree(new Request(`http://x/api/products/${product.id}/docs`, { headers }), { params: Promise.resolve({ id: product.id }) })).json()) as {
        docs: { id: string; creatorSessionId: string | null }[];
      }).docs.find((d) => d.id === doc.id)!;

    const member = await as({ [product.id]: "member" });
    const cut = await read(doc.id, member);
    expect(cut).toMatchObject({ creatorSessionId: null, writtenBy: { hidden: true } });
    expect(JSON.stringify(cut)).not.toContain(session.id);
    expect((await docs(member)).creatorSessionId).toBeNull();

    const both = await as({ [product.id]: "member", [elsewhere.id]: "viewer" });
    expect(await read(doc.id, both)).toMatchObject({ creatorSessionId: session.id, writtenBy: { sessionId: session.id } });
    expect((await docs(both)).creatorSessionId).toBe(session.id);
  });

  /* AFK-14485: an artefact's sources, for its Drawn from row; a client's source to a reader who holds no role at the client is marked, never named. */
  it("gives an artefact its sources, and a reader without the client its client source unnamed", async () => {
    const client = await createClient(`Sources ${Math.random().toString(36).slice(2)}`);
    const product = await createProduct(`Doc ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    const tree = await createDoc({ productId: product.id }, "Order events", "v1");
    const terms = await createDoc({ clientId: client.id }, "Terms", "v1");
    const sources = JSON.stringify([{ id: tree.id, version: 1 }, { id: terms.id, version: 1 }]);
    const art = await createDoc({ productId: product.id, artefact: true }, "HLD", "body", "", null, { sources });
    expect((await read(art.id)).sources).toEqual([
      { id: tree.id, title: "Order events", version: 1, now: 1, productId: product.id, clientId: null },
      { id: terms.id, title: "Terms", version: 1, now: 1, productId: null, clientId: client.id },
    ]);
    expect((await read(tree.id)).sources).toBeUndefined();
    const person = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    const member = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [product.id]: "member" } }), [PERSON_HEADER]: `person:${person.id}` };
    const cut = await read(art.id, member);
    expect(cut.sources[0]).toMatchObject({ id: tree.id, title: "Order events" });
    expect(cut.sources[1]).toMatchObject({ id: "", title: "", hidden: true });
    expect(JSON.stringify(cut)).not.toContain(terms.id);
  });
});
