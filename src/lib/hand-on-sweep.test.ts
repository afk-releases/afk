import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createEpic, setEpicAcceptance, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, setSessionStatus } from "@/lib/store/bound/sessions";
import { handOnFloor } from "@/lib/store/bound/hand-ons";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { todoHistoryPage } from "@/lib/store/bound/todo-history";
import { createDoc } from "@/lib/store/bound/docs";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import type { HarnessTool, TextTool } from "@/lib/harness-tool";
import { HAND_ON, sweepHandOns, type HandOnWorld } from "./hand-on-sweep";
import { putBackStamp } from "./lost-tells";
import type { ToldStamp } from "./told-stamp";

/**
 * The hand-on (AFK-10210): what an exploration files on a product whose
 * product manager is on, and each change it makes to a todo's title or body
 * there, reaches that product manager once, as one message per exploration,
 * and again every 3 hours while no criteria cover a filing.
 */

const tool = (tools: HarnessTool[], name: string) => tools.find((t) => t.name === name) as TextTool;
const run = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(await tool(tools, name).run(args as never));

interface Said {
  productId: string;
  text: string;
  payload: { exploration: string; filed: string[]; changed: string[]; again?: boolean; told: ToldStamp };
}

/** A product manager that hears every tell, or refuses each while `refuse` holds, running the door's put-back as `roleWakes.tell` does. */
function world(productIds: () => string[]) {
  const said: Said[] = [];
  let refuse = false;
  const w: HandOnWorld = {
    products: async () => (await Promise.all(productIds().map((id) => getProduct(id)))).filter((p) => p !== null),
    tell: async (productId, s, untell) => {
      if (refuse) {
        await untell();
        return false;
      }
      said.push({ productId, text: String(s.message), payload: s.event.payload as Said["payload"] });
      return true;
    },
  };
  return { w, said, refusing: (on: boolean) => void (refuse = on) };
}

/** A product with its product manager on, its first sweep already run so its floor stands, and an exploration on it between turns. */
async function managed() {
  const product = await createProduct(`Hand-on ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "product_manager", true);
  const { w, said, refusing } = world(() => [product.id]);
  await sweepHandOns(Date.now(), w);
  const explorer = await createSession("product", product.id, "Explore");
  await setSessionStatus(explorer.id, "idle");
  return { product, w, said, refusing, explorer, tools: await productTools(product.id, explorer.id) };
}

/** Past the quiet window. */
const later = (ms = HAND_ON.quietMs) => Date.now() + ms + 1_000;

describe("the hand-on", () => {
  it("tells one exploration's filings and changes as one message, naming the todos, the exploration and what it drew", async () => {
    const { product, w, said, explorer, tools } = await managed();
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const theirs = await createTodo(product.id, "The product manager's", { creator: "agent", sessionId: pm.id });
    const plan = await createDoc({ sessionId: explorer.id, plan: true }, "Ordering plan", "## Decided\n- a");
    const a = await run(tools, "add_todo", { title: "Guests order", body: "b" });
    const b = await run(tools, "add_todo", { title: "Kitchen sees it", body: "b" });
    await run(tools, "update_todo", { todo_id: theirs.ref, body: "Rewritten with the person." });
    // A history of each shape the reader matches, as production wrote it (2.43).
    expect((await todoHistoryPage(a.id)).entries.map((e) => e.field)).toEqual(["filed"]);
    expect((await todoHistoryPage(theirs.id)).entries.map((e) => e.field)).toContain("body");

    await sweepHandOns(Date.now(), w);
    expect(said).toEqual([]);
    await sweepHandOns(later(), w);
    expect(said).toHaveLength(1);
    expect(said[0].payload).toMatchObject({ filed: [a.ref, b.ref], changed: [theirs.ref] });
    expect(said[0].payload.exploration).toBe(explorer.ref);
    expect(said[0].text).toContain(`Exploration ${explorer.ref}`);
    expect(said[0].text).toContain(`Ordering plan (${plan.id})`);
    expect(said[0].text).toContain("set_acceptance");
    expect(said[0].text).toContain("place_epic");
    expect(said[0].payload.told).toMatchObject({ kind: "hand-on" });

    // Never twice, at a later tick.
    await sweepHandOns(later(), w);
    expect(said).toHaveLength(1);
  });

  it("waits while the exploration is mid-turn, and tells anyway half an hour after its first entry", async () => {
    const { w, said, explorer, tools } = await managed();
    await setSessionStatus(explorer.id, "running");
    const a = await run(tools, "add_todo", { title: "One", body: "b" });
    await sweepHandOns(later(), w);
    expect(said).toEqual([]);
    await sweepHandOns(Date.now() + HAND_ON.longestMs + 1_000, w);
    expect(said.map((s) => s.payload.filed)).toEqual([[a.ref]]);
  });

  it("names no ask or trust todo, nothing a Do or a person wrote, and nothing written before the role was on", async () => {
    const product = await createProduct(`Hand-on ${Math.random().toString(36).slice(2)}`);
    const explorer = await createSession("product", product.id, "Explore");
    await setSessionStatus(explorer.id, "idle");
    const before = await createTodo(product.id, "Before the role", { creator: "agent", sessionId: explorer.id });
    await setProductRole(product.id, "product_manager", true);
    const { w, said } = world(() => [product.id]);
    await sweepHandOns(Date.now(), w);
    expect(await handOnFloor(product.id)).not.toBeNull();
    const doer = await createSession("todo", before.id, "Do", "do");
    await createTodo(product.id, "A Do's find", { creator: "agent", sessionId: doer.id });
    await createTodo(product.id, "A person's", BY_HUMAN);
    await fileHold({
      productId: product.id,
      hold: "ask",
      title: "An ask",
      body: "",
      action: null,
      check: null,
      filedBy: { creator: "agent", sessionId: explorer.id },
      forTodos: [before.ref],
    });
    await sweepHandOns(later(), w);
    expect(said).toEqual([]);
  });

  /* A codebase or UX pass shares an exploration's surface, but files found work, which goes to upkeep. */
  it("names nothing a codebase or UX pass files or changes", async () => {
    const { product, w, said } = await managed();
    for (const job of ["architecture", "ux"] as const) {
      const pass = await createSession("product", product.id, `${job} pass`, job);
      await setSessionStatus(pass.id, "idle");
      const tools = await productTools(product.id, pass.id);
      const found = await run(tools, "add_todo", { title: `A ${job} pass's finding`, body: "b" });
      await run(tools, "update_todo", { todo_id: found.ref, body: "Reworded." });
    }
    await sweepHandOns(later(HAND_ON.longestMs), w);
    expect(said).toEqual([]);
  });

  it("tells each exploration apart, a client's included", async () => {
    const { product, w, said, tools } = await managed();
    const client = await createClient(`Hand-on client ${Math.random().toString(36).slice(2)}`);
    const theirs = await createSession("client", client.id, "Client exploration");
    await setSessionStatus(theirs.id, "idle");
    const a = await run(tools, "add_todo", { title: "Ours", body: "b" });
    const c = await createTodo(product.id, "Theirs", { creator: "agent", sessionId: theirs.id });
    await sweepHandOns(later(), w);
    expect(said.map((s) => s.payload.filed).sort()).toEqual([[a.ref], [c.ref]].sort());
    expect(new Set(said.map((s) => s.payload.exploration)).size).toBe(2);
  });

  it("tells again what a refused tell, or a lost one, never delivered, the floor moved past it or not", async () => {
    const { product, w, said, refusing, tools } = await managed();
    const a = await run(tools, "add_todo", { title: "One", body: "b" });
    refusing(true);
    await sweepHandOns(later(), w);
    expect(said).toEqual([]);
    refusing(false);
    // Long past its settling, so the floor would pass it had the tell not been put back.
    await sweepHandOns(later(HAND_ON.settleMs * 4), w);
    expect(said.map((s) => s.payload.filed)).toEqual([[a.ref]]);

    // The product manager's session died before its first turn: the stamp goes back, and the next tick tells it again.
    expect(await putBackStamp(product.id, said[0].payload.told)).toBe(1);
    await sweepHandOns(later(HAND_ON.settleMs * 4), w);
    expect(said.map((s) => s.payload.filed)).toEqual([[a.ref], [a.ref]]);
    await sweepHandOns(later(HAND_ON.settleMs * 4), w);
    expect(said).toHaveLength(2);
  });

  it("tells a filing again every 3 hours while no criteria cover it, on it or on its epic", async () => {
    const { product, w, said, tools } = await managed();
    const a = await run(tools, "add_todo", { title: "One", body: "b" });
    const b = await run(tools, "add_todo", { title: "Two", body: "b" });
    const first = later();
    await sweepHandOns(first, w);
    expect(said).toHaveLength(1);
    await sweepHandOns(first + HAND_ON.retellMs - 60_000, w);
    expect(said).toHaveLength(1);
    const epic = await createEpic({ productId: product.id, title: "Grouped" });
    await setTodoEpic(BY_PLATFORM, b.id, epic.id);
    await setEpicAcceptance(epic.id, "1. Covered.");
    await sweepHandOns(first + HAND_ON.retellMs + 60_000, w);
    expect(said).toHaveLength(2);
    expect(said[1].payload).toMatchObject({ filed: [a.ref], again: true });
    expect(said[1].text).toContain("No criteria cover these todos yet");
    await sweepHandOns(first + 2 * HAND_ON.retellMs + 120_000, w);
    expect(said.map((s) => s.payload.filed)).toEqual([[a.ref, b.ref], [a.ref], [a.ref]]);
  });

  it("drops the floor when the role goes off, so switching it on again tells nothing from before", async () => {
    const { product, w, said, tools } = await managed();
    await setProductRole(product.id, "product_manager", false);
    await sweepHandOns(Date.now(), w);
    expect(await handOnFloor(product.id)).toBeNull();
    await run(tools, "add_todo", { title: "While off", body: "b" }).catch(() => null);
    await setProductRole(product.id, "product_manager", true);
    await sweepHandOns(Date.now(), w);
    await sweepHandOns(later(), w);
    expect(said).toEqual([]);
  });
});
