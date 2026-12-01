import { describe, expect, it } from "vitest";
import { getDesign, publishDesign } from "@/lib/store/bound/designs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { getPlaceNext, requestPlaceNext } from "@/lib/store/bound/place-next";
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
 * place next stands and the Roadmap's last drawing, prepares the list the
 * sweep asked for, shows the last drawing again where it isn't redrawn, puts
 * each listed proposal at its place, and places nothing itself.
 */

const run = async (tools: HarnessTool[], name: string, args: Record<string, unknown>) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return JSON.parse((await t.run(args as never)) as string);
};

const MANIFEST = { title: "The Roadmap", boards: [{ file: "roadmap.html", title: "Milestones", frame: "desk" as const, w: 1440, h: 900 }], notes: [] };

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

describe("place_next", () => {
  it("is offered to the product manager", async () => {
    const { tools } = await pm();
    expect(tools.map((t) => t.name)).toContain("place_next");
  });

  it("refuses to prepare one nobody asked for, and reads none", async () => {
    const { product, tools } = await pm();
    const e = await epic(product.id, "Next");
    expect(await run(tools, "place_next", {})).toEqual({ state: "none", lastDrawing: null });
    await expect(run(tools, "place_next", { rows: [{ epic: e.ref, milestone: "M1", line: "l" }] })).rejects.toThrow(/no What to place next is asked for/);
  });

  it("prepares the list asked for, with its drawing, and puts a listed proposal at its place", async () => {
    const { product, session, tools } = await pm();
    const placed = await epic(product.id, "Placed");
    await placeEpic(BY_PLATFORM, product.id, placed.id, "end");
    const next = await epic(product.id, "Next");
    const { design: other } = await publishDesign({ owner: { productId: product.id }, manifest: { ...MANIFEST, title: "Account" }, files: [], note: "v1", sessionId: null });
    const p = await createProposal({ productId: product.id, title: "Account", line: "l", points: [], designId: other.id, version: 1, sessionId: null });
    const asked = (await requestPlaceNext(product.id, "2026-11-04T12:00:00.000Z", 150))!;
    const { design } = await publishDesign({ owner: { sessionId: session.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: session.id });

    // Each row names one of epic or proposal; a placed epic is not to place next.
    await expect(run(tools, "place_next", { rows: [{ epic: next.ref, proposal: p.id, milestone: "M", line: "l" }] })).rejects.toThrow(/exactly one/);
    await expect(run(tools, "place_next", { rows: [{ epic: placed.ref, milestone: "M", line: "l" }] })).rejects.toThrow(/already placed/);

    const made = await run(tools, "place_next", {
      rows: [
        { proposal: p.id, milestone: "A venue sells itself", line: "Where a venue sees what it pays." },
        { epic: next.ref, milestone: "A venue sells itself", line: "The next thing." },
      ],
      design: `design:${design.id}`,
    });
    expect(made).toMatchObject({ id: asked.id, version: 1, inbox: `place_next:${asked.id}`, drawing: `design:${design.id}@1` });
    expect(await getPlaceNext(asked.id)).toMatchObject({ state: "open", designId: design.id, designVersion: 1, rows: [{ proposalId: p.id }, { epicId: next.id }] });
    // The session's draft of the Roadmap moves to the product, so a later session redraws it.
    expect((await getDesign(design.id))!.productId).toBe(product.id);
    // After the one placed row, at the first listed place.
    expect((await getProposal(p.id))!.placePosition).toBe(2);
    // Nothing placed: that is the person's press.
    const read = await run(tools, "place_next", {});
    expect(read).toMatchObject({ state: "open", lastDrawing: `design:${design.id}@1`, rows: [{ status: "waits" }, { status: "ready", epic: next.ref }] });

    // Prepared again with no design, it shows the last drawing again.
    const again = await run(tools, "place_next", { rows: [{ epic: next.ref, milestone: "M", line: "l" }] });
    expect(again).toMatchObject({ version: 2, drawing: `design:${design.id}@1` });
  });

  it("withdraws one that no longer stands", async () => {
    const { product, tools } = await pm();
    const asked = (await requestPlaceNext(product.id, null, null))!;
    expect(await run(tools, "place_next", { withdraw: "the order was refilled by hand" })).toEqual({ id: asked.id, state: "withdrawn" });
    expect(await getPlaceNext(asked.id)).toMatchObject({ state: "withdrawn", settledNote: "the order was refilled by hand" });
  });
});
