import { describe, expect, it } from "vitest";
import { claimUntoldAmendments, getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { acceptedByName, createDoc, getDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { leanInboxItem } from "@/lib/domain/activity";
import { type AmendedDocument } from "@/lib/domain/amendments";
import { BY_HUMAN } from "@/lib/domain/todos";
import { BALANCE_STANDARD_TITLE, QUALITY_REGISTER_TITLE } from "@/lib/domain/sessions";
import { amendmentGate, rewriteRefusal, rewriteVersion, settlePendingAmendment } from "@/lib/amendments";
import { amendmentDetail } from "@/lib/inbox/amendments";
import { itemPhrase } from "@/lib/inbox-push";
import { holdLine } from "@/lib/holds";
import { readInbox } from "@/lib/inbox";
import { amendmentsAnsweredTask, securityAmendmentsAnsweredTask } from "@/lib/wakes";
import "@/lib/session-manager"; // hands the launch specs and their hooks their manager (AFK-5218)
import { roleDocsTools } from "./docs";
import { opsManagerTools } from "./ops-manager";
import { signedDocAmendmentTools } from "./signed-amendments";

/*
 * AFK-6983: a rewrite replaces a signed document whole. The drafting role
 * sends the whole new text and no old text; the amendment records the
 * accepted version it replaces; Accept writes it only while that version is
 * still the accepted one, and any other change accepted first settles it at
 * once as not written.
 */

const POLICY = "## Scope\n\nSessions may read logs on stg.\n";
const REWRITTEN = "## Scope\n\nSessions may read logs and events on stg.\n\n## Money\n\nNothing past £50.\n";
const LAURENCE = { id: "person-1", name: "Laurence" };

const run = async (tools: { name: string; run: (a: never) => unknown }[], name: string, args: Record<string, unknown>) =>
  JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);

/** A product whose Ops policy is accepted at version 2 or later, with its ops manager's tools and a work todo a trust todo can hold. */
async function opsBoard() {
  const product = await createProduct(`Rewrite ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "ops_manager", true);
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", POLICY);
  await setDocAccepted(policy.id, true);
  const ops = await createSession("product", product.id, "Ops", "ops_manager");
  const tools = opsManagerTools(product.id, ops.id);
  const work = await createTodo(product.id, "Read stg's events", BY_HUMAN);
  return { product, policy, ops, tools, work };
}

describe("a rewrite of the Ops policy (AFK-6983)", () => {
  it("is filed whole with no old text, records the version it replaces, and reads as a rewrite everywhere the Inbox names it", async () => {
    const { product, policy, tools, work } = await opsBoard();
    const filed = await run(tools, "file_trust", { title: "A shorter Ops policy", body: "Part 2 maps every section.", for: [work.ref], rewrite: REWRITTEN });
    const trust = (await getTodo(filed.ref))!;
    const pending = (await pendingAmendmentFor(trust.id))!;
    const version = (await getDoc(policy.id))!;
    expect(pending).toMatchObject({ document: "ops_manager", oldString: "", newString: REWRITTEN, rewrites: expect.any(Number), wrote: null, creates: false });
    expect(pending.rewrites).toBeGreaterThanOrEqual(2);
    expect(filed.amendment).toEqual({ rewrite: REWRITTEN, rewrites: pending.rewrites });
    expect(version.content).toBe(POLICY);

    const item = (await readInbox()).items.find((i) => i.key === `amendment:${pending.id}`)!;
    expect(item).toMatchObject({ kind: "amendment", subject: "Ops policy, rewrite", ref: trust.ref, snippet: "A shorter Ops policy" });
    // It names no earlier decision, so it reads as a new one (AFK-13045).
    expect(leanInboxItem(item).amendment).toEqual({ id: pending.id, document: "ops_manager", rewrite: true, newDecision: true });
    expect(itemPhrase(item)).toBe(`${product.name}'s Ops policy, rewrite (a new decision)`);
    expect(amendmentGate(pending, product.name, trust).what).toBe(`${product.name}'s Ops policy, rewrite: A shorter Ops policy`);
    // The hold line and the ref's badge name the document alone, as a first draft's do.
    expect(holdLine(trust, "ops_manager")).toBe("Trust · waiting on an Ops policy amendment");

    const detail = await amendmentDetail(pending);
    expect(detail).toMatchObject({ rewrite: true, oldString: "", newString: REWRITTEN, rewrites: { docId: policy.id, version: pending.rewrites, wrote: null } });
  });

  it("writes the new text whole on Accept, stamped by the person who answered, and records the version it wrote", async () => {
    const { policy, tools, work } = await opsBoard();
    const filed = await run(tools, "file_trust", { title: "A shorter Ops policy", body: "why", for: [work.ref], rewrite: REWRITTEN });
    const pending = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    const settled = await settlePendingAmendment(pending.id, "accepted", null, LAURENCE);
    expect(settled).toMatchObject({ outcome: "accepted", answeredBy: LAURENCE });
    const written = (await getDoc(policy.id))!;
    expect(written.content).toBe(REWRITTEN);
    expect(await acceptedByName(policy.id)).toBe("Laurence");
    const after = (await getAmendment(pending.id))!;
    expect(after.wrote).toBeGreaterThan(pending.rewrites!);
    expect((await amendmentDetail(after)).rewrites).toEqual({ docId: policy.id, version: pending.rewrites, wrote: after.wrote });
  });

  it("settles at once as not written when another change is accepted first, and its role is told", async () => {
    const { policy, tools, work } = await opsBoard();
    const rewrite = await run(tools, "file_trust", { title: "A shorter Ops policy", body: "why", for: [work.ref], rewrite: REWRITTEN });
    const edit = await run(tools, "file_trust", { title: "Events too", body: "why", for: [work.ref], old_string: "logs on stg", new_string: "logs and events on stg" });
    const waiting = (await pendingAmendmentFor((await getTodo(rewrite.ref))!.id))!;
    const change = (await pendingAmendmentFor((await getTodo(edit.ref))!.id))!;
    await settlePendingAmendment(change.id, "accepted", null, LAURENCE);

    const moved = (await getAmendment(waiting.id))!;
    expect(moved).toMatchObject({ outcome: "refused", answeredBy: null, wrote: null });
    // No Accept is drawn for it: it no longer waits, and an Accept now settles nothing.
    expect((await readInbox()).items.some((i) => i.key === `amendment:${waiting.id}`)).toBe(false);
    expect(await settlePendingAmendment(waiting.id, "accepted", null, LAURENCE)).toBeNull();
    expect((await getDoc(policy.id))!.content).toBe(POLICY.replace("logs on stg", "logs and events on stg"));

    const told = await claimUntoldAmendments(moved.productId);
    expect(told.map((a) => a.id)).toEqual(expect.arrayContaining([waiting.id, change.id]));
    const task = String(amendmentsAnsweredTask([{ trustRef: rewrite.ref, trustTitle: "A shorter Ops policy", outcome: "refused", note: moved.note, by: null }]));
    expect(task).toContain(`${rewrite.ref} ("A shorter Ops policy"): settled unanswered, and nothing was written`);
    expect(task).toContain(`redraft it with draft_amendment on ${rewrite.ref}`);
  });

  it("settles at once when a person accepts a direct write to the document on its card", async () => {
    const { product, policy, ops, tools, work } = await opsBoard();
    const rewrite = await run(tools, "file_trust", { title: "A shorter Ops policy", body: "why", for: [work.ref], rewrite: REWRITTEN });
    const waiting = (await pendingAmendmentFor((await getTodo(rewrite.ref))!.id))!;
    const docs = roleDocsTools({ productId: product.id, roleJob: "ops_manager" }, ops.id, async () => ({ approved: true, by: LAURENCE }));
    await run(docs, "edit_doc", { doc_id: policy.id, old_string: "logs on stg", new_string: "logs and events on stg" });
    expect(await getAmendment(waiting.id)).toMatchObject({ outcome: "refused" });
  });

  it("refuses at Accept where the version moved without settling it, as the backstop", async () => {
    const { policy, tools, work } = await opsBoard();
    const filed = await run(tools, "file_trust", { title: "A shorter Ops policy", body: "why", for: [work.ref], rewrite: REWRITTEN });
    const pending = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    // The store's own stamp, which settles nothing by itself: as a seed or a write from outside the tools would.
    await setDocAccepted(policy.id, true);
    expect(await settlePendingAmendment(pending.id, "accepted", null, LAURENCE)).toMatchObject({ outcome: "refused", note: expect.stringMatching(/the document had moved since it was drafted/) });
    expect((await getDoc(policy.id))!.content).toBe(POLICY);
  });

  it("is redrafted with draft_amendment's rewrite, and refused beside an edit or for a policy not accepted", async () => {
    const { tools, work } = await opsBoard();
    const filed = await run(tools, "file_trust", { title: "Events", body: "why", for: [work.ref], old_string: "logs on stg", new_string: "logs and events on stg" });
    const redrafted = await run(tools, "draft_amendment", { trust: filed.ref, rewrite: REWRITTEN });
    expect(await pendingAmendmentFor((await getTodo(filed.ref))!.id)).toMatchObject({ id: redrafted.amendment, rewrites: expect.any(Number), newString: REWRITTEN });
    await expect(run(tools, "draft_amendment", { trust: filed.ref, rewrite: REWRITTEN, old_string: "a", new_string: "b" })).rejects.toThrow(/pass it alone/);
    await expect(run(tools, "file_trust", { title: "x", body: "y", for: [work.ref], rewrite: POLICY })).rejects.toThrow(/nothing to change/);
    await expect(run(tools, "file_trust", { title: "x", body: "y", for: [work.ref] })).rejects.toThrow(/old_string and new_string, or rewrite/);

    const fresh = await createProduct(`Unsigned ${Math.random().toString(36).slice(2)}`);
    await createDoc({ productId: fresh.id, roleJob: "ops_manager" }, "Ops policy", POLICY);
    const work2 = await createTodo(fresh.id, "w", BY_HUMAN);
    await expect(run(opsManagerTools(fresh.id, "s"), "file_trust", { title: "x", body: "y", for: [work2.ref], rewrite: REWRITTEN })).rejects.toThrow(/not accepted/);
  });
});

/** The other signed documents whose panes draw text, through each role's own tools. */
const TEXT_DOCUMENTS: { document: Exclude<AmendedDocument, "ops_manager" | "architect">; title: string }[] = [
  { document: "security_lead", title: "Security standard" },
  { document: "tech_lead", title: QUALITY_REGISTER_TITLE },
  { document: "delivery_lead", title: BALANCE_STANDARD_TITLE },
];

describe("a rewrite of each other text document (AFK-6983)", () => {
  for (const { document, title } of TEXT_DOCUMENTS) {
    it(`takes the ${title} whole, and Accept writes it`, async () => {
      const product = await createProduct(`Rewrite ${document} ${Math.random().toString(36).slice(2)}`);
      await setProductRole(product.id, document, true);
      const session = await createSession("product", product.id, "Role", document);
      // The Quality register keeps its shape (AFK-3674), so its text is a register.
      const before = document === "tech_lead" ? "| Q1 | Speed | p95 under 1 s | Route timings | None yet | Tech lead |\n" : "## Rules\n\nOne.\n";
      const after = document === "tech_lead" ? "| Q1 | Speed | p95 under 800 ms | Route timings | None yet | Tech lead |\n" : "## Rules\n\nOne.\n\nTwo.\n";
      const doc = await createDoc({ productId: product.id, roleJob: document }, title, before);
      await setDocAccepted(doc.id, true);
      const tools = signedDocAmendmentTools(product.id, session.id, document, "a change");
      const filed = await run(tools, "file_trust", { title: "Rewritten", body: "why", rewrite: after });
      const pending = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
      expect(pending).toMatchObject({ document, oldString: "", newString: after, rewrites: expect.any(Number) });
      const item = (await readInbox()).items.find((i) => i.key === `amendment:${pending.id}`)!;
      expect(item.subject).toBe(`${title}, rewrite`);
      await settlePendingAmendment(pending.id, "accepted", null, LAURENCE);
      expect((await getDoc(doc.id))!.content).toBe(after);
      expect(String(securityAmendmentsAnsweredTask([{ trustRef: "AFK-1", trustTitle: "R", outcome: "refused", note: null, by: null }], title))).toContain(
        `settled unanswered: the ${title} had moved under it`,
      );
    });
  }
});

describe("documents that take no rewrite (AFK-6983)", () => {
  it("refuses one for the Architecture, whose tools don't offer it", async () => {
    const product = await createProduct(`Arch ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "architect", true);
    const doc = await createDoc({ productId: product.id, roleJob: "architect" }, "Architecture", "C4Context\n");
    await setDocAccepted(doc.id, true);
    const tools = signedDocAmendmentTools(product.id, "s", "architect", "a change of shape");
    expect(Object.keys(tools.find((t) => t.name === "file_trust")!.schema)).not.toContain("rewrite");
    expect(rewriteRefusal("architect")).toMatch(/Architecture takes no rewrite/);
    await expect(rewriteVersion(product.id, "C4Context\nnew", "architect")).rejects.toThrow(/Architecture takes no rewrite/);
  });

  it("refuses one for a Working agreement, the ops manager's document on an unmanaged product", async () => {
    const product = await createProduct(`Unmanaged ${Math.random().toString(36).slice(2)}`, { managed: false });
    const doc = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Working agreement", "# Working agreement\n");
    await setDocAccepted(doc.id, true);
    await expect(rewriteVersion(product.id, "# Working agreement\nnew", "ops_manager")).rejects.toThrow(/Working agreement takes no rewrite/);
    expect(rewriteRefusal("ops_manager", true)).toBeNull();
  });
});
