import { describe, expect, it } from "vitest";
import { draftAmendment } from "@/lib/store/bound/amendments";
import { createClient } from "@/lib/store/bound/clients";
import { getDocVersion, latestDocVersion, listDocVersions, listTodoVersions } from "@/lib/store/bound/doc-versions";
import { createDoc, deleteDoc, getDoc, moveDoc, setDocAccepted, updateDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { OPS_POLICY_TITLE } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { settlePendingAmendment } from "@/lib/amendments";

/**
 * Documents keep their versions (AFK-1969): every write the store makes to a
 * document leaves one, in the same statement, and each reads back exactly.
 */

let n = 0;

type Conn = { db: { prepare(sql: string): { get(...a: unknown[]): Promise<unknown>; run(...a: unknown[]): Promise<unknown>; all(...a: unknown[]): Promise<unknown[]> } } };
const raw = () => (globalThis as unknown as { __afkConnection: Conn }).__afkConnection.db;

async function aProduct(clientId?: string) {
  return await createProduct(`Versioned ${++n}`, clientId ? { clientId } : {});
}

/** Every version of a document, rebuilt, oldest first. */
async function texts(docId: string): Promise<{ version: number; kind: string; content: string; title: string; folder: string }[]> {
  const out = [];
  const latest = (await latestDocVersion(docId))!;
  for (let v = 1; v <= latest.version; v++) {
    const got = await getDocVersion(docId, v);
    if (got) out.push({ version: got.version, kind: got.kind, content: got.content, title: got.title, folder: got.folder });
  }
  return out;
}

describe("document versions", () => {
  it("leaves a version for every kind of write, each reading back exactly", async () => {
    const product = await aProduct();
    const other = await aProduct();
    const todo = await createTodo(product.id, "Write", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do");
    const doc = await createDoc({ productId: product.id }, "Notes", "one\ntwo\n", "a", session.id);
    await updateDoc(doc.id, { content: "one\n2\nthree\n" }, session.id);
    await updateDoc(doc.id, { title: "Notes, renamed", folder: "b" }, session.id);
    await moveDoc(doc.id, { productId: other.id }, undefined, session.id);
    await setDocAccepted(doc.id, true, { id: "person-ada", name: "Ada" }, session.id);
    expect(await deleteDoc(doc.id, session.id)).toBe(true);

    expect(await texts(doc.id)).toEqual([
      { version: 1, kind: "create", content: "one\ntwo\n", title: "Notes", folder: "a" },
      { version: 2, kind: "edit", content: "one\n2\nthree\n", title: "Notes", folder: "a" },
      { version: 3, kind: "edit", content: "one\n2\nthree\n", title: "Notes, renamed", folder: "b" },
      { version: 4, kind: "move", content: "one\n2\nthree\n", title: "Notes, renamed", folder: "b" },
      { version: 5, kind: "accept", content: "one\n2\nthree\n", title: "Notes, renamed", folder: "b" },
      { version: 6, kind: "delete", content: "one\n2\nthree\n", title: "Notes, renamed", folder: "b" },
    ]);
    const page = await listDocVersions(doc.id);
    expect(page.versions.map((v) => [v.version, v.productId === product.id ? "first" : "other"])).toEqual([
      [6, "other"],
      [5, "other"],
      [4, "other"],
      [3, "first"],
      [2, "first"],
      [1, "first"],
    ]);
    expect(page.versions[1]).toMatchObject({ personId: "person-ada", personName: "Ada", writerSessionId: session.id });
    expect(page.versions[4]).toMatchObject({ added: 7, removed: 3 });
  });

  it("reads back text past U+FFFF through every kind of write", async () => {
    const product = await aProduct();
    const other = await aProduct();
    const doc = await createDoc({ productId: product.id }, "Emoji", "line 🤖 one\nline two\n");
    await updateDoc(doc.id, { content: "line 🤖 one\nline 𝄞 two\n" });
    await moveDoc(doc.id, { productId: other.id });
    await setDocAccepted(doc.id, true, { id: "person-ada", name: "Ada" });
    await setDocAccepted(doc.id, false);
    await deleteDoc(doc.id);
    expect((await texts(doc.id)).map((v) => [v.version, v.kind, v.content])).toEqual([
      [1, "create", "line 🤖 one\nline two\n"],
      [2, "edit", "line 🤖 one\nline 𝄞 two\n"],
      [3, "move", "line 🤖 one\nline 𝄞 two\n"],
      [4, "accept", "line 🤖 one\nline 𝄞 two\n"],
      [5, "unaccept", "line 🤖 one\nline 𝄞 two\n"],
      [6, "delete", "line 🤖 one\nline 𝄞 two\n"],
    ]);
  });

  it("keeps a description-only write as a version of its own", async () => {
    const product = await aProduct();
    const doc = await createDoc({ productId: product.id }, "Described", "text", "", null, { description: "What it covers." });
    await updateDoc(doc.id, { description: "What it covers now." });
    const [newest, first] = (await listDocVersions(doc.id)).versions;
    expect([first.version, first.description]).toEqual([1, "What it covers."]);
    expect([newest.version, newest.kind, newest.description]).toEqual([2, "edit", "What it covers now."]);
    expect((await getDocVersion(doc.id, 2))!.content).toBe("text");
  });

  it("names the version an acceptance accepted", async () => {
    const product = await aProduct();
    const doc = await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "## Allowed\n");
    const accepted = (await setDocAccepted(doc.id, true, { id: "person-ada", name: "Ada" }))!;
    const row = (await raw().prepare("SELECT version, accepted_version FROM documents WHERE id = ?").get(accepted.id)) as {
      version: number;
      accepted_version: number;
    };
    expect(row).toEqual({ version: 2, accepted_version: 2 });
  });

  it("records an amendment's accept as one version, with the text it accepted and who", async () => {
    const product = await aProduct();
    const todo = await createTodo(product.id, "Trust", BY_HUMAN);
    const drafter = await createSession("product", product.id, "Ops");
    const doc = await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "## Allowed\n\nOn stg: logs.\n");
    await setDocAccepted(doc.id, true, { id: "person-zed", name: "Zed" });
    const first = await draftAmendment({ productId: product.id, trustTodoId: todo.id, sessionId: drafter.id, oldString: "logs.", newString: "logs and get.", replaceAll: false });
    expect((await settlePendingAmendment(first.id, "accepted", null, { id: "person-ada", name: "Ada" }))?.note).toBe(null);
    const trust2 = await createTodo(product.id, "Trust again", BY_HUMAN);
    const second = await draftAmendment({ productId: product.id, trustTodoId: trust2.id, sessionId: drafter.id, oldString: "get.", newString: "get and describe.", replaceAll: false });
    await settlePendingAmendment(second.id, "accepted", null, { id: "person-bo", name: "Bo" });

    const accepts = (await listDocVersions(doc.id)).versions.filter((v) => v.kind === "accept");
    expect(accepts.map((v) => [v.version, v.personName, v.writerSessionId])).toEqual([
      [4, "Bo", drafter.id],
      [3, "Ada", drafter.id],
      [2, "Zed", null],
    ]);
    expect((await getDocVersion(doc.id, 2))!.content).toBe("## Allowed\n\nOn stg: logs.\n");
    expect((await getDocVersion(doc.id, 3))!.content).toBe("## Allowed\n\nOn stg: logs and get.\n");
    expect((await getDocVersion(doc.id, 4))!.content).toBe("## Allowed\n\nOn stg: logs and get and describe.\n");
    const row = (await raw().prepare("SELECT accepted_version FROM documents WHERE id = ?").get(doc.id)) as { accepted_version: number };
    expect(row.accepted_version).toBe(4);
  });

  it("keeps the text it found where no version holds it, and where the release before wrote it", async () => {
    const product = await aProduct();
    const doc = await createDoc({ productId: product.id }, "Old", "as it was\n");
    // A document from before versions: no rows, version 0.
    await raw().prepare("DELETE FROM document_versions WHERE document_id = ?").run(doc.id);
    await raw().prepare("UPDATE documents SET version = 0 WHERE id = ?").run(doc.id);
    await updateDoc(doc.id, { content: "as it is\n" });
    // A write by the release before, which leaves no version.
    await raw().prepare("UPDATE documents SET content = 'written by the old release\n' WHERE id = ?").run(doc.id);
    await updateDoc(doc.id, { content: "written by the new one\n" });

    expect(await texts(doc.id)).toEqual([
      { version: 1, kind: "found", content: "as it was\n", title: "Old", folder: "" },
      { version: 2, kind: "edit", content: "as it is\n", title: "Old", folder: "" },
      { version: 3, kind: "found", content: "written by the old release\n", title: "Old", folder: "" },
      { version: 4, kind: "edit", content: "written by the new one\n", title: "Old", folder: "" },
    ]);
  });

  it("rebuilds every version of a long history, snapshots and deltas alike", async () => {
    const product = await aProduct();
    let text = Array.from({ length: 10 }, (_, i) => `Paragraph ${i}: the lander rebases a branch onto main.`).join("\n\n");
    const doc = await createDoc({ productId: product.id }, "Long", text);
    const expected = [text];
    for (let i = 0; i < 160; i++) {
      text = text.replace(`Paragraph ${i % 10}:`, `Paragraph ${i % 10} (edit ${i}):`);
      await updateDoc(doc.id, { content: text });
      expected.push(text);
    }
    for (let v = 1; v <= expected.length; v++) expect((await getDocVersion(doc.id, v))!.content).toBe(expected[v - 1]);
    const kept = (await raw().prepare("SELECT count(*)::int AS snapshots, sum(length(coalesce(content, delta)))::int AS chars FROM document_versions WHERE document_id = ? AND content IS NOT NULL").get(doc.id)) as {
      snapshots: number;
    };
    // Snapshots go only where the deltas since the last add up to the text.
    expect(kept.snapshots).toBeGreaterThan(1);
    expect(kept.snapshots).toBeLessThan(10);
  });

  it("numbers two writes at once apart, each against the text it replaced", async () => {
    const product = await aProduct();
    const doc = await createDoc({ productId: product.id }, "Busy", "a\n");
    const read = (await getDoc(doc.id))!.content;
    await Promise.all([updateDoc(doc.id, { content: "b\n" }, null, { read }), updateDoc(doc.id, { content: "c\n" }, null, { read })]);
    const all = await texts(doc.id);
    expect(all.map((v) => v.version)).toEqual([1, 2, 3]);
    expect(all[2].content).toBe((await getDoc(doc.id))!.content);
  });

  it("lists by todo the versions its sessions wrote", async () => {
    const product = await aProduct();
    const todo = await createTodo(product.id, "Docs", BY_HUMAN);
    const elsewhere = await createTodo(product.id, "Other", BY_HUMAN);
    const one = await createSession("todo", todo.id, "Do");
    const two = await createSession("todo", todo.id, "Do, revived");
    const stranger = await createSession("todo", elsewhere.id, "Do");
    const a = await createDoc({ productId: product.id }, "A", "a", "", one.id);
    await updateDoc(a.id, { content: "aa" }, two.id);
    await updateDoc(a.id, { content: "aaa" }, stranger.id);
    const page = await listTodoVersions(todo.id);
    expect(page.versions.map((v) => [v.documentId, v.version, v.writerSessionId])).toEqual([
      [a.id, 2, two.id],
      [a.id, 1, one.id],
    ]);
    const paged = await listTodoVersions(todo.id, { limit: 1 });
    expect(paged.more).toBe(true);
    expect((await listTodoVersions(todo.id, { before: paged.versions[0].at, limit: 1 })).versions).toHaveLength(1);
  });

  it("goes with the owner each version was written under, never with the document", async () => {
    const client = await createClient(`Owner ${++n}`);
    const first = await aProduct(client.id);
    const second = await aProduct(client.id);
    const doc = await createDoc({ productId: first.id }, "Moving", "x");
    await moveDoc(doc.id, { productId: second.id });
    await raw().prepare("DELETE FROM products WHERE id = ?").run(first.id);
    expect((await listDocVersions(doc.id)).versions.map((v) => v.version)).toEqual([2]);
    await deleteDoc(doc.id);
    expect((await listDocVersions(doc.id)).versions.map((v) => v.kind)).toEqual(["delete", "move"]);
    await raw().prepare("DELETE FROM products WHERE id = ?").run(second.id);
    expect((await listDocVersions(doc.id)).versions).toEqual([]);
  });
});

interface PlanNode {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
}
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

describe("a product's versions over a window (AFK-10238)", () => {
  /** The plan of the one statement `listProductVersions` sends, with the parameters it sent. */
  async function windowPlan(call: () => Promise<unknown>): Promise<PlanNode> {
    const { connection } = await import("@/lib/store/bound/connection");
    const { vi } = await import("vitest");
    const driver = await connection.db.driver;
    const seen: { text: string; params: unknown[] }[] = [];
    const query = driver.query.bind(driver);
    const spy = vi.spyOn(driver, "query").mockImplementation(async (text, params) => {
      if (/FROM document_versions v\b/.test(text)) seen.push({ text, params });
      return await query(text, params);
    });
    try {
      await call();
    } finally {
      spy.mockRestore();
    }
    expect(seen).toHaveLength(1);
    // At a test's size the planner may scan the whole table whatever the filter, where the board takes the index.
    const plan = await driver.begin(async (tx) => {
      await tx.query("SET LOCAL enable_seqscan = off", []);
      return (await tx.query(`EXPLAIN (FORMAT JSON) ${seen[0].text}`, seen[0].params)).rows[0]["QUERY PLAN"];
    });
    return (Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan as PlanNode;
  }

  it("seeks the product's versions by time, in the index's order, on the first page and on the page after a cursor", async () => {
    const product = await aProduct();
    for (let i = 0; i < 5; i++) await createDoc({ productId: product.id }, `Doc ${i}`, "x");
    const { listProductVersions } = await import("@/lib/store/bound/doc-versions");
    const first = await listProductVersions(product.id, { since: "2000-01-01T00:00:00.000Z", limit: 2 });
    expect(first.versions).toHaveLength(2);
    expect(first.next).toBeDefined();
    for (const before of [undefined, first.next]) {
      const plan = await windowPlan(() => listProductVersions(product.id, { since: "2000-01-01T00:00:00.000Z", before, limit: 2 }));
      const scans = nodes(plan).filter((p) => p["Relation Name"] === "document_versions");
      expect(scans.map((p) => p["Index Name"])).toEqual(["idx_document_versions_product_at"]);
      // The page comes in the index's order: the Limit reads the scan itself, with no sort between.
      // The one sort is the trust todo's subquery, over the amendments matching an accept version.
      expect(plan["Node Type"]).toBe("Limit");
      expect(plan.Plans?.[0]).toMatchObject({ "Node Type": "Index Scan", "Index Name": "idx_document_versions_product_at" });
      if (before) expect(JSON.stringify(plan.Plans?.[0])).toMatch(/ROW\(v\.at, v\.document_id, v\.version\) < ROW|\(at, document_id, version\) < ROW/);
    }
  });
});
