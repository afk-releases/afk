// AFK-2432: a proposal carrying its Architecture change answers that change
// through the change's own Policy approvers gate, Reject as well as Accept, so
// only who may answer a signed document's change declines it, and the
// decision is recorded for audit.

import { afterEach, describe, expect, it, vi } from "vitest";
import { draftAmendment, getAmendment } from "./store/bound/amendments";
import { settlePendingAmendment } from "./amendments";
import { listDecisions } from "./store/bound/audit";
import { createClient } from "./store/bound/clients";
import { publishDesign } from "./store/bound/designs";
import { createDoc, setDocAccepted, updateDoc } from "./store/bound/docs";
import { createProduct, setProductRole } from "./store/bound/products";
import { createProposal, getProposal, setProposalArchitecture } from "./store/bound/proposals";
import { addGroupMapping } from "./store/bound/roles";
import { createSession } from "./store/bound/sessions";
import { deleteSetting } from "./store/bound/settings";
import { createTodo } from "./store/bound/todo-writes";
import { ARCHITECTURE_TITLE } from "./domain/sessions";
import { BY_HUMAN } from "./domain/todos";
import { signInOnHub } from "./hub-sign-in";
import { PROVIDER_ONLY_KEY } from "./roles";
import { roleWakes } from "./role-wakes";

// Whose document it was hears the answer through a live or woken session, which these tests don't start.
vi.mock(import("./sitting"), async (actual) => ({ ...(await actual()), tellOwnerOfAmendments: async () => {} }));

// A press made while an Accept writes the Architecture change, to race it exactly there (AFK-4462).
const duringWrite = vi.hoisted(() => ({ press: null as null | (() => Promise<unknown>) }));
vi.mock(import("./amendments"), async (actual) => {
  const real = await actual();
  return {
    ...real,
    settlePendingAmendment: async (...args: Parameters<typeof real.settlePendingAmendment>) => {
      const press = args[1] === "accepted" ? duringWrite.press : null;
      duringWrite.press = null;
      if (press) await press();
      return real.settlePendingAmendment(...args);
    },
  };
});

const { answerProposalAsPerson } = await import("./proposals");

afterEach(async () => {
  duringWrite.press = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await deleteSetting(PROVIDER_ONLY_KEY);
});

/** A hub product with its architect on, a proposal carrying an Architecture change, Avery its Policy approver and Tom a member. */
async function hub() {
  vi.spyOn(roleWakes, "tell").mockResolvedValue({ dropped: "none live" } as never);
  const iss = `https://idp-${Math.random()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
  const client = await createClient(`Proposals ${Math.random()}`);
  const product = await createProduct(`proposals-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  const tag = Math.random().toString(36).slice(2);
  await addGroupMapping({ value: `policy-${tag}`, scope: { kind: "all" }, role: "policy", by: null });
  await addGroupMapping({ value: `members-${tag}`, scope: { kind: "client", id: client.id }, role: "member", by: null });
  const sign = (subject: string, name: string, groups: string[]) =>
    signInOnHub({ issuer: iss, subject, name, email: null, groups, signedInAt: new Date().toISOString() });
  const avery = await sign("avery", "Avery Quinn", [`policy-${tag}`, `members-${tag}`]);
  const tom = await sign("tom", "Tom Reed", [`members-${tag}`]);
  await setProductRole(product.id, "architect", true);
  const architect = await createSession("product", product.id, "Architect", "architect");
  const doc = await createDoc({ productId: product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, 'C4Context\n  Person(staff, "Staff")\n');
  await setDocAccepted(doc.id, true);
  const trust = await createTodo(product.id, "A guest joins the context", BY_HUMAN, "why");
  const amendment = await draftAmendment({
    productId: product.id,
    trustTodoId: trust.id,
    sessionId: architect.id,
    oldString: '  Person(staff, "Staff")\n',
    newString: '  Person(staff, "Staff")\n  Person(guest, "Guest")\n',
    replaceAll: false,
    document: "architect",
  });
  const { design } = await publishDesign({
    owner: { productId: product.id },
    manifest: { title: "Guests", boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] },
    files: [],
    note: "v1",
    sessionId: null,
  });
  const p = await createProposal({ productId: product.id, title: "Guest ordering", line: "l", points: [], designId: design.id, version: 1, sessionId: null });
  await setProposalArchitecture(p.id, trust.id);
  return { product, p, amendment, avery, tom, doc };
}

describe("a proposal's Reject declines its Architecture change through the change's gate", () => {
  it("refuses someone the gate refuses, leaving the proposal and its change open", async () => {
    const { product, p, amendment, tom } = await hub();
    const res = await answerProposalAsPerson(product.id, p.id, "rejected", "Not now", tom);
    expect(res).toMatchObject({ ok: false, status: 403, error: expect.stringMatching(/^Its architecture is a change to a signed document: Only Policy approvers/) });
    expect((await getProposal(p.id))!.state).toBe("open");
    expect((await getAmendment(amendment.id))!.outcome).toBeNull();
  });

  it("records the approver's decline on the change's gate, then declines it with the proposal", async () => {
    const { product, p, amendment, avery } = await hub();
    expect(await answerProposalAsPerson(product.id, p.id, "rejected", "Not now", avery)).toMatchObject({ ok: true });
    expect((await getProposal(p.id))!.state).toBe("rejected");
    expect(await getAmendment(amendment.id)).toMatchObject({ outcome: "rejected", note: 'Its proposal, "Guest ordering", was rejected: Not now' });
    const decided = (await listDecisions({ productId: product.id })).find((d) => d.gate === `amendment:${amendment.id}`);
    expect(decided).toMatchObject({ verdict: "decline" });
  });

  it("leaves no decline on the change's gate where another answer wins the race (AFK-3502)", async () => {
    const { product, p, amendment, avery } = await hub();
    // A Redirect pressed at the same moment answers the version first; the Reject is answered 409.
    const [rejected, redirected] = await Promise.all([
      answerProposalAsPerson(product.id, p.id, "rejected", "Not now", avery),
      answerProposalAsPerson(product.id, p.id, "redirected", "Guests pay first", avery),
    ]);
    expect(redirected).toMatchObject({ ok: true });
    expect(rejected).toMatchObject({ ok: false, status: 409 });
    expect((await getProposal(p.id))!.state).toBe("open");
    expect((await getAmendment(amendment.id))!.outcome).toBeNull();
    expect((await listDecisions({ productId: product.id })).filter((d) => d.gate === `amendment:${amendment.id}`)).toEqual([]);
  });

  it("records one decline where two Rejects race, the winner's (AFK-3502)", async () => {
    const { product, p, amendment, avery } = await hub();
    const both = await Promise.all([
      answerProposalAsPerson(product.id, p.id, "rejected", "Not now", avery),
      answerProposalAsPerson(product.id, p.id, "rejected", "Not this year", avery),
    ]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    const won = both.findIndex((r) => r.ok);
    const declines = (await listDecisions({ productId: product.id })).filter((d) => d.gate === `amendment:${amendment.id}`);
    expect(declines).toHaveLength(1);
    expect(declines[0].what).toContain(won === 0 ? "Not now" : "Not this year");
    expect((await getAmendment(amendment.id))!.outcome).toBe("rejected");
  });

  it("refuses Accept to someone the gate refuses, too", async () => {
    const { product, p, amendment, tom } = await hub();
    expect(await answerProposalAsPerson(product.id, p.id, "accepted", null, tom)).toMatchObject({ ok: false, status: 403 });
    expect((await getProposal(p.id))!.state).toBe("open");
    expect((await getAmendment(amendment.id))!.outcome).toBeNull();
  });
});

describe("an Accept and a Reject racing on one proposal leave it and its Architecture change agreeing (AFK-4462)", () => {
  async function declines(productId: string, amendmentId: string) {
    return (await listDecisions({ productId })).filter((d) => d.gate === `amendment:${amendmentId}` && d.verdict === "decline");
  }

  it("refuses a Reject pressed while the Accept writes the architecture, so both are accepted", async () => {
    const { product, p, amendment, avery } = await hub();
    let rejected: unknown;
    duringWrite.press = async () => {
      rejected = await answerProposalAsPerson(product.id, p.id, "rejected", "Not now", avery);
    };
    expect(await answerProposalAsPerson(product.id, p.id, "accepted", null, avery)).toMatchObject({ ok: true, proposal: { state: "accepted" } });
    expect(rejected).toMatchObject({ ok: false, status: 409 });
    expect((await getProposal(p.id))!.state).toBe("accepted");
    expect((await getAmendment(amendment.id))!.outcome).toBe("accepted");
    expect(await declines(product.id, amendment.id)).toEqual([]);
  });

  it.each([
    ["the Accept", ["accepted", "rejected"] as const],
    ["the Reject", ["rejected", "accepted"] as const],
  ])("leaves both accepted or both rejected when %s is pressed first", async (_first, order) => {
    const { product, p, amendment, avery } = await hub();
    const results = await Promise.all(order.map((answer) => answerProposalAsPerson(product.id, p.id, answer, null, avery)));
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    const won = order[results.findIndex((r) => r.ok)];
    expect((await getProposal(p.id))!.state).toBe(won);
    expect((await getAmendment(amendment.id))!.outcome).toBe(won);
  });

  it("puts the Accept's claim back where the architecture moved since it was drafted, and a Reject then answers it", async () => {
    const { product, p, amendment, avery, doc } = await hub();
    await updateDoc(doc.id, { content: 'C4Context\n  Person(owner, "Owner")\n' });
    expect(await answerProposalAsPerson(product.id, p.id, "accepted", null, avery)).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/^Its architecture wasn't written/) });
    expect(await getProposal(p.id)).toMatchObject({ state: "open", settledAt: null, versions: [{ version: 1, answer: null }] });
    expect((await getAmendment(amendment.id))!.outcome).toBe("refused");
    expect(await answerProposalAsPerson(product.id, p.id, "rejected", "Not now", avery)).toMatchObject({ ok: true, proposal: { state: "rejected" } });
  });

  it("puts the Accept's claim back where the change was answered on its own item while it wrote", async () => {
    const { product, p, amendment, avery } = await hub();
    duringWrite.press = () => settlePendingAmendment(amendment.id, "rejected", "Declined on its own item", avery);
    expect(await answerProposalAsPerson(product.id, p.id, "accepted", null, avery)).toMatchObject({ ok: false, status: 409, error: "its architecture change was answered since you opened it" });
    expect(await getProposal(p.id)).toMatchObject({ state: "open", versions: [{ version: 1, answer: null }] });
    expect((await getAmendment(amendment.id))!.outcome).toBe("rejected");
  });
});
