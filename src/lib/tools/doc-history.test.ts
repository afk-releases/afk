import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc, deleteDoc, moveDoc, updateDoc } from "@/lib/store/bound/docs";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { forgetRules } from "@/lib/redaction-rules";
import { todoDocsTools } from "./docs";
import { diffText, DIFF_CAP } from "./doc-history";
import { purgeDocument, purgeLookup } from "@/lib/doc-purge";
import { getDocVersion } from "@/lib/store/bound/doc-versions";
import { listDecisions } from "@/lib/store/bound/audit";
import { connection } from "@/lib/store/bound/connection";
import { getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { setDocAccepted } from "@/lib/store/bound/docs";
import { settlePendingAmendment } from "@/lib/amendments";
import "@/lib/session-manager"; // hands the launch specs and their hooks their manager (AFK-5218)
import { opsManagerTools } from "./ops-manager";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * `doc_history` and `read_doc`'s `version` (AFK-1969): a document's history
 * for sessions, each version read under the reach of the owner it was
 * written under, its text redacted as a transcript's is.
 */

let n = 0;

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

const call = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(await tool(tools, name).run(args as never));

/** A Do on a fresh product of a client of its own. */
async function aDo(clientId?: string) {
  const client = clientId ? { id: clientId } : await createClient(`History ${++n}`);
  const product = await createProduct(`History product ${++n}`, { clientId: client.id });
  const todo = await createTodo(product.id, "Change the docs", BY_HUMAN);
  const session = await createSession("todo", todo.id, "Do");
  return { client, product, todo, session, tools: await todoDocsTools(product.id, todo.id, session.id) };
}

describe("doc_history", () => {
  it("lists a document's versions newest first, and diffs any two", async () => {
    const { product, todo, session, tools } = await aDo();
    const doc = await createDoc({ productId: product.id }, "Runbook", "# Runbook\n\nStep one.\nStep two.\n", "", session.id);
    await call(tools, "edit_doc", { doc_id: doc.id, old_string: "Step two.", new_string: "Step two, then three." });
    await call(tools, "update_doc", { doc_id: doc.id, title: "The runbook" });

    const listed = await call(tools, "doc_history", { doc_id: doc.id });
    expect(listed).toMatchObject({ documentId: doc.id, title: "The runbook", version: 3 });
    expect(listed.versions.map((v: { version: number; kind: string }) => [v.version, v.kind])).toEqual([
      [3, "edit"],
      [2, "edit"],
      [1, "create"],
    ]);
    expect(listed.versions[1]).toMatchObject({ writtenBy: { session: session.id, ref: todo.ref }, added: 12, removed: 0 });

    const diff = await call(tools, "doc_history", { doc_id: doc.id, from: 1, to: 3 });
    expect(diff.diff).toBe("  # Runbook\n  \n  Step one.\n- Step two.\n+ Step two, then three.");
    expect(diff.titleWas).toBe("Runbook");
    const before = await call(tools, "doc_history", { doc_id: doc.id, to: 2 });
    expect(before.from.version).toBe(1);

    const v1 = await call(tools, "read_doc", { doc_id: doc.id, version: 1 });
    expect(v1).toMatchObject({ version: 1, kind: "create", title: "Runbook", content: "# Runbook\n\nStep one.\nStep two.\n" });
  });

  it("lists by todo the versions its sessions wrote", async () => {
    const { product, todo, session, tools } = await aDo();
    const doc = await createDoc({ productId: product.id }, "Mine", "a", "", session.id);
    await createDoc({ productId: product.id }, "Someone else's", "b");
    await call(tools, "update_doc", { doc_id: doc.id, content: "aa" });
    const listed = await call(tools, "doc_history", { todo_id: todo.ref });
    expect(listed.versions.map((v: { documentId: string; version: number }) => [v.documentId, v.version])).toEqual([
      [doc.id, 2],
      [doc.id, 1],
    ]);
  });

  it("still reads a deleted document's history, under its last owner", async () => {
    const { product, session, tools } = await aDo();
    const doc = await createDoc({ productId: product.id }, "Short-lived", "gone soon", "", session.id);
    await call(tools, "delete_doc", { doc_id: doc.id });
    await expect(tool(tools, "read_doc").run({ doc_id: doc.id } as never)).rejects.toThrow(/it was deleted, and its versions still read/);
    const listed = await call(tools, "doc_history", { doc_id: doc.id });
    expect(listed).toMatchObject({ deleted: true, versions: [{ version: 2, kind: "delete" }, { version: 1, kind: "create" }] });
    expect((await call(tools, "read_doc", { doc_id: doc.id, version: 2 })).content).toBe("gone soon");

    const stranger = await aDo();
    await expect(tool(stranger.tools, "doc_history").run({ doc_id: doc.id } as never)).rejects.toThrow(/outside what this session may read/);
    await expect(tool(stranger.tools, "read_doc").run({ doc_id: doc.id, version: 1 } as never)).rejects.toThrow(/outside what this session may read/);
  });

  it("refuses every version of a purged document, naming who purged it, and Audit records the purge", async () => {
    const { product, session, tools } = await aDo();
    const doc = await createDoc({ productId: product.id }, "Copied rows", "another client's rows", "", session.id);
    await call(tools, "update_doc", { doc_id: doc.id, content: "more of them" });
    const ada = { id: `person-purge-${++n}`, name: "Ada" };
    await expect(purgeDocument(doc.id, ada)).rejects.toThrow(/still exists: delete it first/);
    await call(tools, "delete_doc", { doc_id: doc.id });
    expect((await call(tools, "read_doc", { doc_id: doc.id, version: 1 })).content).toBe("another client's rows");

    expect(await purgeDocument(doc.id, ada)).toEqual({ title: "Copied rows", purged: 3 });
    for (const version of [1, 2, 3, 4]) {
      await expect(tool(tools, "read_doc").run({ doc_id: doc.id, version } as never)).rejects.toThrow(/\("Copied rows"\) was purged by Ada at .*: none of its versions can be read/);
    }
    await expect(tool(tools, "doc_history").run({ doc_id: doc.id } as never)).rejects.toThrow(/was purged by Ada/);
    await expect(tool(tools, "doc_history").run({ doc_id: doc.id, from: 1, to: 2 } as never)).rejects.toThrow(/was purged by Ada/);
    await expect(tool(tools, "read_doc").run({ doc_id: doc.id } as never)).rejects.toThrow(/an Admin has since purged its versions/);
    expect(await getDocVersion(doc.id, 2)).toBeNull();
    expect(await purgeLookup(doc.id)).toMatchObject({ state: "purged", title: "Copied rows", by: "Ada" });
    await expect(purgeDocument(doc.id, ada)).rejects.toThrow(/already purged/);

    const stranger = await aDo();
    await expect(tool(stranger.tools, "read_doc").run({ doc_id: doc.id, version: 1 } as never)).rejects.toThrow(/outside what this session may read/);

    const [decision] = await listDecisions({ kind: "purge", productId: product.id });
    expect(decision).toMatchObject({ personName: "Ada", kind: "purge", productId: product.id });
    expect(decision.what).toBe(`Purged the 3 versions of the deleted document "Copied rows" (${doc.id}), last owned by ${product.name}`);
  });

  it("refuses a live document's history to a session that reaches none of it", async () => {
    const { product, session } = await aDo();
    const doc = await createDoc({ productId: product.id }, "Private", "theirs", "", session.id);
    const stranger = await aDo();
    await expect(tool(stranger.tools, "doc_history").run({ doc_id: doc.id } as never)).rejects.toThrow(/outside what this session may read/);
  });

  it("holds each version to the owner it was written under, across a move to another client", async () => {
    const before = await aDo();
    const after = await aDo();
    const doc = await createDoc({ productId: before.product.id }, "Travelling", "written at the first client\n");
    await updateDoc(doc.id, { content: "still at the first client\n" });
    await moveDoc(doc.id, { productId: after.product.id });
    await updateDoc(doc.id, { content: "now at the second client\n" });

    const theirs = await call(after.tools, "doc_history", { doc_id: doc.id });
    expect(theirs.versions.map((v: { version: number }) => v.version)).toEqual([4, 3]);
    await expect(tool(after.tools, "read_doc").run({ doc_id: doc.id, version: 2 } as never)).rejects.toThrow(/outside what this session may read/);
    await expect(tool(after.tools, "doc_history").run({ doc_id: doc.id, from: 2, to: 3 } as never)).rejects.toThrow(/outside what this session may read/);
    expect((await call(after.tools, "read_doc", { doc_id: doc.id, version: 3 })).content).toBe("still at the first client\n");

    const first = await call(before.tools, "doc_history", { doc_id: doc.id });
    expect(first.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);

    await deleteDoc(doc.id);
    const third = await aDo();
    await expect(tool(third.tools, "doc_history").run({ doc_id: doc.id } as never)).rejects.toThrow(/outside what this session may read/);
    expect((await call(before.tools, "doc_history", { doc_id: doc.id })).versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
  });

  it("reads a secret written and then taken out as redacted", async () => {
    forgetRules();
    const { product, session, tools } = await aDo();
    // Built in two, so a secret scan of the tree reads no key in this file.
    const key = "AKIA" + "BOGUSBOGUSBOGUS7";
    const doc = await createDoc({ productId: product.id }, "Leaky", `The key is ${key}.\n`, "", session.id);
    await call(tools, "edit_doc", { doc_id: doc.id, old_string: `The key is ${key}.`, new_string: "The key is rotated." });
    const v1 = await call(tools, "read_doc", { doc_id: doc.id, version: 1 });
    expect(v1.content).not.toContain(key);
    expect(v1.content).toContain("[redacted: AWS access key");
    expect(v1.redacted).toBe(1);
    const diff = await call(tools, "doc_history", { doc_id: doc.id, from: 1, to: 2 });
    expect(diff.diff).not.toContain(key);
    expect(diff.redacted).toBe(1);
  });

  it("redacts a secret that one write began and the next completed", async () => {
    forgetRules();
    const { product, session, tools } = await aDo();
    const doc = await createDoc({ productId: product.id }, "Split", "The key is AKIABOGUS\n", "", session.id);
    await call(tools, "edit_doc", { doc_id: doc.id, old_string: "AKIABOGUS", new_string: "AKIA" + "BOGUSBOGUSBOGUS7" });
    const v2 = await call(tools, "read_doc", { doc_id: doc.id, version: 2 });
    expect(v2.content).toMatch(/^The key is \[redacted: AWS access key/);
    const diff = await call(tools, "doc_history", { doc_id: doc.id, from: 1, to: 2 });
    expect(diff.diff).not.toContain("BOGUSBOGUS7");
    expect(diff.diff).toContain("+ The key is [redacted: AWS access key");
  });
});

/** Every version of these documents, written at one instant: the clock held across a burst (2.38). */
async function holdClock(docIds: string[], at: string) {
  for (const id of docIds) await connection.db.prepare("UPDATE document_versions SET at = ?::timestamptz WHERE document_id = ?").run(at, id);
}

type Row = { documentId: string; version: number; kind: string; at: string; trustTodo?: string };

/** Every page of a listing, following `next` to the end. */
async function allPages(tools: HarnessTool[], args: object): Promise<{ pages: number; rows: Row[] }> {
  const rows: Row[] = [];
  let pages = 0;
  let before: string | undefined;
  do {
    const page = await call(tools, "doc_history", { ...args, ...(before ? { before } : {}) });
    rows.push(...page.versions);
    before = page.next;
    pages++;
  } while (before);
  return { pages, rows };
}

describe("doc_history over a product and a window (AFK-10238)", () => {
  it("lists every version written to the product's own documents in the window, role documents included, and none a todo or a session owns", async () => {
    const { product, todo, session, tools } = await aDo();
    const runbook = await createDoc({ productId: product.id }, "Runbook", "one\n", "", session.id);
    await call(tools, "edit_doc", { doc_id: runbook.id, old_string: "one", new_string: "one, two" });
    const standard = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "Proof.\n");
    const attachment = await createDoc({ todoId: todo.id }, "What this pass settled", "settled", "", session.id);
    const exploration = await createSession("product", product.id, "Shape a thing");
    const plan = await createDoc({ sessionId: exploration.id, plan: true }, "Plan", "draft", "", exploration.id);
    await call(tools, "update_doc", { doc_id: attachment.id, content: "settled again" });

    const listed = await call(tools, "doc_history", { since: "2000-01-01" });
    expect(listed.product).toBe(product.name);
    expect(listed.versions.map((v: Row) => [v.documentId, v.version, v.kind])).toEqual([
      [standard.id, 1, "create"],
      [runbook.id, 2, "edit"],
      [runbook.id, 1, "create"],
    ]);
    expect(listed.versions.map((v: Row) => v.documentId)).not.toContain(attachment.id);
    expect(listed.versions.map((v: Row) => v.documentId)).not.toContain(plan.id);
    expect(listed.versions[1]).toMatchObject({
      title: "Runbook",
      folder: "",
      writtenBy: { session: session.id, ref: todo.ref, job: "do" },
      added: 5,
      removed: 0,
    });
    expect(listed.versions[0].owner).toEqual({ productId: product.id, roleJob: "tech_lead" });
    expect(listed.next).toBeUndefined();
  });

  it("holds to the window's ends, and reads another product only where the session reaches it", async () => {
    const { product, session, tools } = await aDo();
    const old = await createDoc({ productId: product.id }, "Old", "a", "", session.id);
    const mid = await createDoc({ productId: product.id }, "Middle", "b", "", session.id);
    const late = await createDoc({ productId: product.id }, "Late", "c", "", session.id);
    await holdClock([old.id], "2026-11-17T23:59:59.999Z");
    await holdClock([mid.id], "2026-11-18T09:00:00.000Z");
    await holdClock([late.id], "2026-11-25T00:00:00.000Z");
    const window = await call(tools, "doc_history", { since: "2026-11-18", until: "2026-11-25" });
    expect(window).toMatchObject({ since: "2026-11-18T00:00:00.000Z", until: "2026-11-25T00:00:00.000Z" });
    expect(window.versions.map((v: Row) => v.documentId)).toEqual([mid.id]);

    // A sibling product of the same client is read by right; another client's is refused, naming nothing it holds.
    const sibling = await aDo(product.clientId!);
    const theirs = await call(sibling.tools, "doc_history", { since: "2026-11-18", product_id: product.id });
    expect(theirs.versions.map((v: Row) => v.documentId)).toEqual([late.id, mid.id]);
    const stranger = await aDo();
    await expect(tool(stranger.tools, "doc_history").run({ since: "2026-11-18", product_id: product.id } as never)).rejects.toThrow(
      /outside what this session may read/,
    );
  });

  it("refuses a call that mixes its reads, or a window it can't read", async () => {
    const { product, tools } = await aDo();
    const run = (args: object) => tool(tools, "doc_history").run(args as never);
    await expect(run({ since: "2026-11-18", doc_id: "d" })).rejects.toThrow(/name one of doc_id, todo_id or since/);
    await expect(run({ until: "2026-11-18" })).rejects.toThrow(/name one of doc_id, todo_id or since/);
    await expect(run({ doc_id: "d", product_id: product.id })).rejects.toThrow(/until and product_id read a window: pass since/);
    await expect(run({ since: "2026-11-18", to: 2 })).rejects.toThrow(/from and to diff one document's versions: pass doc_id/);
    await expect(run({ since: "last tuesday" })).rejects.toThrow(/since must be an ISO date or time, such as 2026-11-18 or 2026-11-18T09:30:00Z, not "last tuesday"/);
    await expect(run({ since: "2026-11-18", until: "2026-11-18" })).rejects.toThrow(/until comes after since/);
    await expect(run({ since: "2026-11-18", product_id: "no-such-product" })).rejects.toThrow(/no product no-such-product/);
  });

  it("pages a burst written in one millisecond across documents, each version once, one document's versions in order", async () => {
    const { product, session, tools } = await aDo();
    const docs: { id: string }[] = [];
    for (let i = 0; i < 8; i++) docs.push(await createDoc({ productId: product.id }, `Burst ${i}`, "x", "", session.id));
    for (let i = 0; i < 6; i++) await call(tools, "update_doc", { doc_id: docs[0].id, content: "x".repeat(i + 2) });
    for (const d of docs.slice(1)) for (let i = 0; i < 2; i++) await call(tools, "update_doc", { doc_id: d.id, content: `y${i}` });
    // 7 versions of the first and 3 of each other: 28, past a page of 20, all at one instant.
    await holdClock(docs.map((d) => d.id), "2026-11-20T12:00:00.000Z");

    const { pages, rows } = await allPages(tools, { since: "2026-11-20" });
    expect(pages).toBe(2);
    const keys = rows.map((r) => `${r.documentId}:${r.version}`);
    expect(keys).toHaveLength(28);
    expect(new Set(keys).size).toBe(28);
    expect(new Set(keys)).toEqual(new Set(docs.flatMap((d, i) => Array.from({ length: i === 0 ? 7 : 3 }, (_, v) => `${d.id}:${v + 1}`))));
    expect(rows.filter((r) => r.documentId === docs[0].id).map((r) => r.version)).toEqual([7, 6, 5, 4, 3, 2, 1]);
  });

  it("names the trust todo on the version an amendment's Accept wrote, an edit's and a rewrite's alike", async () => {
    const product = await createProduct(`Accepts ${++n}`);
    await setProductRole(product.id, "ops_manager", true);
    const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "## Scope\n\nSessions may read logs on stg.\n");
    await setDocAccepted(policy.id, true);
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const opsTools = opsManagerTools(product.id, ops.id);
    const work = await createTodo(product.id, "Read stg's events", BY_HUMAN);
    const accepter = { id: "person-1", name: "Ada" };

    const edit = JSON.parse(
      (await tool(opsTools, "file_trust").run({ title: "Events too", body: "why", for: [work.ref], old_string: "logs on stg", new_string: "logs and events on stg" } as never)) as string,
    );
    const editAmendment = (await pendingAmendmentFor((await getTodo(edit.ref))!.id))!;
    await settlePendingAmendment(editAmendment.id, "accepted", null, accepter);
    const rewrite = JSON.parse(
      (await tool(opsTools, "file_trust").run({ title: "Shorter", body: "why", for: [work.ref], rewrite: "## Scope\n\nLogs and events on stg.\n" } as never)) as string,
    );
    const rewriteAmendment = (await pendingAmendmentFor((await getTodo(rewrite.ref))!.id))!;
    await settlePendingAmendment(rewriteAmendment.id, "accepted", null, accepter);
    const editWrote = (await getAmendment(editAmendment.id))!.wrote;
    const rewriteWrote = (await getAmendment(rewriteAmendment.id))!.wrote;
    expect(editWrote).not.toBeNull();
    expect(rewriteWrote).toBe(editWrote! + 1);

    const reader = await createSession("todo", work.id, "Do");
    const listed = await call(await todoDocsTools(product.id, work.id, reader.id), "doc_history", { since: "2000-01-01" });
    const accepts = listed.versions.filter((v: Row) => v.kind === "accept");
    expect(accepts.map((v: Row) => [v.version, v.trustTodo])).toEqual([
      [rewriteWrote, rewrite.ref],
      [editWrote, edit.ref],
      // The document's own acceptance, by hand, carried no amendment.
      [2, undefined],
    ]);
    expect(accepts[0]).toMatchObject({ acceptedBy: "Ada", writtenBy: { session: ops.id, job: "ops_manager" } });
    expect(listed.versions.filter((v: Row) => v.kind !== "accept").every((v: Row) => v.trustTodo === undefined)).toBe(true);
  });
});

describe("doc_history by todo, paged (AFK-10238)", () => {
  it("pages versions sharing the millisecond of a page's last row without skipping one", async () => {
    const { product, todo, session, tools } = await aDo();
    const docs: { id: string }[] = [];
    for (let i = 0; i < 25; i++) docs.push(await createDoc({ productId: product.id }, `Mine ${i}`, "a", "", session.id));
    await holdClock(docs.map((d) => d.id), "2026-11-21T08:00:00.000Z");
    const { pages, rows } = await allPages(tools, { todo_id: todo.ref });
    expect(pages).toBe(2);
    expect(new Set(rows.map((r) => r.documentId))).toEqual(new Set(docs.map((d) => d.id)));
    expect(rows).toHaveLength(25);
  });

  it("still takes a bare time as the page before, as the cursor before AFK-10238 was", async () => {
    const { product, todo, session, tools } = await aDo();
    const older = await createDoc({ productId: product.id }, "Older", "a", "", session.id);
    const newer = await createDoc({ productId: product.id }, "Newer", "b", "", session.id);
    await holdClock([older.id], "2026-11-21T08:00:00.000Z");
    await holdClock([newer.id], "2026-11-21T09:00:00.000Z");
    const page = await call(tools, "doc_history", { todo_id: todo.ref, before: "2026-11-21T09:00:00.000Z" });
    expect(page.versions.map((v: Row) => v.documentId)).toEqual([older.id]);
  });
});

describe("the diff a session reads", () => {
  it("folds unchanged stretches and keeps a little context", () => {
    const a = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const b = a.replace("line 10\n", "line ten\n");
    expect(diffText(a, b).text).toBe("… 8 unchanged lines\n  line 8\n  line 9\n- line 10\n+ line ten\n  line 11\n  line 12\n… 7 unchanged lines");
  });

  it("is cut at its cap", () => {
    const { text, cut } = diffText("", "x".repeat(DIFF_CAP * 2));
    expect(cut).toBe(true);
    expect(text).toHaveLength(DIFF_CAP);
  });
});
