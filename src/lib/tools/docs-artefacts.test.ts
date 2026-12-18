import { describe, expect, it } from "vitest";
import { explorationDocsTools, todoDocsTools } from "./docs";
import { createDoc, getDoc } from "@/lib/store/bound/docs";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, createProductRepo, updateProductRepo } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * AFK-14482. The doc tools on an artefact: create_doc writes one with
 * product_id alone, every write of one is refused while it holds anything
 * of afk's, move_doc moves none, and list_docs and search_docs show one
 * apart from the tree.
 */

const tool = (tools: HarnessTool[], name: string) => tools.find((t) => t.name === name) as TextTool;
const run = async (tools: HarnessTool[], name: string, args: Record<string, unknown>) => await tool(tools, name).run(args as never);

let n = 0;

async function aTodo() {
  const product = await createProduct(`Artefact tools ${++n} ${Math.random().toString(36).slice(2, 8)}`);
  const todo = await createTodo(product.id, "Write the design", BY_HUMAN);
  return { product, todo, tools: await todoDocsTools(product.id, todo.id) };
}

/** An artefact's text holding a ref the store minted and raw HTML. */
const dirty = (ref: string) => `## Context\n\nAs ${ref} decided.\n\n<div>boxed</div>\n`;

describe("create_doc with artefact", () => {
  it("writes an artefact of the product it names, saying so", async () => {
    const { product, tools } = await aTodo();
    const out = JSON.parse(await run(tools, "create_doc", { title: "High-level design: orders", content: "How customers hear.", product_id: product.id, artefact: true }));
    expect(out).toMatchObject({ productId: product.id, artefact: true });
    expect(await getDoc(out.id)).toMatchObject({ productId: product.id, artefact: true, roleJob: null, folder: "" });
  });

  it("refuses it beside another owner, a folder, or without product_id, naming the clash", async () => {
    const { product, todo, tools } = await aTodo();
    const base = { title: "HLD", content: "Clean.", artefact: true };
    await expect(run(tools, "create_doc", { ...base, product_id: product.id, todo_id: todo.id })).rejects.toThrow(/leave out todo_id/);
    await expect(run(tools, "create_doc", { ...base, product_id: product.id, client_id: product.clientId })).rejects.toThrow(/leave out client_id/);
    await expect(run(tools, "create_doc", { ...base, product_id: product.id, wiki: true })).rejects.toThrow(/leave out wiki/);
    await expect(run(tools, "create_doc", { ...base, product_id: product.id, folder: "adr" })).rejects.toThrow(/leave out folder/);
    await expect(run(tools, "create_doc", base)).rejects.toThrow(/name the product with product_id/);
  });

  it("refuses it beside draft or record on a surface that keeps them", async () => {
    const product = await createProduct(`Artefact explore ${++n}`);
    const session = await createSession("product", product.id, "Explore");
    const tools = explorationDocsTools({ productId: product.id }, session.id);
    const base = { title: "HLD", content: "Clean.", artefact: true, product_id: product.id };
    await expect(run(tools, "create_doc", { ...base, draft: true })).rejects.toThrow(/leave out draft/);
    await expect(run(tools, "create_doc", { ...base, record: true })).rejects.toThrow(/leave out record/);
  });

  it("refuses an artefact holding a ref or raw HTML, naming both lines, and takes the same text as a tree document", async () => {
    const { product, todo, tools } = await aTodo();
    const refused = run(tools, "create_doc", { title: "HLD", content: dirty(todo.ref), product_id: product.id, artefact: true });
    await expect(refused).rejects.toThrow(`line 3: ${todo.ref}, a ref afk mints; line 5: <div>, raw HTML; line 5: </div>, raw HTML. `);
    await expect(refused).rejects.toThrow(/Nothing was written\.$/);
    const plain = JSON.parse(await run(tools, "create_doc", { title: "HLD", content: dirty(todo.ref), product_id: product.id }));
    expect((await getDoc(plain.id))!.artefact).toBe(false);
  });
});

describe("a write of an artefact", () => {
  async function anArtefact() {
    const w = await aTodo();
    const doc = await createDoc({ productId: w.product.id, artefact: true }, "HLD", "## Context\n\nClean.\n");
    return { ...w, doc };
  }

  it("edit_doc refuses an edit adding a link into afk, and takes a clean one", async () => {
    const { tools, doc } = await anArtefact();
    await expect(run(tools, "edit_doc", { doc_id: doc.id, old_string: "Clean.", new_string: "See event:125633982." })).rejects.toThrow(/line 3: event:125633982, a link into afk/);
    await run(tools, "edit_doc", { doc_id: doc.id, old_string: "Clean.", new_string: "Still clean." });
    expect((await getDoc(doc.id))!.content).toContain("Still clean.");
  });

  it("update_doc refuses a markdown image, a ref in the title, and a folder", async () => {
    const { todo, tools, doc } = await anArtefact();
    await expect(run(tools, "update_doc", { doc_id: doc.id, content: "![d](https://example.com/d.png)" })).rejects.toThrow(/line 1: !\[d\]\(…, a markdown image/);
    await expect(run(tools, "update_doc", { doc_id: doc.id, title: `HLD for ${todo.ref}` })).rejects.toThrow(`title: ${todo.ref}, a ref afk mints`);
    await expect(run(tools, "update_doc", { doc_id: doc.id, folder: "designs" })).rejects.toThrow(/an artefact takes no folder/);
    await run(tools, "update_doc", { doc_id: doc.id, content: "## Context\n\nRewritten." });
    expect(await getDoc(doc.id)).toMatchObject({ content: "## Context\n\nRewritten.", artefact: true });
  });

  it("is checked only on an artefact: a tree document takes what an artefact can't", async () => {
    const { product, todo, tools } = await aTodo();
    const tree = await createDoc({ productId: product.id }, "Notes", "Clean.");
    await run(tools, "edit_doc", { doc_id: tree.id, old_string: "Clean.", new_string: `Per ${todo.ref}, <b>bold</b>.` });
    expect((await getDoc(tree.id))!.content).toBe(`Per ${todo.ref}, <b>bold</b>.`);
  });

  it("move_doc moves no artefact, anywhere", async () => {
    const { product, todo, tools, doc } = await anArtefact();
    await expect(run(tools, "move_doc", { doc_id: doc.id, product_id: product.id })).rejects.toThrow(/move_doc moves no document into or out of the artefacts/);
    await expect(run(tools, "move_doc", { doc_id: doc.id, product_id: product.id })).rejects.toThrow("Write a new document with create_doc instead. Nothing was moved.");
    await expect(run(tools, "move_doc", { doc_id: doc.id, todo_id: todo.id })).rejects.toThrow(/an artefact/);
    expect(await getDoc(doc.id)).toMatchObject({ productId: product.id, artefact: true });
  });
});

describe("listing and searching artefacts", () => {
  it("list_docs lists them in a group of their own, on the surface and for a product named", async () => {
    const { product, tools } = await aTodo();
    const tree = await createDoc({ productId: product.id }, "Order events", "Tree.");
    const art = await createDoc({ productId: product.id, artefact: true }, "HLD orders", "Artefact.");
    const own = JSON.parse(await run(tools, "list_docs", {}));
    expect(own.product.documents.map((d: { id: string }) => d.id)).toEqual([tree.id]);
    expect(own.artefacts.documents.map((d: { id: string }) => d.id)).toEqual([art.id]);
    const named = JSON.parse(await run(tools, "list_docs", { product_id: product.id }));
    expect(named.tree.documents.map((d: { id: string }) => d.id)).toEqual([tree.id]);
    expect(named.artefacts.documents.map((d: { id: string }) => d.id)).toEqual([art.id]);
  });

  it("list_docs for a product with none lists its tree as it always did", async () => {
    const { product, tools } = await aTodo();
    const tree = await createDoc({ productId: product.id }, "Order events", "Tree.");
    const named = JSON.parse(await run(tools, "list_docs", { product_id: product.id }));
    expect(named).toEqual({ documents: [{ id: tree.id, title: "Order events", description: "" }] });
  });

  it("search_docs finds an artefact and marks the hit", async () => {
    const { product, tools } = await aTodo();
    const art = await createDoc({ productId: product.id, artefact: true }, "HLD", "Quokka notifications.");
    const tree = await createDoc({ productId: product.id }, "Tree", "Quokka events.");
    const hits = JSON.parse(await run(tools, "search_docs", { query: "quokka", product_id: product.id })) as { id: string; artefact: boolean }[];
    expect(hits.find((h) => h.id === art.id)!.artefact).toBe(true);
    expect(hits.find((h) => h.id === tree.id)!.artefact).toBe(false);
  });
});

describe("an ADR's number", () => {
  it("is the tree's alone: an artefact titled as an ADR neither takes nor blocks it", async () => {
    const { product, tools } = await aTodo();
    // The store takes a folder on an artefact; the tools never write one.
    await createDoc({ productId: product.id, artefact: true }, "0007 Order events go through a queue", "Why.", "adr");
    const tree = JSON.parse(await run(tools, "create_doc", { title: "0007 The tree's own decision", content: "Why.", product_id: product.id, folder: "adr" }));
    expect((await getDoc(tree.id))!.folder).toBe("adr");
    await expect(run(tools, "create_doc", { title: "0007 Another", content: "Why.", product_id: product.id, folder: "adr" })).rejects.toThrow(/ADR 0007 is already "0007 The tree's own decision"/);
  });
});

describe("an artefact on a product with a public repo", () => {
  it("is no document the export publishes, so the public guard leaves it to the writer", async () => {
    const { product, tools } = await aTodo();
    await createProductRepo(product.id, "app");
    await updateProductRepo(product.id, "app", { public: true });
    const tag = Math.random().toString(36).slice(2, 7);
    const globex = await createClient(`Globex ${tag}`);
    await createProduct(`Hydra Portal ${tag}`, { clientId: globex.id });
    const content = `Intro.\nAs hydra-portal-${tag}'s deck showed.`;
    await expect(run(tools, "create_doc", { title: "Tree notes", content, product_id: product.id })).rejects.toThrow(/another client's name/);
    const out = JSON.parse(await run(tools, "create_doc", { title: "Design for the client", content, product_id: product.id, artefact: true }));
    expect((await getDoc(out.id))!.content).toBe(content);
    // An edit and an update of it are judged against its own owner, which the export leaves out.
    await run(tools, "edit_doc", { doc_id: out.id, old_string: "Intro.", new_string: `Hydra Portal ${tag}.` });
    await run(tools, "update_doc", { doc_id: out.id, content: `Globex ${tag}.` });
    expect((await getDoc(out.id))!.content).toBe(`Globex ${tag}.`);
  });
});
