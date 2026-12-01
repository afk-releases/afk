import { describe, expect, it, vi } from "vitest";

/**
 * What holds a role a person's Run now was refused `already-live` for
 * (AFK-9082): its live session by ref, and the Inbox items it waits on,
 * each by the label the Inbox shows.
 */
let liveId: string | null = null;
vi.mock("./role-sessions", () => ({
  liveRoles: { findLiveRoleSession: async () => (liveId ? { id: liveId } : undefined) },
}));

const { createProduct } = await import("./store/bound/products");
const { createSession, getSession } = await import("./store/bound/sessions");
const { deferQuestion } = await import("./store/bound/deferred-questions");
const { fileFirstDraft } = await import("./amendments");
const { setTodoState } = await import("./store/bound/todo-writes");
const { BY_PLATFORM } = await import("./domain/todos");
const { roleWait } = await import("./role-waits");

const tag = () => crypto.randomUUID().slice(0, 8);

describe("roleWait (AFK-9082)", () => {
  it("names the live session, the First draft of its document and its Questions, each by the Inbox's own subject", async () => {
    const product = await createProduct(`Waits ${tag()}`);
    const lead = await createSession("product", product.id, "Security pass", "security_lead");
    liveId = lead.id;
    const { trust } = await fileFirstDraft({ productId: product.id, document: "security_lead", sessionId: lead.id, content: "## Secrets\n\nNone in logs.\n" });
    await deferQuestion({ productId: product.id, todoId: null, sessionId: lead.id, question: "Keep the SIEM export?", header: "SIEM export", options: [{ label: "Yes", recommended: true }, { label: "No" }] });
    await deferQuestion({ productId: product.id, todoId: null, sessionId: lead.id, question: "We found a token in the logs.\nShould we rotate it today?", header: null, options: [{ label: "Yes" }, { label: "No" }] });

    expect(await roleWait({ altitude: "product", id: product.id }, "security_lead")).toEqual({
      ref: (await getSession(lead.id))!.ref,
      // One Question item per asker, under its newest question's subject: that question's first sentence, as `questionSubject` cuts it.
      items: [`“Security standard, first draft” (${trust.ref})`, "the Question “We found a token in the logs.”"],
    });
  });

  it("names the role's open First draft whoever filed it, since a fresh pass would wait on it again", async () => {
    const product = await createProduct(`Waits ${tag()}`);
    const lead = await createSession("product", product.id, "Security pass", "security_lead");
    liveId = lead.id;
    const { trust } = await fileFirstDraft({ productId: product.id, document: "security_lead", sessionId: null, content: "## Secrets\n\nNone in logs.\n" });
    expect((await roleWait({ altitude: "product", id: product.id }, "security_lead"))?.items).toEqual([`“Security standard, first draft” (${trust.ref})`]);
  });

  it("leaves out a draft whose trust todo has closed, as the Inbox does", async () => {
    const product = await createProduct(`Waits ${tag()}`);
    const lead = await createSession("product", product.id, "Security pass", "security_lead");
    liveId = lead.id;
    const { trust } = await fileFirstDraft({ productId: product.id, document: "security_lead", sessionId: lead.id, content: "## Secrets\n\nNone in logs.\n" });
    await setTodoState(BY_PLATFORM, trust.id, "closed", "wont_do");
    expect((await roleWait({ altitude: "product", id: product.id }, "security_lead"))?.items).toEqual([]);
  });

  it("lists nothing where the live session waits on nothing in the Inbox, and is null with none live", async () => {
    const product = await createProduct(`Waits ${tag()}`);
    const ux = await createSession("product", product.id, "UX pass", "ux_manager");
    liveId = ux.id;
    expect((await roleWait({ altitude: "product", id: product.id }, "ux_manager"))?.items).toEqual([]);
    liveId = null;
    expect(await roleWait({ altitude: "product", id: product.id }, "ux_manager")).toBeNull();
  });
});
