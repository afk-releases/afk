import { describe, expect, it } from "vitest";
import { getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { createDoc, getDoc, setDocAccepted, signedDocFor } from "@/lib/store/bound/docs";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { leanInboxItem } from "@/lib/domain/activity";
import { BALANCE_STANDARD_TITLE, QUALITY_REGISTER_TITLE } from "@/lib/domain/sessions";
import { amendmentGate, settlePendingAmendment } from "@/lib/amendments";
import { roleDocsTools } from "./docs";
import { readInbox } from "@/lib/inbox";
import { policyCardRefusal } from "@/lib/session-hooks";
import "@/lib/session-manager"; // hands the launch specs and their hooks their manager (AFK-5218), which nothing else here loads since AFK-5225
import { securityAmendmentsAnsweredTask } from "@/lib/wakes";
import { signedDocAmendmentTools } from "./signed-amendments";
import { deliveryLeadTools } from "./delivery-lead";

/**
 * The Quality register amended in the Inbox (AFK-2051), as the Security
 * standard is (AFK-1004): the tech lead files an exact edit on a trust todo,
 * it waits in the Inbox, and the user's Accept writes it.
 */
const REGISTER = "| Q8 | Accessibility | WCAG 2.2 AA | Automated accessibility checks on the tier | None yet | UX manager |\n";

async function board() {
  const product = await createProduct(`Register ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "tech_lead", true);
  const lead = await createSession("product", product.id, "Codebase pass", "tech_lead");
  const register = await createDoc({ productId: product.id, roleJob: "tech_lead" }, QUALITY_REGISTER_TITLE, REGISTER);
  await setDocAccepted(register.id, true);
  const tools = signedDocAmendmentTools(product.id, lead.id, "tech_lead", "a cell to correct");
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);
  return { product, lead, register, call };
}

describe("a Quality register amendment (AFK-2051)", () => {
  it("waits in the Inbox with the exact edit, and an Accept writes it with who accepted", async () => {
    const { product, register, call } = await board();
    const filed = await call("file_trust", {
      title: "Q8 is held by no check yet",
      body: "No accessibility check exists (AFK-2045).",
      old_string: "Automated accessibility checks on the tier",
      new_string: "None yet",
    });
    const trust = (await getTodo(filed.ref))!;
    const pending = (await pendingAmendmentFor(trust.id))!;
    expect(pending).toMatchObject({ document: "tech_lead", oldString: "Automated accessibility checks on the tier", newString: "None yet" });

    const item = (await readInbox()).items.find((i) => i.key === `amendment:${pending.id}`)!;
    expect(item).toMatchObject({ kind: "amendment", subject: "Quality register amendment", ref: trust.ref });
    expect(item.amendment).toMatchObject({ document: "tech_lead", why: "No accessibility check exists (AFK-2045)." });
    expect((await getDoc(register.id))!.content).toBe(REGISTER);

    const before = (await getDoc(register.id))!.acceptedAt!;
    const settled = await settlePendingAmendment(pending.id, "accepted", null, { id: "person-1", name: "Laurence" });
    expect(settled).toMatchObject({ outcome: "accepted", answeredBy: { id: "person-1", name: "Laurence" } });
    const written = (await getDoc(register.id))!;
    expect(written.content).toBe(REGISTER.replace("Automated accessibility checks on the tier", "None yet"));
    expect(written.acceptedAt! >= before).toBe(true);
  });

  it("writes nothing on a decline", async () => {
    const { register, call } = await board();
    const filed = await call("file_trust", { title: "Retire Q8", body: "why", old_string: "UX manager", new_string: "Tech lead" });
    const pending = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    expect(await settlePendingAmendment(pending.id, "rejected", "keep the UX manager", null)).toMatchObject({ outcome: "rejected" });
    expect((await getDoc(register.id))!.content).toBe(REGISTER);
  });

  it("refuses an edit that does not apply to the register as it stands, filing nothing", async () => {
    const { call } = await board();
    await expect(call("file_trust", { title: "x", body: "y", old_string: "Q99", new_string: "Q100" })).rejects.toThrow(/does not apply to the Quality register/);
  });

  it("tells the tech lead the answer in the register's words", () => {
    const task = String(securityAmendmentsAnsweredTask([{ trustRef: "AFK-1", trustTitle: "Q8", outcome: "accepted", note: null }], "Quality register"));
    expect(task).toContain("your amendments to the Quality register");
    expect(task).toContain("written into the Quality register. Close AFK-1 done.");
  });

  it("points an unattended tech lead at file_trust, and any other session at the tech lead", async () => {
    const { product, lead } = await board();
    expect(await policyCardRefusal(lead.id, "edit", QUALITY_REGISTER_TITLE)).toMatch(/file_trust/);
    const pass = await createSession("product", product.id, "Exploration");
    expect(await policyCardRefusal(pass.id, "edit", QUALITY_REGISTER_TITLE)).toMatch(/hand the tech lead the exact wording/);
  });
});

/**
 * The Balance standard amended in the Inbox (AFK-2421), as the Quality
 * register is: through the Delivery lead's own surface, so the wiring is
 * proved as well as the route.
 */
const STANDARD = "## Order\n\n1. What stops the line or loses someone's work, oldest first.\n";

async function balanceBoard() {
  const product = await createProduct(`Balance ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "delivery_lead", true);
  const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
  const standard = await createDoc({ productId: product.id, roleJob: "delivery_lead" }, BALANCE_STANDARD_TITLE, STANDARD);
  await setDocAccepted(standard.id, true);
  const tools = deliveryLeadTools(product.id, lead.id);
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);
  return { product, lead, standard, tools, call };
}

describe("a Balance standard amendment (AFK-2421)", () => {
  it("is on the Delivery lead's surface, for its standard alone", async () => {
    const { tools } = await balanceBoard();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["file_trust", "draft_amendment", "read_upkeep"]));
    expect(tools.find((t) => t.name === "file_trust")!.description).toContain("this product's Balance standard");
  });

  it("waits in the Inbox with the exact edit, and an Accept writes it with who accepted", async () => {
    const { standard, call } = await balanceBoard();
    const filed = await call("file_trust", {
      title: "Security findings before defects",
      body: "Two judged-real findings sat behind defects for a week (read_upkeep, 24 Oct).",
      old_string: "1. What stops the line or loses someone's work, oldest first.",
      new_string: "1. What stops the line or loses someone's work, oldest first.\n2. A security finding the Security lead judges real.",
    });
    const trust = (await getTodo(filed.ref))!;
    const pending = (await pendingAmendmentFor(trust.id))!;
    expect(pending).toMatchObject({ document: "delivery_lead", oldString: "1. What stops the line or loses someone's work, oldest first." });

    const item = (await readInbox()).items.find((i) => i.key === `amendment:${pending.id}`)!;
    expect(item).toMatchObject({ kind: "amendment", subject: "Balance standard amendment", ref: trust.ref });
    expect(item.amendment).toMatchObject({ document: "delivery_lead", oldString: pending.oldString, newString: pending.newString });
    expect((await getDoc(standard.id))!.content).toBe(STANDARD);

    const before = (await getDoc(standard.id))!.acceptedAt!;
    const settled = await settlePendingAmendment(pending.id, "accepted", null, { id: "person-1", name: "Laurence" });
    expect(settled).toMatchObject({ outcome: "accepted", document: "delivery_lead", answeredBy: { id: "person-1", name: "Laurence" } });
    const written = (await getDoc(standard.id))!;
    expect(written.content).toBe(STANDARD.replace(pending.oldString, pending.newString));
    expect(written.acceptedAt! >= before).toBe(true);
  });

  it("redrafts on its trust todo, and refuses an edit that does not apply", async () => {
    const { call } = await balanceBoard();
    await expect(call("file_trust", { title: "x", body: "y", old_string: "Q99", new_string: "Q100" })).rejects.toThrow(/does not apply to the Balance standard/);
    const filed = await call("file_trust", { title: "Newest first", body: "why", old_string: "oldest first", new_string: "newest first" });
    await call("draft_amendment", { trust: filed.ref, old_string: "oldest first", new_string: "oldest first, then by size" });
    expect((await pendingAmendmentFor((await getTodo(filed.ref))!.id))!).toMatchObject({ document: "delivery_lead", newString: "oldest first, then by size" });
  });

  it("tells the Delivery lead the answer in the standard's words, and points it at file_trust while the user is away", async () => {
    const { lead } = await balanceBoard();
    const task = String(securityAmendmentsAnsweredTask([{ trustRef: "AFK-1", trustTitle: "Order", outcome: "accepted", note: null }], BALANCE_STANDARD_TITLE));
    expect(task).toContain("written into the Balance standard. Close AFK-1 done.");
    expect(await policyCardRefusal(lead.id, "edit", BALANCE_STANDARD_TITLE)).toMatch(/file_trust/);
  });
});

/*
 * AFK-3547: a signed document's first draft is an Inbox item, redrawn on its
 * own trust todo with draft_amendment's content, and accepted into its
 * document there.
 */
describe("a first draft (AFK-3547)", () => {
  async function architect() {
    const product = await createProduct(`First drawing ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "architect", true);
    const session = await createSession("product", product.id, "Architect", "architect");
    const create = roleDocsTools({ productId: product.id, roleJob: "architect" }, session.id, async () => ({ approved: true })).find((t) => t.name === "create_doc")!;
    const tools = signedDocAmendmentTools(product.id, session.id, "architect", "a change of shape");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await (name === "create_doc" ? create : tools.find((t) => t.name === name)!).run(args as never)) as string);
    return { product, session, call };
  }

  it("is an Inbox item reading \"<Document>, first draft\", titled by its headline", async () => {
    const { product, call } = await architect();
    const filed = await call("create_doc", { title: "Architecture", content: "C4Context\n", headline: "The shop as it stands", why: "Read both repos." });
    const item = (await readInbox()).items.find((i) => i.key === `amendment:${filed.amendment}`)!;
    expect(item).toMatchObject({ kind: "amendment", subject: "Architecture, first draft", title: "The shop as it stands", snippet: "The shop as it stands", ref: filed.firstDraft });
    expect(item.amendment).toMatchObject({ document: "architect", creates: true, newString: "C4Context\n", why: "Read both repos." });
    expect(leanInboxItem(item).amendment).toEqual({ id: filed.amendment, document: "architect", creates: true, newDecision: true });
    expect(amendmentGate({ id: filed.amendment, productId: product.id, document: "architect", creates: true }, product.name, null).what).toBe(`${product.name}'s Architecture, first draft`);
  });

  it("is redrawn whole with draft_amendment's content after a decline, as a new item on the same trust todo", async () => {
    const { product, call } = await architect();
    const filed = await call("create_doc", { title: "Architecture", content: "first" });
    await settlePendingAmendment(filed.amendment, "rejected", "draw the cell too", null);
    // The declined trust todo still holds the document's first draft: a create files nothing beside it.
    expect(await call("create_doc", { title: "Architecture", content: "again" })).toMatchObject({ written: false, waiting: filed.firstDraft });
    const redrawn = await call("draft_amendment", { trust: filed.firstDraft, content: "second, with the cell" });
    expect(redrawn.amendment).not.toBe(filed.amendment);
    const trust = (await getTodo(filed.firstDraft))!;
    expect(await pendingAmendmentFor(trust.id)).toMatchObject({ id: redrawn.amendment, creates: true, newString: "second, with the cell" });
    await expect(call("draft_amendment", { trust: filed.firstDraft, content: "x", old_string: "a", new_string: "b" })).rejects.toThrow(/pass it alone/);
    await settlePendingAmendment(redrawn.amendment, "accepted", null, { id: "person-1", name: "Laurence" });
    const doc = (await getDoc((await signedDocFor(product.id, "architect"))!.id))!;
    expect(doc).toMatchObject({ content: "second, with the cell", acceptedAt: expect.any(String) });
  });

  it("supersedes the draft it replaces where Change it… sent it back", async () => {
    const { call } = await architect();
    const filed = await call("create_doc", { title: "Architecture", content: "first" });
    const redrawn = await call("draft_amendment", { trust: filed.firstDraft, content: "second" });
    expect((await getAmendment(filed.amendment))!.outcome).toBe("superseded");
    expect((await readInbox()).items.filter((i) => i.ref === filed.firstDraft).map((i) => i.key)).toEqual([`amendment:${redrawn.amendment}`]);
  });

  it("refuses content on a trust todo carrying a change, not a first draft", async () => {
    const { board: b } = { board };
    const { call } = await b();
    const filed = await call("file_trust", { title: "Retire Q8", body: "why", old_string: "UX manager", new_string: "Tech lead" });
    const tools = signedDocAmendmentTools((await getTodo(filed.ref))!.productId, "s", "tech_lead", "x");
    await expect(tools.find((t) => t.name === "draft_amendment")!.run({ trust: filed.ref, content: "whole" } as never)).rejects.toThrow(/carries no first draft/);
  });

  it("fills an unaccepted document of its role on Accept, rather than making a second", async () => {
    const { product, call } = await architect();
    const stale = await createDoc({ productId: product.id, roleJob: "architect" }, "Architecture", "left from a card");
    const filed = await call("create_doc", { title: "Architecture", content: "drawn" });
    await settlePendingAmendment(filed.amendment, "accepted", null, null);
    expect(await getDoc(stale.id)).toMatchObject({ content: "drawn", acceptedAt: expect.any(String) });
  });
});

/**
 * AFK-7945: a change that narrows and rewrites, and a correction that rewords
 * a rule, were both filed as narrowing; the `narrowing` field says how each is
 * filed, and only the Security lead's file_trust carries it.
 */
describe("file_trust's narrowing field (AFK-7945)", () => {
  const narrowingOf = (document: "security_lead" | "tech_lead") => {
    const trust = signedDocAmendmentTools("p", "s", document, "x").find((t) => t.name === "file_trust")!;
    return (trust.schema as Record<string, { description?: string } | undefined>).narrowing?.description;
  };

  it("files a mixed change's narrowing alone, and holds a reworded rule to what it allows", () => {
    const said = narrowingOf("security_lead");
    expect(said).toContain("Where one change narrows and also rewrites, file the narrowing alone with this mark and the rest as an ordinary amendment without it.");
    expect(said).toContain("A correction that renames, re-homes or rewords a rule is not narrowing unless the new words allow nothing the old ones didn't: a new kind of data, a wider set of hosts or a new reading of an image allows more.");
    // AFK-9614: three more shapes were flagged narrowing and refused.
    expect(said).toContain(`Three more shapes are never narrowing, so file each without this mark: a rule that says when it may later be relaxed ("accepted only where…") or that a gap stays open until a todo lands; a change to which control counts for a rule; and a new rule on a subject the standard didn't name before, since naming it says what is accepted there.`);
    // AFK-13473: retired conditional exceptions and open-gap markers were flagged narrowing, then refused.
    expect(said).toContain("a tightening, an exception taken out whole that carries no condition or refusal of its own, or a dropped name that grants nothing.");
    expect(said).not.toContain("a retired exception");
    expect(said).toContain(`Nor is retiring an exception that carries a condition or refusal or sits under Limits, since code holds any of those taken out, or a gap's "open until AFK-n lands" marker, since nothing in the change shows its control is live: file each without this mark.`);
    expect(narrowingOf("tech_lead")).toBeUndefined();
  });
});
