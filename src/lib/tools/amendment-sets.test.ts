import { describe, expect, it } from "vitest";
import { claimUntoldAmendments, getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { answerDeferredQuestion, deferQuestion } from "@/lib/store/bound/deferred-questions";
import { createDoc, getDoc, setDocAccepted, updateDoc } from "@/lib/store/bound/docs";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { leanInboxItem } from "@/lib/domain/activity";
import { SECURITY_STANDARD_TITLE } from "@/lib/domain/sessions";
import { amendmentGate } from "@/lib/amendments";
import { settlePendingSet, waitingSetOf } from "@/lib/amendment-set-answers";
import { amendmentDetail, decisionSeenBy } from "@/lib/inbox/amendments";
import type { Sight } from "@/lib/sight";
import { itemPhrase, itemPush } from "@/lib/inbox-push";
import { readInbox } from "@/lib/inbox";
import { AMENDMENT_SET_RULE, ROLE_COPY } from "@/lib/role-copy";
import "@/lib/session-manager"; // hands the launch specs and their hooks their manager (AFK-5218)
import { opsManagerTools } from "./ops-manager";
import { signedDocAmendmentTools } from "./signed-amendments";

/*
 * AFK-13045: a role filing an amendment names the others it must be
 * accepted with, on any signed document of its product, and the decision it
 * carries. Amendments named together are one Inbox item, which leads with
 * the decision, and one Accept writes them all or none; one that names no
 * decision shows as a new decision.
 */

const POLICY = "## Scope\n\nSessions may read logs on stg.\n";
const STANDARD = "## The fence\n\nSessions read stg's logs, as the Ops policy's Scope allows.\n";
const LAURENCE = { id: "person-1", name: "Laurence Hartgill" };

const run = async (tools: { name: string; run: (a: never) => unknown }[], name: string, args: Record<string, unknown>) =>
  JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);

/** A product whose Ops policy and Security standard are accepted, with its ops manager's and Security lead's tools, and an exploration's plan. */
async function board() {
  const product = await createProduct(`Sets ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "ops_manager", true);
  await setProductRole(product.id, "security_lead", true);
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", POLICY);
  await setDocAccepted(policy.id, true);
  const standard = await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, STANDARD);
  await setDocAccepted(standard.id, true);
  const ops = await createSession("product", product.id, "Ops", "ops_manager");
  const security = await createSession("product", product.id, "Security", "security_lead");
  const explorer = await createSession("product", product.id, "Events on stg");
  const plan = await createDoc({ sessionId: explorer.id, plan: true }, "Plan: events on stg", "## Decided\n\nSessions read stg's events.");
  // The ops manager's trust todo holds the work it is for.
  const work = await createTodo(product.id, "Read stg's events", BY_HUMAN);
  const opsTools = opsManagerTools(product.id, ops.id).map((t) =>
    t.name === "file_trust" ? { ...t, run: (args: never) => t.run({ for: [work.ref], ...(args as object) } as never) } : t,
  );
  return {
    product,
    policy,
    standard,
    plan,
    explorer,
    opsTools,
    securityTools: signedDocAmendmentTools(product.id, security.id, "security_lead", "a security rule"),
  };
}

/** The ops manager's amendment and the Security lead's, each naming the other and the same plan. */
async function filePair(b: Awaited<ReturnType<typeof board>>) {
  const first = await run(b.opsTools, "file_trust", {
    title: "Let sessions read stg's events",
    body: "Events show why a pod restarts.",
    old_string: "read logs on stg",
    new_string: "read logs and events on stg",
    decision: { plan: b.plan.id },
  });
  const second = await run(b.securityTools, "file_trust", {
    title: "Fence stg's events with its logs",
    body: "The fence names what the policy now allows.",
    old_string: "read stg's logs",
    new_string: "read stg's logs and events",
    with: [first.ref],
    decision: { plan: b.plan.id },
  });
  // The first names the second once it is filed, its text as it was.
  const renamed = await run(b.opsTools, "draft_amendment", { trust: first.ref, with: [second.ref] });
  const a = (await pendingAmendmentFor((await getTodo(first.ref))!.id))!;
  const c = (await pendingAmendmentFor((await getTodo(second.ref))!.id))!;
  return { first, second, renamed, a, c };
}

describe("naming a set and its decision (AFK-13045)", () => {
  it("lets each role name the other's trust todo and the plan, on either document, and keeps both across a redraft", async () => {
    const b = await board();
    const { first, second, renamed, a, c } = await filePair(b);
    const plan = { kind: "plan", id: b.plan.id };
    expect({ renamed, a, c }).toMatchObject({
      renamed: { trust: first.ref, amendment: a.id, with: 1 },
      a: { document: "ops_manager", decision: plan, newString: "read logs and events on stg", with: [(await getTodo(second.ref))!.id] },
      c: { document: "security_lead", decision: plan, with: [(await getTodo(first.ref))!.id] },
    });

    // A redraft that names neither keeps them.
    await run(b.securityTools, "draft_amendment", { trust: second.ref, old_string: "read stg's logs", new_string: "read stg's logs, and its events" });
    const redrafted = (await pendingAmendmentFor(c.trustTodoId))!;
    expect(redrafted.id).not.toBe(c.id);
    expect(redrafted).toMatchObject({ with: c.with, decision: c.decision });
    expect((await waitingSetOf(redrafted)).map((m) => m.id)).toEqual([a.id, redrafted.id]);
  });

  it("names a person's answer by its stored question, and refuses one nobody answered", async () => {
    const b = await board();
    const asked = await deferQuestion({ productId: b.product.id, todoId: null, sessionId: b.explorer.id, question: "Read events on stg?", header: "Events on stg", options: [{ label: "Yes", recommended: true }, { label: "No" }] });
    await expect(
      run(b.opsTools, "file_trust", { title: "Let sessions read stg's events", body: "why", old_string: "read logs on stg", new_string: "read logs and events on stg", decision: { answer: asked.id } }),
    ).rejects.toThrow(/not answered yet/);
    await answerDeferredQuestion(asked.id, ["Yes"], null, "person:person-1", LAURENCE);
    const filed = await run(b.opsTools, "file_trust", { title: "Let sessions read stg's events", body: "why", old_string: "read logs on stg", new_string: "read logs and events on stg", decision: { answer: asked.id } });
    const a = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    expect(a.decision).toEqual({ kind: "answer", id: asked.id });
    expect((await amendmentDetail(a)).decision).toEqual({ kind: "answer", by: "Laurence", header: "Events on stg", href: `/sessions/${b.explorer.id}`, scope: { kind: "product", id: b.product.id } });
  });

  it("takes a client exploration's plan, and shows it only to a reader who sees the client", async () => {
    const b = await board();
    const clientExplorer = await createSession("client", b.product.clientId, "Events across the client");
    const plan = await createDoc({ sessionId: clientExplorer.id, plan: true }, "Plan: events everywhere", "## Decided");
    const filed = await run(b.opsTools, "file_trust", { title: "Let sessions read stg's events", body: "why", old_string: "read logs on stg", new_string: "read logs and events on stg", decision: { plan: plan.id } });
    const detail = await amendmentDetail((await pendingAmendmentFor((await getTodo(filed.ref))!.id))!);
    const client = { kind: "client", id: b.product.clientId };
    const atProduct: Sight = { all: null, clients: {}, products: { [b.product.id]: "viewer" } };
    const atClient: Sight = { all: null, clients: { [b.product.clientId]: "viewer" }, products: {} };
    expect({ productOnly: decisionSeenBy(detail, atProduct).decision, client: decisionSeenBy(detail, atClient).decision }).toEqual({
      productOnly: { kind: "plan", hidden: "client" },
      client: { kind: "plan", title: "Plan: events everywhere", href: `/docs/${plan.id}`, scope: client },
    });
  });

  it("refuses a set that would carry two decisions, a rewrite beside another change to its document, and with on a narrowing", async () => {
    const b = await board();
    const other = await createDoc({ sessionId: b.explorer.id, plan: true }, "Plan: something else", "## Decided");
    const first = await run(b.opsTools, "file_trust", { title: "Let sessions read stg's events", body: "why", old_string: "read logs on stg", new_string: "read logs and events on stg", decision: { plan: b.plan.id } });
    await expect(
      run(b.securityTools, "file_trust", { title: "Fence events", body: "why", old_string: "read stg's logs", new_string: "read stg's logs and events", with: [first.ref], decision: { plan: other.id } }),
    ).rejects.toThrow(/carry 2 decisions/);
    await expect(run(b.opsTools, "file_trust", { title: "A shorter policy", body: "why", rewrite: "## Scope\n\nLogs.\n", with: [first.ref] })).rejects.toThrow(/rewrite of the Ops policy/);
    await expect(
      run(b.securityTools, "file_trust", { title: "Fence events", body: "why", old_string: "read stg's logs", new_string: "read stg's logs only", with: [first.ref], narrowing: true }),
    ).rejects.toThrow(/written at once as a notice/);
    await expect(run(b.opsTools, "file_trust", { title: "x", body: "why", old_string: "read logs on stg", new_string: "read logs", decision: { plan: b.policy.id } })).rejects.toThrow(/is no plan/);
  });
});

describe("a set in the Inbox (AFK-13045)", () => {
  it("is one item that leads with the plan, shows each change under its document, and reads as a set everywhere it is named", async () => {
    const b = await board();
    const { first, second, a, c } = await filePair(b);
    const items = (await readInbox()).items.filter((i) => i.product?.id === b.product.id && i.kind === "amendment");
    expect(items.map((i) => i.key)).toEqual([`amendment:${a.id}`]);
    const [item] = items;
    expect(item).toMatchObject({
      subject: "Ops policy and Security standard amendments",
      title: "Let sessions read stg's events",
      snippet: "Let sessions read stg's events",
      count: 2,
      from: { lead: `${b.product.name} ops manager and security lead` },
    });
    // Every place the set's words show but the row: its lean head, the gathered push, the lone push and Audit's line.
    expect({
      lean: leanInboxItem(item).amendment,
      phrase: itemPhrase(item),
      push: itemPush(item).body,
      audit: amendmentGate(a, b.product.name, (await getTodo(first.ref))!, { together: [second.ref] }).what,
    }).toEqual({
      lean: { id: a.id, document: "ops_manager", set: [{ id: a.id, document: "ops_manager" }, { id: c.id, document: "security_lead" }] },
      phrase: `Ops policy and Security standard amendments on ${b.product.name}`,
      push: "Ops policy and Security standard amendments: Let sessions read stg's events",
      audit: `${b.product.name}'s Ops policy amendment, with ${second.ref}: Let sessions read stg's events`,
    });

    const detail = await amendmentDetail(a);
    expect(detail.decision).toEqual({ kind: "plan", title: "Plan: events on stg", href: `/docs/${b.plan.id}`, scope: { kind: "product", id: b.product.id } });
    expect(detail.members?.map((m) => [m.document, m.trust?.ref, m.newString])).toEqual([
      ["ops_manager", first.ref, "read logs and events on stg"],
      ["security_lead", second.ref, "read stg's logs and events"],
    ]);
  });

  it("draws amendments carrying one decision as one item though nobody linked them, and answers them as one (AFK-14538)", async () => {
    const b = await board();
    const lone = await run(b.opsTools, "file_trust", { title: "Let sessions read stg's events", body: "why", old_string: "read logs on stg", new_string: "read logs and events on stg", decision: { plan: b.plan.id } });
    const fence = await run(b.securityTools, "file_trust", { title: "Fence stg's events", body: "why", old_string: "read stg's logs", new_string: "read stg's logs and events", decision: { plan: b.plan.id } });
    const [a, c] = [(await pendingAmendmentFor((await getTodo(lone.ref))!.id))!, (await pendingAmendmentFor((await getTodo(fence.ref))!.id))!];
    expect([a.with, c.with]).toEqual([[], []]);
    const items = (await readInbox()).items.filter((i) => i.product?.id === b.product.id && i.kind === "amendment");
    expect(items.map((i) => [i.key, i.count, i.subject])).toEqual([[`amendment:${a.id}`, 2, "Ops policy and Security standard amendments"]]);
    expect((await amendmentDetail(c)).members?.map((m) => m.trust?.ref)).toEqual([lone.ref, fence.ref]);
    const set = await waitingSetOf(c);
    expect(set.map((m) => m.id)).toEqual([a.id, c.id]);
    expect((await settlePendingSet(set, "accepted", null, LAURENCE))?.map((m) => m.outcome)).toEqual(["accepted", "accepted"]);
    expect([(await getDoc(b.policy.id))!.content, (await getDoc(b.standard.id))!.content]).toEqual([
      POLICY.replace("read logs on stg", "read logs and events on stg"),
      STANDARD.replace("read stg's logs", "read stg's logs and events"),
    ]);
  });

  it("leaves a rewrite carrying the decision apart from another change to its document, and refuses neither filing (AFK-14538)", async () => {
    const b = await board();
    const edit = await run(b.opsTools, "file_trust", { title: "Events", body: "why", old_string: "read logs on stg", new_string: "read logs and events on stg", decision: { plan: b.plan.id } });
    const rewrite = await run(b.opsTools, "file_trust", { title: "A shorter policy", body: "why", rewrite: "## Scope\n\nLogs.\n", decision: { plan: b.plan.id } });
    const fence = await run(b.securityTools, "file_trust", { title: "Fence", body: "why", old_string: "read stg's logs", new_string: "read stg's logs and events", decision: { plan: b.plan.id } });
    const [e, r, f] = await Promise.all([edit, rewrite, fence].map(async (t) => (await pendingAmendmentFor((await getTodo(t.ref))!.id))!));
    const items = (await readInbox()).items.filter((i) => i.product?.id === b.product.id && i.kind === "amendment");
    // Each item stands at its newest member, which a fast filing can tie.
    expect(new Map(items.map((i) => [i.key, i.count]))).toEqual(new Map([[`amendment:${e.id}`, 2], [`amendment:${r.id}`, 1]]));
    expect([(await waitingSetOf(f)).map((m) => m.id), (await waitingSetOf(r)).map((m) => m.id)]).toEqual([[e.id, f.id], [r.id]]);
  });

  it("marks an amendment that names no decision as a new decision, on its row and its push", async () => {
    const b = await board();
    const filed = await run(b.opsTools, "file_trust", { title: "Let sessions spend £20 on stg", body: "why", old_string: "read logs on stg", new_string: "read logs on stg, and spend £20 there" });
    const a = (await pendingAmendmentFor((await getTodo(filed.ref))!.id))!;
    const item = (await readInbox()).items.find((i) => i.key === `amendment:${a.id}`)!;
    expect({ lean: leanInboxItem(item).amendment, phrase: itemPhrase(item), push: itemPush(item).body, decision: (await amendmentDetail(a)).decision }).toEqual({
      lean: { id: a.id, document: "ops_manager", newDecision: true },
      phrase: `an Ops policy amendment on ${b.product.name} (a new decision)`,
      push: "New decision · Ops policy amendment: Let sessions spend £20 on stg",
      decision: null,
    });
  });
});

describe("answering a set (AFK-13045)", () => {
  it("writes the Ops policy and the Security standard together on one Accept, each signed by the person", async () => {
    const b = await board();
    const { a, c } = await filePair(b);
    const settled = await settlePendingSet(await waitingSetOf(a), "accepted", null, LAURENCE);
    expect(settled?.map((m) => m.outcome)).toEqual(["accepted", "accepted"]);
    expect([(await getDoc(b.policy.id))!.content, (await getDoc(b.standard.id))!.content]).toEqual([
      POLICY.replace("read logs on stg", "read logs and events on stg"),
      STANDARD.replace("read stg's logs", "read stg's logs and events"),
    ]);
    expect(await getAmendment(c.id)).toMatchObject({ answeredBy: LAURENCE, answeredWith: [a.id] });
    // Each role hears its own.
    const told = { ops: await claimUntoldAmendments(b.product.id, "ops_manager"), security: await claimUntoldAmendments(b.product.id, "security_lead") };
    expect({ ops: told.ops.map((m) => m.id), security: told.security.map((m) => m.id) }).toEqual({ ops: [a.id], security: [c.id] });
  });

  it("writes neither where one document moved, and each member says why", async () => {
    const b = await board();
    const { second, a, c } = await filePair(b);
    const set = await waitingSetOf(a);
    // The standard moves under the set's second member.
    await updateDoc(b.standard.id, { content: STANDARD.replace("read stg's logs", "read stg's audit logs") });
    const settled = await settlePendingSet(set, "accepted", null, LAURENCE);
    expect(settled?.map((m) => m.outcome)).toEqual(["refused", "refused"]);
    expect((await getDoc(b.policy.id))!.content).toBe(POLICY);
    const [noteA, noteC] = [(await getAmendment(a.id))!.note, (await getAmendment(c.id))!.note];
    expect({ noteA, moved: /does not apply/.test(noteC ?? "") }).toEqual({ noteA: `nothing in the set was written: ${second.ref} could not be, as ${noteC}`, moved: true });
  });

  it("writes two members on one document in filing order, each on the text the one before left", async () => {
    const b = await board();
    const first = await run(b.opsTools, "file_trust", { title: "Events", body: "why", old_string: "read logs on stg", new_string: "read logs and events on stg", decision: { plan: b.plan.id } });
    const second = await run(b.opsTools, "file_trust", { title: "Pods", body: "why", old_string: "logs and events", new_string: "logs, events and pods", with: [first.ref], decision: { plan: b.plan.id } }).catch((e: Error) => e);
    // The second edits text only the first would write, so it can't be filed against the policy as it stands.
    expect(second).toBeInstanceOf(Error);
    const third = await run(b.opsTools, "file_trust", { title: "Money", body: "why", old_string: "## Scope", new_string: "## Scope and money", with: [first.ref], decision: { plan: b.plan.id } });
    const a = (await pendingAmendmentFor((await getTodo(first.ref))!.id))!;
    const set = await waitingSetOf(a);
    expect(set.map((m) => m.trustTodoId)).toEqual([(await getTodo(first.ref))!.id, (await getTodo(third.ref))!.id]);
    expect((await settlePendingSet(set, "accepted", null, LAURENCE))?.map((m) => m.outcome)).toEqual(["accepted", "accepted"]);
    expect((await getDoc(b.policy.id))!.content).toBe("## Scope and money\n\nSessions may read logs and events on stg.\n");
  });

  it("declines, or sends back, every member alike", async () => {
    for (const outcome of ["rejected", "redirected"] as const) {
      const b = await board();
      const { a, c } = await filePair(b);
      const settled = await settlePendingSet(await waitingSetOf(a), outcome, "Not events: pods", LAURENCE);
      expect(settled?.map((m) => [m.id, m.outcome, m.note])).toEqual([
        [a.id, outcome, "Not events: pods"],
        [c.id, outcome, "Not events: pods"],
      ]);
      expect((await getDoc(b.policy.id))!.content).toBe(POLICY);
    }
  });
});

describe("the briefs (AFK-13045)", () => {
  it("tell the ops manager and the Security lead to name the set and the decision", () => {
    for (const role of ["ops_manager", "security_lead"] as const) {
      expect([role, ROLE_COPY[role].docShape?.includes(AMENDMENT_SET_RULE)]).toEqual([role, true]);
    }
    expect(AMENDMENT_SET_RULE).toMatch(/`decision`/);
    expect(AMENDMENT_SET_RULE).toMatch(/`with`/);
  });
});
