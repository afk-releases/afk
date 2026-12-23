import { describe, expect, it } from "vitest";
import { todoDocsTools } from "./docs";
import { createDoc, deleteDoc, getDoc, setDocAccepted, updateDoc } from "@/lib/store/bound/docs";
import { connection } from "@/lib/store/bound/connection";
import { listDocVersions } from "@/lib/store/bound/doc-versions";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { HarnessTool, TextTool } from "../harness-tool";
import { SOURCES_LIMIT } from "./artefact-sources";

/**
 * AFK-14485. An artefact's sources: create_doc, edit_doc and update_doc take
 * the ids of documents in the tree of its product or of its client, and of
 * its product's role documents (AFK-14942), refusing any other, each named; each version keeps each source at the version it stood
 * at then; and read_doc and list_docs give them, marking one `behind` once
 * it has moved on.
 */

const tool = (tools: HarnessTool[], name: string) => tools.find((t) => t.name === name) as TextTool;
const run = async (tools: HarnessTool[], name: string, args: Record<string, unknown>) => await tool(tools, name).run(args as never);
const read = async (tools: HarnessTool[], args: Record<string, unknown>) => JSON.parse(await run(tools, "read_doc", args));

let n = 0;

/** A product of its own client, a todo's doc tools on it, two tree documents and one of the client's. */
async function aWorld() {
  const client = await createClient(`Sources client ${++n} ${Math.random().toString(36).slice(2, 8)}`);
  const product = await createProduct(`Sources ${n} ${Math.random().toString(36).slice(2, 8)}`, { clientId: client.id });
  const todo = await createTodo(product.id, "Write the design", BY_HUMAN);
  const tools = await todoDocsTools(product.id, todo.id);
  const events = await createDoc({ productId: product.id }, "Order events", "v1");
  const providers = await createDoc({ productId: product.id }, "Notification providers", "v1");
  const terms = await createDoc({ clientId: client.id }, "Terms", "v1");
  return { client, product, todo, tools, events, providers, terms };
}

/** A role's document at a client's altitude, which no store write makes but a row may hold. */
async function aClientRoleDoc(clientId: string, title: string) {
  const doc = await createDoc({ clientId }, title, "x");
  await connection.db.prepare("UPDATE documents SET role_job = 'security_lead' WHERE id = ?").run(doc.id);
  return doc;
}

async function anArtefact(w: Awaited<ReturnType<typeof aWorld>>, sources: string[]) {
  const out = JSON.parse(await run(w.tools, "create_doc", { title: "High-level design: orders", content: "## Context\n\nClean.\n", product_id: w.product.id, artefact: true, sources }));
  return out.id as string;
}

describe("an artefact's sources at write", () => {
  it("create_doc keeps each source with its version, and read_doc gives them, none behind", async () => {
    const w = await aWorld();
    await updateDoc(w.events.id, { content: "v2" });
    const id = await anArtefact(w, [w.events.id, w.terms.id, w.events.id]);
    expect((await read(w.tools, { doc_id: id })).sources).toEqual([
      { id: w.events.id, title: "Order events", version: 2, now: 2, behind: false },
      { id: w.terms.id, title: "Terms", version: 1, now: 1, behind: false },
    ]);
  });

  it("admits its own product's role documents, signed or not, beside a tree document", async () => {
    const w = await aWorld();
    const architecture = await createDoc({ productId: w.product.id, roleJob: "architect" }, "Architecture", "v1");
    const standard = await createDoc({ productId: w.product.id, roleJob: "security_lead" }, "Security standard", "v1");
    await setDocAccepted(standard.id, true);
    const id = await anArtefact(w, [architecture.id, standard.id, w.events.id]);
    expect((await read(w.tools, { doc_id: id })).sources).toEqual([
      { id: architecture.id, title: "Architecture", version: 1, now: 1, behind: false },
      { id: standard.id, title: "Security standard", version: 2, now: 2, behind: false },
      { id: w.events.id, title: "Order events", version: 1, now: 1, behind: false },
    ]);
  });

  // Until AFK-14942 a role document of the artefact's own product was refused too; Laurence's call admits it.
  it("refuses a draft, a record, a plan, another artefact, a todo's attachment, a role document of another product, another client or its client, another product's, another client's and no document, naming each", async () => {
    const w = await aWorld();
    const session = await createSession("product", w.product.id, "Explore");
    const draft = await createDoc({ sessionId: session.id }, "Draft", "x");
    const record = await createDoc({ sessionId: session.id, record: true }, "Record", "x");
    const plan = await createDoc({ sessionId: session.id, plan: true }, "Plan", "x");
    const other = await createDoc({ productId: w.product.id, artefact: true }, "Other HLD", "x");
    const attached = await createDoc({ todoId: w.todo.id }, "Attached", "x");
    const sibling = await createProduct(`Sibling ${n}`, { clientId: w.client.id });
    const siblings = await createDoc({ productId: sibling.id }, "Sibling's", "x");
    const siblingsRole = await createDoc({ productId: sibling.id, roleJob: "architect" }, "Sibling's Architecture", "x");
    const clientsRole = await aClientRoleDoc(w.client.id, "Client's standard");
    const elsewhere = await createClient(`Elsewhere ${n} ${Math.random().toString(36).slice(2, 8)}`);
    const theirs = await createDoc({ clientId: elsewhere.id }, "Theirs", "x");
    const theirProduct = await createProduct(`Theirs ${n}`, { clientId: elsewhere.id });
    const theirTree = await createDoc({ productId: theirProduct.id }, "Their tree", "x");
    const theirRole = await createDoc({ productId: theirProduct.id, roleJob: "tech_lead" }, "Their Verification standard", "x");
    const theirClientsRole = await aClientRoleDoc(elsewhere.id, "Their client's standard");
    const refused = anArtefact(w, [
      w.events.id, draft.id, record.id, plan.id, other.id, attached.id, siblingsRole.id, clientsRole.id, theirRole.id, theirClientsRole.id, siblings.id, theirs.id, theirTree.id, "no-such-doc",
    ]);
    await expect(refused).rejects.toThrow(
      `an artefact's sources are documents in the tree of its product or of its client, or role documents of its product: ${draft.id} is a draft, a session's own; ${record.id} is a record, a session's own; ${plan.id} is a plan, a session's own; ${other.id} is an artefact; ${attached.id} is a todo's attachment; ${siblingsRole.id} is another product's role document; ${clientsRole.id} is a role document of its client, not of its product; ${theirRole.id} is another client's role document; ${theirClientsRole.id} is another client's role document; ${siblings.id} is another product's document; ${theirs.id} is another client's document; ${theirTree.id} is another client's document; no-such-doc is no document. Nothing was written.`,
    );
  });

  it("refuses sources on a document that is no artefact, at create, edit and update", async () => {
    const w = await aWorld();
    const mine = "sources are an artefact's alone";
    await expect(run(w.tools, "create_doc", { title: "Tree", content: "x", product_id: w.product.id, sources: [w.events.id] })).rejects.toThrow(mine);
    await expect(run(w.tools, "update_doc", { doc_id: w.providers.id, sources: [w.events.id] })).rejects.toThrow(mine);
    await expect(run(w.tools, "edit_doc", { doc_id: w.providers.id, old_string: "v1", new_string: "v2", sources: [w.events.id] })).rejects.toThrow(mine);
    expect((await getDoc(w.providers.id))!.content).toBe("v1");
  });

  it("refuses more than its limit", async () => {
    const w = await aWorld();
    await expect(anArtefact(w, Array.from({ length: SOURCES_LIMIT + 1 }, () => w.events.id))).rejects.toThrow(`names at most ${SOURCES_LIMIT} sources, and this write names ${SOURCES_LIMIT + 1}`);
  });
});

describe("behind", () => {
  it("marks a source behind once it moves on, keeps it through a write that names none, and clears it when a write names it again", async () => {
    const w = await aWorld();
    const id = await anArtefact(w, [w.events.id, w.providers.id]);
    await updateDoc(w.events.id, { content: "v2" });
    await updateDoc(w.events.id, { content: "v3" });
    const marked = (await read(w.tools, { doc_id: id })).sources;
    expect(marked).toEqual([
      { id: w.events.id, title: "Order events", version: 1, now: 3, behind: true },
      { id: w.providers.id, title: "Notification providers", version: 1, now: 1, behind: false },
    ]);
    await run(w.tools, "edit_doc", { doc_id: id, old_string: "Clean.", new_string: "Still clean." });
    expect((await read(w.tools, { doc_id: id })).sources).toEqual(marked);
    await run(w.tools, "update_doc", { doc_id: id, sources: [w.events.id] });
    expect((await read(w.tools, { doc_id: id })).sources).toEqual([{ id: w.events.id, title: "Order events", version: 3, now: 3, behind: false }]);
  });

  it("marks a role document behind once it takes a new version, in read_doc and list_docs, as doc_history numbers it", async () => {
    const w = await aWorld();
    const architecture = await createDoc({ productId: w.product.id, roleJob: "architect" }, "Architecture", "v1");
    const id = await anArtefact(w, [architecture.id, w.events.id]);
    await updateDoc(architecture.id, { content: "v2" });
    const marked = { id: architecture.id, title: "Architecture", version: 1, now: 2, behind: true };
    expect((await read(w.tools, { doc_id: id })).sources).toEqual([marked, { id: w.events.id, title: "Order events", version: 1, now: 1, behind: false }]);
    const listed = JSON.parse(await run(w.tools, "list_docs", {}));
    expect(listed.artefacts.documents).toEqual([expect.objectContaining({ id, sources: [marked, expect.objectContaining({ id: w.events.id, behind: false })] })]);
    expect((await listDocVersions(architecture.id)).versions[0].version).toBe(2);
  });

  it("edit_doc names sources with its edit, recording the versions they stand at then", async () => {
    const w = await aWorld();
    const id = await anArtefact(w, [w.events.id]);
    await updateDoc(w.providers.id, { content: "v2" });
    await run(w.tools, "edit_doc", { doc_id: id, old_string: "Clean.", new_string: "Redrawn.", sources: [w.providers.id] });
    expect((await read(w.tools, { doc_id: id })).sources).toEqual([{ id: w.providers.id, title: "Notification providers", version: 2, now: 2, behind: false }]);
  });

  it("reads a version's sources as that version drew on them", async () => {
    const w = await aWorld();
    const id = await anArtefact(w, [w.events.id]);
    await updateDoc(w.events.id, { content: "v2" });
    await run(w.tools, "update_doc", { doc_id: id, sources: [w.events.id, w.providers.id] });
    expect((await read(w.tools, { doc_id: id, version: 1 })).sources).toEqual([{ id: w.events.id, title: "Order events", version: 1, now: 2, behind: true }]);
    expect((await read(w.tools, { doc_id: id, version: 2 })).sources).toHaveLength(2);
  });

  it("reads none after [] clears them, through a later write that names none", async () => {
    const w = await aWorld();
    const id = await anArtefact(w, [w.events.id]);
    await run(w.tools, "update_doc", { doc_id: id, sources: [] });
    await run(w.tools, "edit_doc", { doc_id: id, old_string: "Clean.", new_string: "Still clean." });
    expect((await read(w.tools, { doc_id: id })).sources).toBeUndefined();
    expect((await read(w.tools, { doc_id: id, version: 1 })).sources).toHaveLength(1);
  });

  it("names a source deleted since by its last title, gone", async () => {
    const w = await aWorld();
    const id = await anArtefact(w, [w.providers.id]);
    await updateDoc(w.providers.id, { title: "Providers" });
    await deleteDoc(w.providers.id);
    expect((await read(w.tools, { doc_id: id })).sources).toEqual([{ id: w.providers.id, title: "Providers", version: 1, gone: true, behind: false }]);
  });

  it("list_docs gives each artefact its sources, behind marked, and a section read gives them too", async () => {
    const w = await aWorld();
    const id = await anArtefact(w, [w.events.id]);
    await updateDoc(w.events.id, { content: "v2" });
    const listed = JSON.parse(await run(w.tools, "list_docs", {}));
    expect(listed.artefacts.documents).toEqual([
      expect.objectContaining({ id, sources: [{ id: w.events.id, title: "Order events", version: 1, now: 2, behind: true }] }),
    ]);
    expect((await read(w.tools, { doc_id: id, section: "Context" })).sources[0].behind).toBe(true);
  });
});
