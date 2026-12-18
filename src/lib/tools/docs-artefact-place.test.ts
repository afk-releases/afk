import { describe, expect, it } from "vitest";
import { todoDocsTools } from "./docs";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { artefactPlaceOf } from "@/lib/store/bound/doc-versions";
import { claimPublish, putArtefactPage } from "@/lib/store/bound/artefact-publishes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * AFK-14487. Where an artefact goes in its client's Confluence: create_doc,
 * edit_doc and update_doc take `confluence`, a space's key and a parent
 * page's id, and afk keeps exactly those on the version the write makes. A
 * write naming none keeps the place the version before named; null clears
 * it; and once afk has published the artefact's page, any other place, or
 * a clear, is refused, naming the page.
 */

const tool = (tools: HarnessTool[], name: string) => tools.find((t) => t.name === name) as TextTool;
const run = async (tools: HarnessTool[], name: string, args: Record<string, unknown>) => await tool(tools, name).run(args as never);

let n = 0;

async function aWorld() {
  const product = await createProduct(`Placed ${++n} ${Math.random().toString(36).slice(2, 8)}`);
  const todo = await createTodo(product.id, "Write the design", BY_HUMAN);
  return { product, tools: await todoDocsTools(product.id, todo.id) };
}

const ARCH = { space: "ARCH", parent: "123456" };

async function anArtefact(w: Awaited<ReturnType<typeof aWorld>>, confluence?: unknown) {
  const out = JSON.parse(await run(w.tools, "create_doc", { title: "High-level design: orders", content: "## Context\n\nClean.\n", product_id: w.product.id, artefact: true, confluence }));
  return out.id as string;
}

/** The page a publish records for the artefact, under page 123456 in ARCH. */
const published = async (productId: string, documentId: string) =>
  putArtefactPage({ claimId: (await claimPublish({ documentId, version: 1, place: ARCH, by: null }))!.id, documentId, productId, place: "acme.atlassian.net/ARCH", pageId: "90001", url: "https://acme.atlassian.net/wiki/spaces/ARCH/pages/90001", parent: "123456", parentTitle: "Solution designs", title: "High-level design: orders", documentVersion: 1, pageVersion: 1 });

describe("an artefact's place in Confluence at write", () => {
  it("keeps exactly the space and parent on the version, carries it forward, and clears it on null", async () => {
    const w = await aWorld();
    const id = await anArtefact(w, { space: " ARCH ", parent: "123456" });
    expect(await artefactPlaceOf(id)).toEqual(ARCH);
    expect(JSON.parse(await run(w.tools, "read_doc", { doc_id: id })).confluence).toEqual(ARCH);
    // A write that names none keeps it; one that names another moves it, before any publish.
    await run(w.tools, "edit_doc", { doc_id: id, old_string: "Clean.", new_string: "Clean still." });
    expect(await artefactPlaceOf(id)).toEqual(ARCH);
    await run(w.tools, "update_doc", { doc_id: id, confluence: { space: "OPS", parent: "42" } });
    expect(await artefactPlaceOf(id)).toEqual({ space: "OPS", parent: "42" });
    expect(await artefactPlaceOf(id, 2)).toEqual(ARCH);
    expect(JSON.parse(await run(w.tools, "read_doc", { doc_id: id, version: 1 })).confluence).toEqual(ARCH);
    await run(w.tools, "update_doc", { doc_id: id, confluence: null });
    expect(await artefactPlaceOf(id)).toBeNull();
    expect(JSON.parse(await run(w.tools, "read_doc", { doc_id: id })).confluence).toBeUndefined();
  });

  it("refuses a space or a parent Confluence wouldn't take, a URL among them, and a place on a document that isn't an artefact", async () => {
    const w = await aWorld();
    await expect(anArtefact(w, { space: "https://acme.atlassian.net/wiki/spaces/ARCH", parent: "1" })).rejects.toThrow(/is not a Confluence space's key/);
    await expect(anArtefact(w, { space: "ARCH", parent: "https://acme.atlassian.net/wiki/pages/1" })).rejects.toThrow(/is not a Confluence page's id/);
    await expect(run(w.tools, "create_doc", { title: "Notes", content: "x", product_id: w.product.id, confluence: ARCH })).rejects.toThrow(/confluence is an artefact's alone/);
    const tree = await createDoc({ productId: w.product.id }, "Tree", "x");
    await expect(run(w.tools, "update_doc", { doc_id: tree.id, confluence: ARCH })).rejects.toThrow(/confluence is an artefact's alone/);
    await expect(run(w.tools, "edit_doc", { doc_id: tree.id, old_string: "x", new_string: "y", confluence: ARCH })).rejects.toThrow(/confluence is an artefact's alone/);
  });

  it("refuses a change of place after the first publish, and a clear, naming the page, and takes the same place again", async () => {
    const w = await aWorld();
    const id = await anArtefact(w, ARCH);
    await published(w.product.id, id);
    await expect(run(w.tools, "update_doc", { doc_id: id, confluence: { space: "ARCH", parent: "999" } })).rejects.toThrow(/afk published this artefact as page 90001, under page 123456 in space ARCH.*Nothing was written/);
    await expect(run(w.tools, "edit_doc", { doc_id: id, old_string: "Clean.", new_string: "Clean still.", confluence: { space: "OPS", parent: "123456" } })).rejects.toThrow(/as page 90001/);
    await expect(run(w.tools, "update_doc", { doc_id: id, confluence: null })).rejects.toThrow(/as page 90001, so its place in Confluence is fixed and can't be cleared/);
    expect(await artefactPlaceOf(id)).toEqual(ARCH);
    await run(w.tools, "update_doc", { doc_id: id, content: "## Context\n\nNewer.\n", confluence: ARCH });
    expect(await artefactPlaceOf(id)).toEqual(ARCH);
  });
});

