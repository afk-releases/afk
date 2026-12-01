import { describe, expect, it } from "vitest";
import { publishDesign } from "@/lib/store/bound/designs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { getPlaceNext, redirectPlaceNext, requestPlaceNext } from "@/lib/store/bound/place-next";
import { setMilestone } from "@/lib/store/bound/roadmap";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createProposal, getProposal } from "@/lib/store/bound/proposals";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import { placeEpic } from "@/lib/place";
import type { HarnessTool } from "../harness-tool";

/**
 * The product manager's `place_next` (AFK-1952): it reads where What to
 * place next stands, prepares the list the sweep asked for, puts each listed
 * proposal at its place, and places nothing itself. Since AFK-12526 each row
 * names its milestone by an open Plan milestone's ref or as one the item
 * adds, never free text, the item carries the milestones it adds or changes
 * with their journeys, and no drawing of the roadmap is taken.
 */

const run = async (tools: HarnessTool[], name: string, args: Record<string, unknown>) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return JSON.parse((await t.run(args as never)) as string);
};

const MANIFEST = { title: "Account", boards: [{ file: "account.html", title: "Account", frame: "desk" as const, w: 1440, h: 900 }], notes: [] };

async function pm() {
  const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "product_manager", true);
  const session = await createSession("product", product.id, "What to place next", "product_manager");
  const tools = await productTools(product.id, session.id);
  return { product, session, tools };
}

async function epic(productId: string, title: string) {
  const e = await createEpic({ productId, title });
  const t = await createTodo(productId, `${title} work`, BY_HUMAN);
  await setTodoEpic(BY_PLATFORM, t.id, e.id);
  return e;
}

async function milestone(productId: string, title: string) {
  const m = await createTodo(productId, title, BY_HUMAN);
  await setMilestone(BY_PLATFORM, m.id, true);
  return m;
}

const ADDED = {
  title: "A venue sells itself",
  delivers: "Second, after Sign-in: a venue sets its prices alone.",
  done_when: ["A venue sells a pass with nobody's help."],
  journeys: [{ title: "A venue owner sets prices", roles: ["Venue owner"], why: "A pass is how most venues sell." }],
  roadmap_position: 2,
};

describe("place_next", () => {
  it("is offered to the product manager, and takes no design", async () => {
    const { product, tools } = await pm();
    expect(tools.map((t) => t.name)).toContain("place_next");
    const next = await epic(product.id, "Next");
    await requestPlaceNext(product.id, null, null);
    // The release before's `design` is still in the input, refused with the reason, so a session that loaded it learns why.
    await expect(run(tools, "place_next", { rows: [{ epic: next.ref, milestone: "M", line: "l" }], design: "design:d-1" })).rejects.toThrow(/takes no design: the roadmap is no longer drawn/);
    await expect(run(tools, "place_next", { design: "design:d-1" })).rejects.toThrow(/takes no design/);
  });

  it("refuses to prepare one nobody asked for, and reads none", async () => {
    const { product, tools } = await pm();
    const e = await epic(product.id, "Next");
    expect(await run(tools, "place_next", {})).toEqual({ state: "none" });
    await expect(run(tools, "place_next", { rows: [{ epic: e.ref, milestone: "M1", line: "l" }] })).rejects.toThrow(/no What to place next is asked for/);
  });

  it("takes each row's milestone by an open milestone's ref or as one it adds, and refuses free text and anything else", async () => {
    const { product, tools } = await pm();
    const signIn = await milestone(product.id, "Sign-in");
    const placed = await epic(product.id, "Placed");
    await placeEpic(BY_PLATFORM, product.id, placed.id, "end");
    const next = await epic(product.id, "Next");
    const { design: other } = await publishDesign({ owner: { productId: product.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: null });
    const p = await createProposal({ productId: product.id, title: "Account", line: "l", points: [], designId: other.id, version: 1, sessionId: null });
    const asked = (await requestPlaceNext(product.id, "2026-11-04T12:00:00.000Z", 150))!;

    // Each row names one of epic or proposal; a placed epic is not to place next.
    await expect(run(tools, "place_next", { rows: [{ epic: next.ref, proposal: p.id, milestone: signIn.ref, line: "l" }] })).rejects.toThrow(/exactly one/);
    await expect(run(tools, "place_next", { rows: [{ epic: placed.ref, milestone: signIn.ref, line: "l" }] })).rejects.toThrow(/already placed/);
    // Free text, a todo that is no milestone, and an added milestone no row names, each refused.
    await expect(run(tools, "place_next", { rows: [{ epic: next.ref, milestone: "Milestone: Sign-in", line: "l" }] })).rejects.toThrow(/"Milestone: Sign-in" is neither/);
    const plain = await createTodo(product.id, "Not a milestone", BY_HUMAN);
    await expect(run(tools, "place_next", { rows: [{ epic: next.ref, milestone: plain.ref, line: "l" }] })).rejects.toThrow(/is neither/);
    await expect(run(tools, "place_next", { rows: [{ epic: next.ref, milestone: signIn.ref, line: "l" }], milestones: [ADDED] })).rejects.toThrow(/no row names it/);
    // An added one under a title Plan holds is named by ref instead.
    await expect(run(tools, "place_next", { rows: [{ epic: next.ref, milestone: "sign-in", line: "l" }], milestones: [{ ...ADDED, title: "Sign-in" }] })).rejects.toThrow(new RegExp(`on Plan already as ${signIn.ref}`));
    // Changing one waits for the person's Redirect.
    await expect(
      run(tools, "place_next", { rows: [{ epic: next.ref, milestone: signIn.ref, line: "l" }], milestones: [{ ...ADDED, ref: signIn.ref, title: "Sign-in, again" }] }),
    ).rejects.toThrow(/only after the user redirects/);

    const made = await run(tools, "place_next", {
      rows: [
        { proposal: p.id, milestone: ADDED.title, line: "Where a venue sees what it pays." },
        { epic: next.ref, milestone: signIn.ref, line: "The next thing." },
      ],
      milestones: [ADDED],
    });
    expect(made).toMatchObject({ id: asked.id, version: 1, inbox: `place_next:${asked.id}`, milestones: 1 });
    expect(await getPlaceNext(asked.id)).toMatchObject({
      state: "open",
      designId: null,
      rows: [
        { proposalId: p.id, milestone: ADDED.title, milestoneId: null, addsMilestone: true },
        { epicId: next.id, milestone: "Sign-in", milestoneId: signIn.id, addsMilestone: false },
      ],
      milestones: [{ todoId: null, ref: null, title: ADDED.title, doneWhen: ADDED.done_when, roadmapPosition: 2, journeys: [ADDED.journeys[0]] }],
    });
    // After the one placed row, at the first listed place.
    expect((await getProposal(p.id))!.placePosition).toBe(2);
    // Nothing placed: that is the person's press.
    const read = await run(tools, "place_next", {});
    expect(read).toMatchObject({ state: "open", rows: [{ status: "waits", addsMilestone: true }, { status: "ready", epic: next.ref, milestone: "Sign-in" }], milestones: [{ adds: true, title: ADDED.title }] });
    expect(read).not.toHaveProperty("lastDrawing");
  });

  it("changes a milestone by ref once the person has redirected the item", async () => {
    const { product, tools } = await pm();
    const door = await milestone(product.id, "Payments at the door");
    const next = await epic(product.id, "Next");
    const asked = (await requestPlaceNext(product.id, null, null))!;
    await run(tools, "place_next", { rows: [{ epic: next.ref, milestone: door.ref, line: "l" }] });
    await redirectPlaceNext(asked.id, "Passes move out of the door.", null);
    await run(tools, "place_next", {
      rows: [{ epic: next.ref, milestone: door.ref, line: "l" }],
      milestones: [{ ref: door.ref, title: "Card payments at the desk", delivers: "Passes move out.", done_when: ["A walk-in pays by card."] }],
    });
    expect((await getPlaceNext(asked.id))!.milestones).toEqual([
      { todoId: door.id, ref: door.ref, title: "Card payments at the desk", delivers: "Passes move out.", doneWhen: ["A walk-in pays by card."], journeys: [], roadmapPosition: null },
    ]);
  });

  it("withdraws one that no longer stands", async () => {
    const { product, tools } = await pm();
    const asked = (await requestPlaceNext(product.id, null, null))!;
    expect(await run(tools, "place_next", { withdraw: "the order was refilled by hand" })).toEqual({ id: asked.id, state: "withdrawn" });
    expect(await getPlaceNext(asked.id)).toMatchObject({ state: "withdrawn", settledNote: "the order was refilled by hand" });
  });
});
