import { describe, expect, it } from "vitest";
import { assembleProductContext } from "./context";
import { clientReach } from "./client-reach";
import { addedLines } from "./doc-hub-ahead";
import { exportedSelection } from "./docs-export";
import { exported } from "./park-ahead";
import {
  codeHealthPolicyReadings,
  createDoc,
  docPageFor,
  docsMatchingAny,
  getDoc,
  getProductWithDocs,
  listDocsFor,
  listDocsForProduct,
  listProductsWithDocs,
  policyDocsFor,
  treeDocsWithContent,
  updateDoc,
} from "./store/bound/docs";
import { sweepDocs } from "./store/bound/sweep-reads";
import { listDocVersions } from "./store/bound/doc-versions";
import { createProduct } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { docLintTools } from "./tools/doc-lint";
import { frontDoorTools } from "./tools/surfaces";
import type { TextTool } from "./harness-tool";
import { GET as docsRoute } from "@/app/api/products/[id]/docs/route";

/**
 * AFK-14482. An artefact is a product's own document kept apart from its
 * tree: every reader of the tree leaves it out, in the store, and only a
 * read naming artefacts lists it. Each reader the artefacts plan's part A
 * names is read here with an artefact beside a tree document, so each
 * fails where the artefact gets through.
 */

let n = 0;

/** A product with one tree document and one artefact, each titled to be found. */
async function aProduct() {
  const product = await createProduct(`Artefacts ${++n} ${Math.random().toString(36).slice(2, 8)}`);
  const tree = await createDoc({ productId: product.id }, "Order events", "Every event the order service publishes.");
  const artefact = await createDoc({ productId: product.id, artefact: true }, "High-level design: orders", "How customers hear about their orders.");
  return { product, tree, artefact };
}

const ids = (docs: { id: string }[]) => docs.map((d) => d.id);

describe("the store's tree reads", () => {
  it("writes an artefact as a product's own, marked, on the document and its version", async () => {
    const { product, artefact } = await aProduct();
    expect(await getDoc(artefact.id)).toMatchObject({ productId: product.id, roleJob: null, artefact: true });
    expect((await listDocVersions(artefact.id)).versions.map((v) => v.artefact)).toEqual([true]);
  });

  it("leave every artefact out of the tree, and one read of their own lists them", async () => {
    const { product, tree, artefact } = await aProduct();
    expect(ids(await listDocsFor({ productId: product.id }))).toEqual([tree.id]);
    expect(ids(await listDocsFor({ productId: product.id, artefact: true }))).toEqual([artefact.id]);
    expect(ids((await docPageFor({ productId: product.id }, 10)).docs)).toEqual([tree.id]);
    expect((await docPageFor({ productId: product.id }, 10)).total).toBe(1);
    expect(ids(await listDocsForProduct(product.id))).toEqual([tree.id]);
    expect(ids((await getProductWithDocs(product.id))!.docs)).toEqual([tree.id]);
    expect(ids((await listProductsWithDocs()).find((p) => p.id === product.id)!.docs)).toEqual([tree.id]);
    expect(ids(await treeDocsWithContent(product.id))).toEqual([tree.id]);
    expect(ids(await docsMatchingAny(["orders?"], { productId: product.id, clientId: product.clientId }))).toEqual([tree.id]);
  });

  it("read no artefact as a policy, though it is older than the tree's copy (AFK-14638)", async () => {
    const { product } = await aProduct();
    expect(await policyDocsFor(product.id)).toEqual([]);
    await createDoc({ productId: product.id, artefact: true }, "Verification standard", "## Code health\n\nA client's own standard.");
    expect(await policyDocsFor(product.id)).toEqual([]);
    expect((await codeHealthPolicyReadings((c) => c.includes("Code health"), (c) => c.length))[product.id]).toBeUndefined();
    const policy = await createDoc({ productId: product.id }, "Verification standard", "## Proof\n\nThe product's own.");
    expect((await policyDocsFor(product.id)).map((p) => p.id)).toEqual([policy.id]);
    expect((await codeHealthPolicyReadings((c) => c.includes("Code health"), (c) => c.length))[product.id]).toEqual({ standard: false, register: null });
  });

  it("hand the sweep no artefact as the product's documentation (AFK-14638)", async () => {
    const { product, tree } = await aProduct();
    expect(ids(await sweepDocs(product.id))).toEqual([tree.id]);
  });

  it("keep the flag through an edit, which versions it as the document has it", async () => {
    const { artefact } = await aProduct();
    await updateDoc(artefact.id, { content: "Reworded." });
    expect((await getDoc(artefact.id))!.artefact).toBe(true);
    expect((await listDocVersions(artefact.id)).versions.map((v) => v.artefact)).toEqual([true, true]);
  });
});

describe("the readers of a product's tree", () => {
  it("the briefing's product documents leave an artefact out", async () => {
    const { product } = await aProduct();
    const briefing = await assembleProductContext(product.id);
    expect(briefing).toContain("Order events");
    expect(briefing).not.toContain("High-level design: orders");
  });

  it("the Docs route lists the tree, and the artefacts apart from it", async () => {
    const { product, tree, artefact } = await aProduct();
    const body = await (await docsRoute(new Request(`http://x/api/products/${product.id}/docs`), { params: Promise.resolve({ id: product.id }) })).json();
    expect(ids(body.docs)).toEqual([tree.id]);
    expect(ids(body.artefacts)).toEqual([artefact.id]);
  });

  it("the products resource leaves an artefact out", async () => {
    const { product, tree } = await aProduct();
    const listProducts = frontDoorTools().find((t) => t.name === "list_products") as TextTool;
    const rows = JSON.parse(await listProducts.run({} as never)) as { id: string; docs: { id: string }[] }[];
    expect(ids(rows.find((p) => p.id === product.id)!.docs)).toEqual([tree.id]);
  });

  it("a client's reach names no artefact among its documents", async () => {
    const { product, tree, artefact } = await aProduct();
    const docs = (await clientReach(product.clientId))!.documents.map((d) => d.id);
    expect(docs).toContain(tree.id);
    expect(docs).not.toContain(artefact.id);
  });

  it("the lint reads the tree alone", async () => {
    const { product, tree, artefact } = await aProduct();
    const lint = docLintTools(product.id)[0] as TextTool;
    // Neither has a description, so each is a finding wherever it is read.
    const found = JSON.parse(await lint.run({} as never)) as { noDescription: { id: string }[] };
    expect(ids(found.noDescription)).toContain(tree.id);
    expect(ids(found.noDescription)).not.toContain(artefact.id);
  });

  it("the docs export never selects an artefact, whoever lists it", () => {
    const listed = [
      { id: "t", title: "Order events", folder: "", record: false, artefact: false },
      { id: "a", title: "High-level design", folder: "", record: false, artefact: true },
    ];
    expect(ids(exportedSelection(listed))).toEqual(["t"]);
    expect(ids(exportedSelection(listed, { client: [], roles: [] }))).toEqual(["t"]);
  });

  it("what a park leaves ahead counts no artefact's version", async () => {
    const { artefact, tree } = await aProduct();
    const set = { productId: artefact.productId!, clientId: "c", installation: false };
    const [a] = (await listDocVersions(artefact.id)).versions;
    const [t] = (await listDocVersions(tree.id)).versions;
    expect(exported(t, set)).toBe(true);
    expect(exported(a, set)).toBe(false);
  });

  it("the documents-ahead gate reads no line a todo's sessions added to an artefact", async () => {
    const { product, tree, artefact } = await aProduct();
    const todo = await createTodo(product.id, "Write it", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do");
    await updateDoc(tree.id, { content: "Every event the order service publishes.\n\nA tree line." }, session.id);
    await updateDoc(artefact.id, { content: "How customers hear about their orders.\n\nAn artefact line." }, session.id);
    expect((await addedLines(todo.id)).map((a) => a.documentId)).toEqual([tree.id]);
  });
});
