import { bySession } from "./domain/todos";
import { sessionTells } from "@/lib/session-tells";
import { describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { addTodoNeed, needsOf } from "@/lib/store/bound/needs";
import { createProduct, getTodo, listDueRests, setTodoOnActivity, setTodoRest, setTodoWait, todoWaitOf } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type Todo, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import type { DoSessionHooks } from "@/lib/session-channels";
import { dueRestIds } from "./activity";
import { behindOf } from "./inbox";
import { restRevivalMessage } from "./wakes";
import { needsSinceStart } from "./store/bound/needs";
import type { HarnessTool } from "./harness-tool";
import { addersOf, whoAdded } from "./need-adders-testing";

/**
 * AFK-1921: a need added on Activity parks the Do. Its own need, or a
 * `wait_for` on a todo, writes the edge and a `needs` wait; `listDueRests`
 * meets it once every need written since the card went on Activity has
 * closed as done, holds any other rest while one is open (A1), and revives on
 * one closed as won't do, after which parking again is refused.
 */

const tick = () => new Promise((r) => setTimeout(r, 5));
const tool = (tools: HarnessTool[], name: string) => tools.find((t) => t.name === name)!;
const run = (t: HarnessTool, input: unknown) => Promise.resolve().then(() => t.run(input as never));

function spyHooks() {
  return { finish: vi.fn(), speaker: () => null, holdsCard: true } satisfies DoSessionHooks;
}

/** A Do's todo on Activity, its tools, and two todos it may come to need. */
async function onActivity() {
  const product = await createProduct(`Need park ${Math.random().toString(36).slice(2)}`);
  const todo = await createTodo(product.id, "The work", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await tick();
  const hooks = spyHooks();
  const tools = await productTools(product.id, "some-session-id", todo.id, { hooks });
  const a = await createTodo(product.id, "Need A", BY_HUMAN);
  const b = await createTodo(product.id, "Need B", BY_HUMAN);
  return { product, todo, hooks, tools, a, b };
}

async function due(todo: Todo) {
  return (await listDueRests(new Date().toISOString())).find((t) => t.id === todo.id) ?? null;
}

describe("a need added on Activity", () => {
  it("parks the Do on it, and it is due once the need closes as done", async () => {
    const { todo, hooks, tools, a } = await onActivity();
    const out = JSON.parse(await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref] }) as string);
    expect(out.parked).toContain(a.ref);
    expect(hooks.finish).toHaveBeenCalled();
    expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "needs" });
    expect((await needsOf(todo.id)).needs.map((n) => n.ref)).toEqual([a.ref]);
    expect((await due(todo))?.heldByNeeds).toBe(true);
    expect((await dueRestIds()).has(todo.id)).toBe(false);

    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    expect(await due(todo)).toMatchObject({ heldByNeeds: false });
    expect((await dueRestIds()).has(todo.id)).toBe(true);
    const revival = restRevivalMessage((await getTodo(todo.id))!, (await needsSinceStart([todo.id])).get(todo.id));
    expect(revival).toContain(`every todo it needs has closed as done (${a.ref})`);
  });

  it("revives a Do parked on two needs only once both have closed", async () => {
    const { todo, tools, a, b } = await onActivity();
    await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref, b.ref] });
    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    expect((await due(todo))?.heldByNeeds).toBe(true);
    await setTodoState(BY_PLATFORM, b.id, "closed", "done");
    expect((await due(todo))?.heldByNeeds).toBe(false);
  });

  it("is written by wait_for on a todo, as the same edge and the same wait", async () => {
    const { todo, hooks, tools, a } = await onActivity();
    await run(tool(tools, "wait_for"), { todo: a.ref, why: "the reading" });
    expect(hooks.finish).toHaveBeenCalled();
    expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "needs" });
    expect((await needsOf(todo.id)).needs.map((n) => n.ref)).toEqual([a.ref]);
    expect((await due(todo))?.heldByNeeds).toBe(true);
    // The edge is the Do's (AFK-2904).
    expect(whoAdded(await addersOf(todo.id))).toEqual([["Need A", "some-session-id", null]]);
  });

  it("leaves who added a standing need, and when, where wait_for parks on it (AFK-2904)", async () => {
    const { todo, tools, a } = await onActivity();
    await addTodoNeed(bySession("the-exploration"), todo.id, a.ref, undefined);
    const [before] = await addersOf(todo.id);
    await tick();
    await run(tool(tools, "wait_for"), { todo: a.ref, why: "the reading" });
    const after = await addersOf(todo.id);
    expect(whoAdded(after)).toEqual([["Need A", "the-exploration", null]]);
    expect(after[0].addedAt).toBe(before.addedAt);
  });

  it("is refused where wait_for would refuse it, writing nothing, and passes with dependents_need_it", async () => {
    const { product, todo, hooks, tools, a } = await onActivity();
    const waiting = await createTodo(product.id, "Needs the work", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, waiting.ref, todo.ref);
    const update = tool(tools, "update_todo");
    await expect(run(update, { todo_id: todo.ref, needs: [a.ref] })).rejects.toThrow(
      new RegExp(`${waiting.ref} "Needs the work" needs this todo.*call update_todo again with dependents_need_it: true`),
    );
    await expect(run(tool(tools, "wait_for"), { todo: a.ref, why: "the reading" })).rejects.toThrow(/call wait_for again with dependents_need_it/);
    expect((await needsOf(todo.id)).needs).toEqual([]);
    expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
    expect(hooks.finish).not.toHaveBeenCalled();

    await run(update, { todo_id: todo.ref, needs: [a.ref], dependents_need_it: true });
    expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "needs" });
  });

  it("is still refused to a session on the todo that holds no card", async () => {
    const { product, todo, a } = await onActivity();
    const bare = await productTools(product.id, "some-session-id", todo.id, { hooks: { answerQuestions: vi.fn() } });
    await expect(run(tool(bare, "update_todo"), { todo_id: todo.ref, needs: [a.ref] })).rejects.toThrow(/parks nothing/);
  });
});

/* AFK-3839: AFK-3514's Do restated the needs the ops manager had just written
   onto its todo, parked on nothing, and nothing revived it. A Do's own write
   parks on every open need in it, standing ones included, unless it only cuts. */
describe("a need already standing", () => {
  async function standing() {
    const portfolio = await onActivity();
    const ops = await createSession("product", portfolio.product.id, "Ops manager", "ops_manager");
    const opsTools = await productTools(portfolio.product.id, ops.id, undefined, {});
    const told = vi.spyOn(sessionTells, "tellDoOfNeeds").mockResolvedValue(true);
    try {
      await run(tool(opsTools, "update_todo"), { todo_id: portfolio.todo.ref, needs: [portfolio.a.ref] });
    } finally {
      told.mockRestore();
    }
    return portfolio;
  }

  it("parks the Do that restates it, and it is due once the need closes as done", async () => {
    const { todo, hooks, tools, a } = await standing();
    // Another session's need parks nothing by itself (AFK-1921).
    expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
    const out = JSON.parse(await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref] }) as string);
    expect(out.parked).toContain(`You are parked on ${a.ref}`);
    expect(hooks.finish).toHaveBeenCalled();
    expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "needs" });
    expect((await todoWaitOf(todo.id))?.restWhy).toBe(`Needs ${a.ref}`);
    expect((await due(todo))?.heldByNeeds).toBe(true);
    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    expect((await dueRestIds()).has(todo.id)).toBe(true);
  });

  it("parks the Do on a standing need and a new one together", async () => {
    const { todo, tools, a, b } = await standing();
    const out = JSON.parse(await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref, b.ref] }) as string);
    expect(out.parked).toContain(`You are parked on ${a.ref}, ${b.ref}`);
    expect((await todoWaitOf(todo.id))?.restWhy).toBe(`Needs ${a.ref} and ${b.ref}`);
    await setTodoState(BY_PLATFORM, b.id, "closed", "done");
    expect((await due(todo))?.heldByNeeds).toBe(true);
    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    expect((await due(todo))?.heldByNeeds).toBe(false);
  });

  it("parks nothing on a cut alone, and says so", async () => {
    const { todo, hooks, tools, a, b } = await standing();
    await addTodoNeed(BY_PLATFORM, todo.ref, b.ref);
    const out = JSON.parse(await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref] }) as string);
    expect(out.needs).toEqual([a.ref]);
    expect(out.parked).toMatch(/^You are parked on nothing: this write only cuts needs.*wait_for/);
    expect(hooks.finish).not.toHaveBeenCalled();
    expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
  });

  it("parks the Do that restates its visible needs beside one it can't see", async () => {
    const { todo, hooks, tools, a } = await standing();
    const elsewhere = await createClient(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createProduct(`Hidden ${Math.random().toString(36).slice(2)}`, { clientId: elsewhere.id });
    const hidden = await createTodo(theirs.id, "Hidden need", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, todo.ref, hidden.ref);
    const out = JSON.parse(await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref] }) as string);
    expect(out.parked).toContain(`You are parked on ${a.ref}`);
    expect(hooks.finish).toHaveBeenCalled();
    expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "needs" });
  });

  it("parks nothing where every need named is met, and says nothing will revive it", async () => {
    const { todo, hooks, tools, a } = await standing();
    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    const out = JSON.parse(await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref] }) as string);
    expect(out.parked).toMatch(/^You are parked on nothing: no need you named is open.*nothing will revive you/);
    expect(hooks.finish).not.toHaveBeenCalled();
    expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
  });

  it("parks nothing on a need a person's Start went past", async () => {
    const product = await createProduct(`Need park ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Started anyway", BY_HUMAN);
    const a = await createTodo(product.id, "Open need", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, todo.ref, a.ref);
    await tick();
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await tick();
    const hooks = spyHooks();
    const tools = await productTools(product.id, "some-session-id", todo.id, { hooks });
    const out = JSON.parse(await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref] }) as string);
    expect(out.parked).toMatch(/^You are parked on nothing/);
    expect(hooks.finish).not.toHaveBeenCalled();
  });

  it("still lets a session on the todo without the card restate it", async () => {
    const { product, todo, a } = await standing();
    const bare = await productTools(product.id, "some-session-id", todo.id, { hooks: { answerQuestions: vi.fn() } });
    const out = JSON.parse(await run(tool(bare, "update_todo"), { todo_id: todo.ref, needs: [a.ref] }) as string);
    expect(out.needs).toEqual([a.ref]);
    expect(out).not.toHaveProperty("parked");
  });
});

describe("a need closed as won't do", () => {
  it("revives the Do parked on it with the reason, and refuses another park until the edge is cut", async () => {
    const { todo, tools, a, b } = await onActivity();
    await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref, b.ref] });
    await setTodoState(BY_PLATFORM, a.id, "closed", "wont_do");
    expect(await due(todo)).toMatchObject({ heldByNeeds: false });
    const revival = restRevivalMessage((await getTodo(todo.id))!, (await needsSinceStart([todo.id])).get(todo.id));
    expect(revival).toContain(`${a.ref} closed as won't do`);
    expect(revival).toContain("re-plan");

    await setTodoRest(BY_PLATFORM, todo.id, null); // revived: the wait is cleared
    const soon = new Date(Date.now() + 60 * 60_000).toISOString();
    await expect(run(tool(tools, "rest_until"), { at: soon, why: "later", for: "blocked" })).rejects.toThrow(new RegExp(`${a.ref} closed as won't do`));
    await expect(run(tool(tools, "wait_for"), { written: "the world turns", recheck_on: "2099-01-01", why: "word" })).rejects.toThrow(/won't do/);
    await expect(run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [a.ref, b.ref, (await createTodo(todo.productId, "C", BY_HUMAN)).ref] })).rejects.toThrow(/won't do/);

    // Cutting it in the same write is enough.
    const c = await createTodo(todo.productId, "Replacement", BY_HUMAN);
    await run(tool(tools, "update_todo"), { todo_id: todo.ref, needs: [b.ref, c.ref] });
    expect((await todoWaitOf(todo.id))?.waitOn).toEqual({ kind: "needs" });
  });

  it("revives a Do resting on the clock too", async () => {
    const { todo, a } = await onActivity();
    await addTodoNeed(BY_PLATFORM, todo.ref, a.ref);
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() + 60 * 60_000).toISOString(), why: "later", for: "blocked" });
    expect(await due(todo)).toBeNull();
    await setTodoState(BY_PLATFORM, a.id, "closed", "wont_do");
    expect(await due(todo)).toMatchObject({ heldByNeeds: false });
  });
});

describe("anyone's need (A1)", () => {
  it("holds a parked Do's revive when the ops manager writes it, and the rested lists still name it", async () => {
    const { product, todo, a } = await onActivity();
    const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "afk/do/AFK-1" }, why: "word" });
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() - 60_000).toISOString(), why: "the hour", for: "blocked" });
    const opsTools = await productTools(product.id, ops.id, undefined, {});
    await run(tool(opsTools, "update_todo"), { todo_id: todo.ref, needs: [a.ref] });
    // Listed, as the kill switch's and a paused cell's rested lists read it, but held.
    expect(await due(todo)).toMatchObject({ heldByNeeds: true });
    expect((await dueRestIds()).has(todo.id)).toBe(false);
    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    expect((await dueRestIds()).has(todo.id)).toBe(true);
  });

  it("tells a live Do who wrote it, and stops nothing", async () => {
    const { product, todo, a } = await onActivity();
    const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
    const told = vi.spyOn(sessionTells, "tellDoOfNeeds").mockResolvedValue(true);
    try {
      const opsTools = await productTools(product.id, ops.id, undefined, {});
      await run(tool(opsTools, "update_todo"), { todo_id: todo.ref, needs: [a.ref] });
      expect(told).toHaveBeenCalledWith(todo.id, [expect.objectContaining({ ref: a.ref })], ops.id);
      expect((await todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
    } finally {
      told.mockRestore();
    }
  });

  it("leaves out a need a person's Start went past", async () => {
    const product = await createProduct(`Need park ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Started anyway", BY_HUMAN);
    const a = await createTodo(product.id, "Open need", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, todo.ref, a.ref);
    await tick();
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() - 60_000).toISOString(), why: "the hour", for: "blocked" });
    expect(await due(todo)).toMatchObject({ heldByNeeds: false });
  });
});

describe("the Inbox's Behind it", () => {
  it("counts a Do parked on a todo that needs the ask", async () => {
    const { product, todo, tools } = await onActivity();
    const ask = await createTodo(product.id, "The ask", BY_HUMAN);
    const middle = await createTodo(product.id, "Needs the ask", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, middle.ref, ask.ref);
    await run(tool(tools, "wait_for"), { todo: middle.ref, why: "the middle" });
    expect((await behindOf(ask.id)).map((n) => n.ref)).toContain(todo.ref);
  });
});
