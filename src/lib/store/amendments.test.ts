import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { amendedDocumentOf } from "./amendments";
import { TEST_DB } from "./test-store";

/**
 * Ops policy amendments under concurrency (AFK-654): the hand-off and the
 * telling are claims, and an accept reads, edits, writes and settles in one
 * transaction, so two accepts close together keep both edits.
 */
const POLICY = "## Allowed\n\nOn stg: kubectl logs and get.\n\n## Refused\n\nOn prd: anything.\n";

async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("amending");
  const ops = await store.createSession("product", product.id, "Readiness", "ops_manager");
  const policy = await store.createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", POLICY);
  await store.setDocAccepted(policy.id, true);
  const draft = async (title: string, oldString: string, newString: string) => {
    const trust = await store.createTodo(product.id, title, { creator: "human" });
    return await store.draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: ops.id, oldString, newString, replaceAll: false });
  };
  return { store, product, ops, policy, draft };
}

/** `amendments.ts`' edit, reduced: the old text replaced where it stands, refused where it does not. */
function edit(policy: { content: string } | null, a: { oldString: string; newString: string }) {
  if (!policy) return { error: "no policy" };
  return policy.content.includes(a.oldString) ? { content: policy.content.replace(a.oldString, a.newString) } : { error: "moved" };
}

describe("policy amendments under concurrency (AFK-654)", () => {
  it("hands an amendment to a deck once", async () => {
    const { store, draft } = await board();
    const a = await draft("Event log", "kubectl logs and get.", "kubectl logs, get and events.");
    const claims = await Promise.all([store.markAmendmentHanded(a.id), store.markAmendmentHanded(a.id)]);
    expect(claims.sort()).toEqual([false, true]);
  });

  it("claims the answered amendments told once, and untold waits to be claimed again", async () => {
    const { store, product, draft } = await board();
    const a = await draft("Event log", "kubectl logs and get.", "kubectl logs, get and events.");
    const b = await draft("Audit", "anything.", "anything but the audit table.");
    const pending = await draft("Pending", "## Allowed", "## Allowed here");
    await store.settleAmendment(a.id, "rejected", "no");
    await store.settleAmendment(b.id, "redirected", "smaller");
    const [first, second] = await Promise.all([store.claimUntoldAmendments(product.id), store.claimUntoldAmendments(product.id)]);
    const claimed = [...first, ...second].map((x) => x.id).sort();
    expect(claimed).toEqual([a.id, b.id].sort());
    expect(claimed).not.toContain(pending.id);
    expect(await store.claimUntoldAmendments(product.id)).toEqual([]);
    const toldB = [...first, ...second].find((x) => x.id === b.id)!.toldAt!;
    expect(await store.unclaimAmendmentsTold([b.id], toldB)).toBe(1);
    expect((await store.claimUntoldAmendments(product.id)).map((x) => x.id)).toEqual([b.id]);
  });

  it("keeps both edits when two accepts land together, and settles each once", async () => {
    const { store, policy, draft } = await board();
    const a = await draft("Event log", "kubectl logs and get.", "kubectl logs, get and events.");
    const b = await draft("Audit", "anything.", "anything but the audit table.");
    const [x, y, again] = await Promise.all([
      store.acceptAmendment(a.id, null, edit),
      store.acceptAmendment(b.id, "ok", edit),
      store.acceptAmendment(a.id, null, edit),
    ]);
    expect(x?.outcome ?? again?.outcome).toBe("accepted");
    expect([x, again].filter((r) => r === null)).toHaveLength(1);
    expect(y).toMatchObject({ outcome: "accepted", note: "ok" });
    const written = (await store.getDoc(policy.id))!;
    expect(written.content).toBe("## Allowed\n\nOn stg: kubectl logs, get and events.\n\n## Refused\n\nOn prd: anything but the audit table.\n");
    expect(written.acceptedAt).not.toBeNull();
  });

  it("settles a refusal, writing nothing, where the edit does not apply", async () => {
    const { store, policy, draft } = await board();
    const a = await draft("Event log", "kubectl exec.", "kubectl exec and logs.");
    expect(await store.acceptAmendment(a.id, null, edit)).toMatchObject({ outcome: "refused", note: "moved" });
    expect((await store.getDoc(policy.id))!.content).toBe(POLICY);
  });

  /* AFK-685, on AFK-602's word: settled anywhere — the Inbox, the stage — an
     amendment leaves no slide asking for it on a deck nobody has sat yet, and
     a held deck's slide stays as that sitting's record. */
  it("takes its slides still asking off an unheld deck when it is settled, and leaves a held deck's", async () => {
    const { store, product, draft } = await board();
    const a = await draft("Event log", "kubectl logs and get.", "kubectl logs, get and events.");
    const sat = await store.createDeck(product.id);
    const held = await store.addSlide(sat.id, { kind: "amendment", title: "Event log", line: "", amendmentId: a.id });
    await store.holdCurrentDeck(product.id);
    const next = await store.createDeck(product.id);
    const asking = await store.addSlide(next.id, { kind: "amendment", title: "Event log", line: "", amendmentId: a.id });
    const heldBefore = (await store.getSlide(held.id))!.outcome;

    expect(await store.acceptAmendment(a.id, null, edit)).toMatchObject({ outcome: "accepted" });
    expect((await store.getSlide(asking.id))!.outcome).toBe("withdrawn");
    expect((await store.getSlide(held.id))!.outcome).toBe(heldBefore);
  });

  it("takes them off on a decline too", async () => {
    const { store, product, draft } = await board();
    const a = await draft("Event log", "kubectl logs and get.", "kubectl logs, get and events.");
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "amendment", title: "Event log", line: "", amendmentId: a.id });
    await store.settleAmendment(a.id, "rejected", "not now");
    expect((await store.getSlide(slide.id))!).toMatchObject({ outcome: "withdrawn", note: "its amendment was rejected" });
  });
});

describe("the document a trust todo amends (AFK-2064)", () => {
  it("is its newest amendment's, and absent where it carries none", async () => {
    const { store, product, ops, draft } = await board();
    const ops1 = await draft("Event log", "kubectl logs and get.", "kubectl logs, get and events.");
    const register = await store.createTodo(product.id, "Register", { creator: "human" });
    await store.draftAmendment({ productId: product.id, trustTodoId: register.id, sessionId: ops.id, oldString: "a", newString: "b", replaceAll: false, document: "security_lead" });
    await store.draftAmendment({ productId: product.id, trustTodoId: register.id, sessionId: ops.id, oldString: "a", newString: "c", replaceAll: false, document: "tech_lead" });
    const none = await store.createTodo(product.id, "Nothing drafted", { creator: "human" });
    const documents = await store.amendedDocumentsOf([ops1.trustTodoId, register.id, none.id]);
    expect(Object.fromEntries(documents)).toEqual({ [ops1.trustTodoId]: "ops_manager", [register.id]: "tech_lead" });
    expect(await store.amendedDocumentsOf([])).toEqual(new Map());
  });
});

describe("the document an amendment row names (AFK-2421)", () => {
  it("reads each signed document back as written, the Balance standard's included", async () => {
    const { store, product, ops } = await board();
    const trust = await store.createTodo(product.id, "Balance", { creator: "human" });
    const drafted = await store.draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: ops.id, oldString: "a", newString: "b", replaceAll: false, document: "delivery_lead" });
    expect(drafted.document).toBe("delivery_lead");
    expect((await store.pendingAmendmentFor(trust.id))!.document).toBe("delivery_lead");
    expect(Object.fromEntries(await store.amendedDocumentsOf([trust.id]))).toEqual({ [trust.id]: "delivery_lead" });
    for (const role of ["ops_manager", "security_lead", "tech_lead", "delivery_lead"] as const) expect(amendedDocumentOf(role)).toBe(role);
  });

  it("refuses a role no release writes, rather than reading it as the Ops policy's", () => {
    expect(() => amendedDocumentOf("ux_manager")).toThrow(/names no signed document/);
    expect(() => amendedDocumentOf("toString")).toThrow(/names no signed document/);
  });
});
