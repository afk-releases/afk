import { describe, expect, it } from "vitest";
import { checkArtefacts, freshSources, owedSources, redraftLine, REDRAFT_CLOSER } from "./artefact-redrafts";
import { claimPublish, endPublish } from "./store/bound/artefact-publishes";
import { connection } from "./store/bound/connection";
import { createDoc, deleteDoc, updateDoc } from "./store/bound/docs";
import { createProduct, getTodo } from "./store/bound/products";
import { setTodoState } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { createTodo } from "./store/bound/todo-writes";
import { todoDocsTools } from "./tools/docs";
import type { TextTool } from "./harness-tool";
import { GET as docsRoute } from "@/app/api/products/[id]/docs/route";

/**
 * afk's artefact check (AFK-14943): a published artefact whose sources have
 * moved on gets one redraft todo on its product, in upkeep, naming each
 * source and both its versions; a further move adds a dated line; a version
 * drawn from the current sources closes it, and a person's close holds
 * until a source moves again. An artefact never published gets none.
 */

const drew = (...pairs: [string, number][]) => JSON.stringify(pairs.map(([id, version]) => ({ id, version })));

/** A product with a tree document and an artefact drawn from it at version 1. */
async function aWorld() {
  const product = await createProduct(`Redrafts ${Math.random().toString(36).slice(2, 8)}`);
  const source = await createDoc({ productId: product.id }, "Order events", "v1");
  const artefact = await createDoc({ productId: product.id, artefact: true }, "High-level design", "A body.", "", null, { sources: drew([source.id, 1]) });
  return { product, source, artefact };
}

/** Publish an artefact's version as the publish route records one. */
async function publish(documentId: string, version: number) {
  const claim = (await claimPublish({ documentId, version, place: { space: "ARCH", parent: "123" }, by: null }))!;
  await endPublish(claim.id, { state: "published", words: null });
}

/** The check's todos on a product, oldest first. */
async function redraftsOn(productId: string) {
  return (await connection.db.prepare("SELECT id, ref, title, body, state, outcome, epic_id, closed_by FROM todos WHERE product_id = ? AND creator_part = 'artefact_check' ORDER BY created_at, id").all(productId)) as {
    id: string;
    ref: string;
    title: string;
    body: string;
    state: string;
    outcome: string | null;
    epic_id: string | null;
    closed_by: string | null;
  }[];
}

describe("a published artefact behind its sources (AFK-14943)", () => {
  it("files one todo in upkeep naming the artefact, the source and both versions, and its criteria", async () => {
    const w = await aWorld();
    await publish(w.artefact.id, 1);
    expect(await checkArtefacts()).toEqual({ filed: [], added: [], closed: [] });
    await updateDoc(w.source.id, { content: "v2" });
    const r = await checkArtefacts();
    const [todo] = await redraftsOn(w.product.id);
    expect(r.filed).toEqual([todo.ref]);
    expect(todo).toMatchObject({ title: "Redraft High-level design: its sources changed", state: "open", epic_id: null });
    expect(todo.body.split("\n")).toContain(redraftLine(w.artefact.id));
    expect(todo.body).toContain(`- [High-level design](doc:${w.artefact.id}) was published as version 1, which drew on [Order events](doc:${w.source.id}) version 1. That source is now at version 2.`);
    expect((await getTodo(todo.id))?.acceptance).toContain("afk's artefact check closes this todo");
  });

  it("adds a dated line for a further change, and files no second todo", async () => {
    const w = await aWorld();
    await publish(w.artefact.id, 1);
    await updateDoc(w.source.id, { content: "v2" });
    await checkArtefacts();
    await checkArtefacts();
    await updateDoc(w.source.id, { content: "v3" });
    const r = await checkArtefacts(new Date("2026-12-23T14:05:00Z"));
    const todos = await redraftsOn(w.product.id);
    expect(todos).toHaveLength(1);
    expect(r.added).toEqual([todos[0].ref]);
    expect(todos[0].body.trimEnd().split("\n").at(-1)).toBe(`- 2026-12-23 14:05 UTC: [Order events](doc:${w.source.id}) moved again, to version 3.`);
    expect(await checkArtefacts()).toEqual({ filed: [], added: [], closed: [] });
  });

  it("closes the todo as done once a newer version draws on the current sources, published or not", async () => {
    const w = await aWorld();
    await publish(w.artefact.id, 1);
    await updateDoc(w.source.id, { content: "v2" });
    await checkArtefacts();
    await updateDoc(w.artefact.id, { content: "Redrafted.", sources: drew([w.source.id, 2]) });
    const r = await checkArtefacts();
    const [todo] = await redraftsOn(w.product.id);
    expect(r.closed).toEqual([todo.ref]);
    expect(todo).toMatchObject({ state: "closed", outcome: "done", closed_by: REDRAFT_CLOSER });
    expect(await checkArtefacts()).toEqual({ filed: [], added: [], closed: [] });
  });

  it("holds a person's close until a source moves again, then files a new todo", async () => {
    const w = await aWorld();
    await publish(w.artefact.id, 1);
    await updateDoc(w.source.id, { content: "v2" });
    await checkArtefacts();
    const [first] = await redraftsOn(w.product.id);
    const sam = { id: "sam", name: "Sam Hill" };
    await setTodoState({ kind: "person", person: sam }, first.id, "closed", "wont_do", "user", sam);
    expect(await checkArtefacts()).toEqual({ filed: [], added: [], closed: [] });
    await updateDoc(w.source.id, { content: "v3" });
    const r = await checkArtefacts();
    const todos = await redraftsOn(w.product.id);
    expect(todos.map((t) => t.state)).toEqual(["closed", "open"]);
    expect(r.filed).toEqual([todos[1].ref]);
    expect(todos[1].body).toContain(`which drew on [Order events](doc:${w.source.id}) version 1. That source is now at version 3.`);
    // A further move goes to the open one, not the one the person closed.
    await updateDoc(w.source.id, { content: "v4" });
    expect((await checkArtefacts()).added).toEqual([todos[1].ref]);
    expect((await redraftsOn(w.product.id)).map((t) => t.state)).toEqual(["closed", "open"]);
  });

  it("names a second source in full the first time it moves on an open todo", async () => {
    const w = await aWorld();
    const providers = await createDoc({ productId: w.product.id }, "Notification providers", "v1");
    await updateDoc(w.artefact.id, { content: "Two sources.", sources: drew([w.source.id, 1], [providers.id, 1]) });
    await publish(w.artefact.id, 2);
    await updateDoc(w.source.id, { content: "v2" });
    await checkArtefacts();
    await updateDoc(providers.id, { content: "v2" });
    await checkArtefacts(new Date("2026-12-23T15:00:00Z"));
    const [todo] = await redraftsOn(w.product.id);
    expect(todo.body.trimEnd().split("\n").at(-1)).toBe(
      `- 2026-12-23 15:00 UTC: [High-level design](doc:${w.artefact.id}) was published as version 2, which drew on [Notification providers](doc:${providers.id}) version 1. That source is now at version 2.`,
    );
  });

  it("files nothing for an artefact whose only press was refused", async () => {
    const w = await aWorld();
    const claim = (await claimPublish({ documentId: w.artefact.id, version: 1, place: { space: "ARCH", parent: "123" }, by: null }))!;
    await endPublish(claim.id, { state: "refused", words: "the space has a page of that title" });
    await updateDoc(w.source.id, { content: "v2" });
    await checkArtefacts();
    expect(await redraftsOn(w.product.id)).toEqual([]);
  });

  it("files nothing for an artefact never published", async () => {
    const w = await aWorld();
    await updateDoc(w.source.id, { content: "v2" });
    expect(await checkArtefacts()).toEqual({ filed: [], added: [], closed: [] });
    expect(await redraftsOn(w.product.id)).toEqual([]);
  });

  it("names a source deleted since, and closes as won't do once the artefact is deleted", async () => {
    const w = await aWorld();
    await publish(w.artefact.id, 1);
    await deleteDoc(w.source.id);
    await checkArtefacts();
    const [todo] = await redraftsOn(w.product.id);
    expect(todo.body).toContain(`drew on [Order events](doc:${w.source.id}) version 1. That source was deleted since.`);
    await deleteDoc(w.artefact.id);
    const r = await checkArtefacts();
    expect(r.closed).toEqual([todo.ref]);
    expect((await redraftsOn(w.product.id))[0]).toMatchObject({ state: "closed", outcome: "wont_do" });
  });

  it("reads the version the artefact last published, not a version after it", async () => {
    const w = await aWorld();
    await publish(w.artefact.id, 1);
    await updateDoc(w.source.id, { content: "v2" });
    // A version 2 drawn from source v2 that nobody published, then the source moves to v3.
    await updateDoc(w.artefact.id, { content: "Redrafted.", sources: drew([w.source.id, 2]) });
    await updateDoc(w.source.id, { content: "v3" });
    await checkArtefacts();
    const [todo] = await redraftsOn(w.product.id);
    expect(todo.body).toContain(`was published as version 1, which drew on [Order events](doc:${w.source.id}) version 1. That source is now at version 3.`);
  });
});

describe("what a redraft owes", () => {
  const src = (id: string, version: number, now: number | null) => ({ id, title: id, version, now, productId: "p", clientId: null });

  it("owes a source the published version and the newest both drew on before it moved, and one deleted since", () => {
    expect(owedSources([src("a", 1, 3), src("b", 1, 1), src("c", 2, null), src("d", 1, 2)], [src("a", 2, 3), src("b", 1, 1), src("c", 2, null)])).toEqual([
      { id: "a", title: "a", drew: 1, now: 3 },
      { id: "c", title: "c", drew: 2, now: null },
    ]);
  });

  it("owes nothing where the newest version draws on the current version", () => {
    expect(owedSources([src("a", 1, 3)], [src("a", 3, 3)])).toEqual([]);
  });

  it("takes as fresh only a version past the newest the body names, and a deletion it doesn't", () => {
    const body = "- x drew on [a](doc:a) version 1. That source is now at version 2.\n- day: [a](doc:a) moved again, to version 4.\n- [c](doc:c) was deleted since.";
    const owed = [
      { id: "a", title: "a", drew: 1, now: 4 },
      { id: "b", title: "b", drew: 1, now: 2 },
      { id: "c", title: "c", drew: 1, now: null },
    ];
    expect(freshSources(owed, body).map((s) => s.id)).toEqual(["b"]);
    expect(freshSources([{ id: "a", title: "a", drew: 1, now: 5 }], body).map((s) => s.id)).toEqual(["a"]);
  });
});

describe("the mark on an artefact whose sources changed (AFK-14943)", () => {
  /** Each artefact's id and mark, as the Docs route lists them. */
  async function listed(productId: string) {
    const body = (await (await docsRoute(new Request(`http://x/api/products/${productId}/docs`), { params: Promise.resolve({ id: productId }) })).json()) as { artefacts: { id: string; sourcesChanged?: boolean }[] };
    return body.artefacts.map((a) => ({ id: a.id, ...(a.sourcesChanged ? { sourcesChanged: a.sourcesChanged } : {}) }));
  }

  it("marks an artefact never published once a source moves on, and not before", async () => {
    const w = await aWorld();
    const plain = await createDoc({ productId: w.product.id, artefact: true }, "Another design", "No sources.");
    expect(await listed(w.product.id)).toEqual(expect.arrayContaining([{ id: w.artefact.id }, { id: plain.id }]));
    await updateDoc(w.source.id, { content: "v2" });
    expect(await listed(w.product.id)).toEqual(expect.arrayContaining([{ id: w.artefact.id, sourcesChanged: true }, { id: plain.id }]));
  });

  it("marks one whose source was deleted, and drops the mark once the newest version draws on the current sources", async () => {
    const w = await aWorld();
    const other = await createDoc({ productId: w.product.id }, "Providers", "v1");
    await updateDoc(w.artefact.id, { content: "Two sources.", sources: drew([w.source.id, 1], [other.id, 1]) });
    await deleteDoc(other.id);
    expect(await listed(w.product.id)).toEqual([{ id: w.artefact.id, sourcesChanged: true }]);
    await updateDoc(w.artefact.id, { content: "One source.", sources: drew([w.source.id, 1]) });
    expect(await listed(w.product.id)).toEqual([{ id: w.artefact.id }]);
  });

  it("list_docs marks such an artefact behind in its Artefacts group", async () => {
    const w = await aWorld();
    const todo = await createTodo(w.product.id, "Write the design", BY_HUMAN);
    const listDocs = (await todoDocsTools(w.product.id, todo.id)).find((t) => t.name === "list_docs") as TextTool;
    const before = JSON.parse(await listDocs.run({} as never));
    expect(before.artefacts.documents[0]).not.toHaveProperty("behind");
    await updateDoc(w.source.id, { content: "v2" });
    const after = JSON.parse(await listDocs.run({} as never));
    expect(after.artefacts.documents[0]).toMatchObject({ id: w.artefact.id, behind: true });
  });
});
