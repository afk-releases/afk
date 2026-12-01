import { describe, expect, it } from "vitest";
import { createDeck } from "@/lib/store/bound/decks";
import { getDesign, publishDesign } from "@/lib/store/bound/designs";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { getTodo, createProduct, setProductRole } from "@/lib/store/bound/products";
import { answerProposal, getProposal, proposalOnSlide } from "@/lib/store/bound/proposals";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { ARCHITECTURE_TITLE } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { architectTools } from "./architect";
import { openArchitectureChanges } from "@/lib/architect";
import { readInbox } from "@/lib/inbox";
import { productTools } from "@/lib/harness-mcp";
import { readOrders } from "@/lib/order-read";
import { epicKey } from "@/lib/order";
import type { HarnessTool } from "../harness-tool";

/**
 * The product manager's `propose` and `read_proposal` (AFK-1951): a
 * proposal is drawn, put in the Inbox, redrawn as a new version of its
 * design, answered in its pane, and its accepted build filed and placed.
 */

const run = async (tools: HarnessTool[], name: string, args: Record<string, unknown>) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return JSON.parse((await t.run(args as never)) as string);
};

const MANIFEST = { title: "Account", boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 1440, h: 900 }], notes: [] };

async function pm() {
  const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "product_manager", true);
  const session = await createSession("product", product.id, "Proposal", "product_manager");
  const tools = await productTools(product.id, session.id);
  const { design } = await publishDesign({ owner: { sessionId: session.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: session.id });
  return { product, session, tools, design };
}

describe("propose", () => {
  it("is offered to the product manager, beside read_proposal", async () => {
    const { tools } = await pm();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["propose", "read_proposal"]));
  });

  it("creates a proposal on a design, moving a session's draft to the product so it outlives the session", async () => {
    const { product, tools, design } = await pm();
    const made = await run(tools, "propose", { design: `design:${design.id}`, title: "Account", line: "A venue sees what it pays", points: ["Its tier"] });
    expect(made).toMatchObject({ version: 1, inbox: `proposal:${made.proposal}` });
    expect((await getDesign(design.id))!.productId).toBe(product.id);
    expect(await getProposal(made.proposal)).toMatchObject({ productId: product.id, title: "Account", designId: design.id, points: ["Its tier"], state: "open" });
    await expect(run(tools, "propose", { design: design.id, title: "Again", line: "l" })).rejects.toThrow(/already proposal/);
  });

  it("refuses another session's draft, and leaves it where it is", async () => {
    const { product, tools } = await pm();
    const other = await createSession("product", product.id, "An exploration");
    const { design } = await publishDesign({ owner: { sessionId: other.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: other.id });
    await expect(run(tools, "propose", { design: design.id, title: "Theirs", line: "l" })).rejects.toThrow(/neither your own draft/);
    expect(await getDesign(design.id)).toMatchObject({ sessionId: other.id, productId: null });
  });

  it("proposes a design already on one of this product's todos where it is", async () => {
    const { product, tools } = await pm();
    const todo = await createTodo(product.id, "the account page", BY_HUMAN);
    const { design } = await publishDesign({ owner: { todoId: todo.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: null });
    expect(await run(tools, "propose", { design: design.id, title: "Account", line: "l" })).toMatchObject({ version: 1 });
    expect(await getDesign(design.id)).toMatchObject({ todoId: todo.id });
  });

  it("records a redraw as a new version only with what changed, and replies in the conversation", async () => {
    const { tools, design } = await pm();
    const { proposal } = await run(tools, "propose", { design: design.id, title: "Account", line: "l" });
    await expect(run(tools, "propose", { proposal, changed: ["x"] })).rejects.toThrow(/publish_design its redraw first/);
    await publishDesign({ designId: design.id, manifest: MANIFEST, files: [], note: "v2", sessionId: null });
    await expect(run(tools, "propose", { proposal, reply: "Redrawn." })).rejects.toThrow(/say what changed/);
    expect(await run(tools, "propose", { proposal, changed: ["The card changes in place"], reply: "Redrawn as version 2." })).toMatchObject({ version: 2, replied: true });
    const read = await run(tools, "read_proposal", { proposal });
    expect(read).toMatchObject({
      version: 2,
      design: `design:${design.id}@2`,
      versions: [{ version: 1 }, { version: 2, changed: ["The card changes in place"] }],
      messages: [{ from: "agent", body: "Redrawn as version 2." }],
    });
    expect((await run(tools, "read_proposal", {})).map((p: { id: string }) => p.id)).toEqual([proposal]);
  });

  it("files an accepted proposal's epic and places it with no deck held, and refuses an epic on one not accepted", async () => {
    const { product, tools, design } = await pm();
    const { proposal } = await run(tools, "propose", { design: design.id, title: "Account", line: "l" });
    const epic = await createEpic({ productId: product.id, title: "Account" });
    const todo = await createTodo(product.id, "the account page", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, todo.id, epic.id);
    await expect(run(tools, "propose", { proposal, epic: epic.ref })).rejects.toThrow(/not accepted/);
    await answerProposal(proposal, "accepted", null, { id: "p1", name: "Sam" });
    expect(await run(tools, "propose", { proposal, epic: epic.ref })).toMatchObject({ epic: { epic: epic.ref, placed: true, at: "end" } });
    const row = (await readOrders()).byProduct.get(product.id)!.rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row.state).toBe("placed");
  });

  it("withdraws an open proposal with a why", async () => {
    const { tools, design } = await pm();
    const { proposal } = await run(tools, "propose", { design: design.id, title: "Account", line: "l" });
    expect(await run(tools, "propose", { proposal, withdraw: "merged into the till package" })).toMatchObject({ state: "withdrawn" });
    expect((await getProposal(proposal))!.state).toBe("withdrawn");
  });
});

describe("add_slide", () => {
  /* AFK-1955: a kick-off shows the first milestone's proposals on the stage,
     each the proposal record itself, named by its id. */
  it("adds a proposal slide by the proposal's id, copying its words and design and linking the two", async () => {
    const { product, tools, design } = await pm();
    const deck = await createDeck(product.id);
    const { proposal } = await run(tools, "propose", { design: design.id, title: "Account", line: "A venue sees what it pays", points: ["Its tier"] });
    const added = await run(tools, "add_slide", { kind: "proposal", proposal });
    expect(added).toMatchObject({
      kind: "proposal",
      deckId: deck.id,
      title: "Account",
      line: "A venue sees what it pays",
      points: ["Its tier"],
      design: { id: design.id, version: 1 },
      proposal,
    });
    expect((await getProposal(proposal))!.slideId).toBe(added.id);
    expect((await proposalOnSlide(added.id))!.id).toBe(proposal);
  });

  it("refuses a proposal slide with no proposal, with words of its own, or on a proposal settled or elsewhere", async () => {
    const { product, tools, design } = await pm();
    await createDeck(product.id);
    await expect(run(tools, "add_slide", { kind: "proposal", title: "Bolt-on", line: "A per-venue add-on." })).rejects.toThrow(/call propose/);
    const { proposal } = await run(tools, "propose", { design: design.id, title: "Account", line: "l" });
    await expect(run(tools, "add_slide", { kind: "proposal", proposal, title: "Mine" })).rejects.toThrow(/give only proposal/);
    await expect(run(tools, "add_slide", { kind: "note", proposal, title: "N", line: "l" })).rejects.toThrow(/only for a proposal slide/);
    await expect(run(tools, "add_slide", { kind: "note" })).rejects.toThrow(/needs a title and a line/);
    await expect(run(tools, "add_slide", { kind: "proposal", proposal: "no-such-proposal" })).rejects.toThrow(/no proposal/);
    await answerProposal(proposal, "rejected", null, { id: "p1", name: "Sam" });
    await expect(run(tools, "add_slide", { kind: "proposal", proposal })).rejects.toThrow(/is rejected/);
  });
});

/**
 * A proposal that changes the product's shape carries the architect's
 * Architecture change by its trust todo (AFK-2432), which then waits inside
 * the proposal rather than as its own Inbox item.
 */
describe("propose's architecture", () => {
  async function shaped(opts: { accepted?: boolean } = {}) {
    const board = await pm();
    await setProductRole(board.product.id, "architect", true);
    const doc = await createDoc({ productId: board.product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, 'C4Context\n  Person(staff, "Staff")\n');
    if (opts.accepted ?? true) await setDocAccepted(doc.id, true);
    const architect = await createSession("product", board.product.id, "Architect", "architect");
    return { ...board, architect };
  }

  it("carries the architect's change, named by its trust todo, which then waits inside the proposal", async () => {
    const { product, tools, design, architect } = await shaped();
    const fileTrust = architectTools(product.id, architect.id).find((t) => t.name === "file_trust")!;
    const filed = JSON.parse((await fileTrust.run({ title: "Guests order from their phones", body: "why", old_string: '  Person(staff, "Staff")\n', new_string: '  Person(staff, "Staff")\n  Person(guest, "Guest")\n' } as never)) as string);
    const ids = new Set([product.id]);
    const kinds = async () => (await readInbox()).items.filter((i) => ids.has(i.product?.id ?? "")).map((i) => i.kind);
    expect(await kinds()).toContain("amendment");
    const made = await run(tools, "propose", { design: design.id, title: "Guest ordering", line: "A guest orders from their phone", architecture: filed.ref });
    expect(made).toMatchObject({ architecture: filed.ref });
    expect((await getProposal(made.proposal))!.architectureTrustTodoId).toBe((await getTodo(filed.ref))!.id);
    expect(await kinds()).not.toContain("amendment");
    expect(await openArchitectureChanges(product.id)).toEqual([expect.objectContaining({ ref: filed.ref, title: "Guest ordering", proposal: made.proposal })]);
  });

  it("is refused where the architect has no accepted Architecture, or the ref carries no Architecture change", async () => {
    const unsigned = await shaped({ accepted: false });
    await expect(run(unsigned.tools, "propose", { design: unsigned.design.id, title: "T", line: "l", architecture: "AFK-1" })).rejects.toThrow(/architect is off, or its Architecture isn't accepted/);
    const { product, tools, design } = await shaped();
    const plain = await createTodo(product.id, "not a trust todo", BY_HUMAN);
    await expect(run(tools, "propose", { design: design.id, title: "T", line: "l", architecture: plain.ref })).rejects.toThrow(/not a trust todo on this product/);
  });
});
