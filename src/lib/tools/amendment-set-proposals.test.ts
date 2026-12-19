import { describe, expect, it } from "vitest";
import { draftAmendment, markAmendmentSet, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct, getTodo, setProductRole, setTodoHold } from "@/lib/store/bound/products";
import { createProposal, setProposalArchitecture } from "@/lib/store/bound/proposals";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { ARCHITECTURE_TITLE } from "@/lib/domain/sessions";
import { waitingSetOf } from "@/lib/amendment-set-answers";
import { readInbox } from "@/lib/inbox";
import "@/lib/session-manager"; // hands the launch specs and their hooks their manager (AFK-5218)
import { architectTools } from "./architect";
import { opsManagerTools } from "./ops-manager";
import { productManagerTools } from "./product-manager";

/*
 * AFK-13156: an Architecture change an open proposal carries is answered with
 * the proposal, alone (AFK-2432), so it is never a member of an amendment set
 * (AFK-13045). A set naming one is refused, from either side; a proposal that
 * takes on a member later leaves it out of the set, as the Inbox does; and a
 * proposal can't take on a member of a set.
 */

const POLICY = "## Scope\n\nSessions may read logs on stg.\n";
const ARCHITECTURE = 'C4Context\n  Person(staff, "Staff")\n';

const run = async (tools: { name: string; run: (a: never) => unknown }[], name: string, args: Record<string, unknown>) =>
  JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);

/** A product whose Ops policy and Architecture are accepted, with an Architecture change drafted on a trust todo of its own. */
async function board() {
  const product = await createProduct(`Carried ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "ops_manager", true);
  await setProductRole(product.id, "architect", true);
  await setDocAccepted((await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", POLICY)).id, true);
  await setDocAccepted((await createDoc({ productId: product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, ARCHITECTURE)).id, true);
  const ops = await createSession("product", product.id, "Ops", "ops_manager");
  const architect = await createSession("product", product.id, "Architect", "architect");
  const manager = await createSession("product", product.id, "Product", "product_manager");
  const work = await createTodo(product.id, "Read stg's events", BY_HUMAN);
  const opsTools = opsManagerTools(product.id, ops.id).map((t) =>
    t.name === "file_trust" ? { ...t, run: (args: never) => t.run({ for: [work.ref], ...(args as object) } as never) } : t,
  );
  const shape = await architectureChange(product.id, architect.id, "A guest joins the context");
  return { product, opsTools, architect, shape, archTools: architectTools(product.id, architect.id), pmTools: productManagerTools(product.id, manager.id) };
}

async function architectureChange(productId: string, sessionId: string, title: string) {
  const trust = await createTodo(productId, title, BY_HUMAN, "why");
  await setTodoHold(trust.id, "trust", null, null);
  await draftAmendment({
    productId,
    trustTodoId: trust.id,
    sessionId,
    oldString: '  Person(staff, "Staff")\n',
    newString: '  Person(staff, "Staff")\n  Person(guest, "Guest")\n',
    replaceAll: false,
    document: "architect",
  });
  return { trust, amendment: (await pendingAmendmentFor(trust.id))! };
}

const fileOps = (b: Awaited<ReturnType<typeof board>>, extra: Record<string, unknown> = {}) =>
  run(b.opsTools, "file_trust", { title: "Let sessions read stg's events", body: "why", old_string: "read logs on stg", new_string: "read logs and events on stg", ...extra });

const proposal = (b: Awaited<ReturnType<typeof board>>, fromJob?: "architect") =>
  createProposal({ productId: b.product.id, title: "Guest ordering", line: "l", points: [], designId: null, version: 1, sessionId: b.architect.id, ...(fromJob ? { fromJob } : {}) });

describe("a set and an Architecture change a proposal carries (AFK-13156)", () => {
  it("refuses a set naming it, from the side that names it and from its own trust todo, naming the proposal", async () => {
    const b = await board();
    const p = await proposal(b);
    await setProposalArchitecture(p.id, b.shape.trust.id);
    const carried = new RegExp(`${b.shape.trust.ref}'s Architecture change is carried by proposal "Guest ordering" \\(${p.id}\\), whose answer settles it alone, so it can't be in a set \\([^)]*\\): file it apart, or name the set once the proposal is answered$`);
    await expect(fileOps(b, { with: [b.shape.trust.ref] })).rejects.toThrow(carried);
    const ops = await fileOps(b);
    await expect(run(b.archTools, "draft_amendment", { trust: b.shape.trust.ref, with: [ops.ref] })).rejects.toThrow(carried);
    const lone = (await pendingAmendmentFor((await getTodo(ops.ref))!.id))!;
    expect([lone.with, b.shape.amendment.with]).toEqual([[], []]);
  });

  it("leaves a member a proposal takes on later out of its set, as the Inbox does", async () => {
    const b = await board();
    const ops = await fileOps(b, { with: [b.shape.trust.ref] });
    const member = (await pendingAmendmentFor((await getTodo(ops.ref))!.id))!;
    expect((await waitingSetOf(member)).map((a) => a.id)).toEqual([b.shape.amendment.id, member.id]);

    const p = await proposal(b);
    await setProposalArchitecture(p.id, b.shape.trust.id);
    expect((await waitingSetOf(member)).map((a) => a.id)).toEqual([member.id]);
    expect((await waitingSetOf(b.shape.amendment)).map((a) => a.id)).toEqual([b.shape.amendment.id]);
    const items = (await readInbox()).items.filter((i) => i.product?.id === b.product.id && i.kind === "amendment");
    expect(items.map((i) => [i.key, i.count])).toEqual([[`amendment:${member.id}`, 1]]);
  });

  it("takes on a change that shares only its decision with another, which the Inbox then draws apart (AFK-14538)", async () => {
    const b = await board();
    const explorer = await createSession("product", b.product.id, "Guests");
    const plan = await createDoc({ sessionId: explorer.id, plan: true }, "Plan: guests", "## Decided\n\nGuests order.");
    await markAmendmentSet(b.shape.amendment.id, { with: [], decision: { kind: "plan", id: plan.id }, tool: null });
    const ops = await fileOps(b, { decision: { plan: plan.id } });
    const member = (await pendingAmendmentFor((await getTodo(ops.ref))!.id))!;
    expect((await waitingSetOf(member)).map((a) => a.id)).toEqual([b.shape.amendment.id, member.id]);

    const p = await proposal(b, "architect");
    expect(await run(b.archTools, "propose_shape", { proposal: p.id, architecture: b.shape.trust.ref })).toEqual({ proposal: p.id, architecture: b.shape.trust.ref });
    expect((await waitingSetOf(member)).map((a) => a.id)).toEqual([member.id]);
    // Filing beside the carried change on the same decision is refused nothing, since no `with` names it.
    const later = await fileOps(b, { title: "Let sessions read stg's pods", decision: { plan: plan.id } });
    const second = (await pendingAmendmentFor((await getTodo(later.ref))!.id))!;
    expect((await waitingSetOf(second)).map((a) => a.id)).toEqual([member.id, second.id]);
  });

  it("refuses a proposal taking on a member of a set, from the architect's tool and the product manager's, and takes a lone one", async () => {
    const b = await board();
    const ops = await fileOps(b, { with: [b.shape.trust.ref] });
    const inSet = new RegExp(`${b.shape.trust.ref}'s Architecture change is in a set with ${ops.ref}, which one Accept answers all or none, so a proposal can't carry it: ask the architect to drop the set \\(draft_amendment with an empty with, on each side that names it\\), or propose without architecture$`);
    const p = await proposal(b, "architect");
    await expect(run(b.archTools, "propose_shape", { proposal: p.id, architecture: b.shape.trust.ref })).rejects.toThrow(inSet);
    await expect(run(b.pmTools, "propose", { architecture: b.shape.trust.ref })).rejects.toThrow(inSet);

    const lone = await architectureChange(b.product.id, b.architect.id, "A courier joins the context");
    expect(await run(b.archTools, "propose_shape", { proposal: p.id, architecture: lone.trust.ref })).toEqual({ proposal: p.id, architecture: lone.trust.ref });
  });
});
