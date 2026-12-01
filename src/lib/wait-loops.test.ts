import { describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { addTodoNeed, needsOf, setTodoNeeds, standingWaitLoops, waitLoopProblem } from "@/lib/store/bound/needs";
import { createProduct, setTodoOnActivity, setTodoWait, todoWaitOf } from "@/lib/store/bound/products";
import { createRangeReview, endRangeReview, setRangeReviewFixes } from "@/lib/store/bound/range-reviews";
import { createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type ListedTodo, type TodoWait, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import type { DoSessionHooks } from "@/lib/session-channels";
import { stuckChains } from "./delivery-lead";
import { edgeLine, loopLine, loopRefusal, pathBetween, sessionWaitRef, standingLoops } from "./wait-loops";
import type { LoopEdge } from "./domain/wait-loops";
import { loopFor } from "./loop-sight";
import type { HarnessTool } from "./harness-tool";
import { loopSeesOf } from "./tools/delivery-lead";

/**
 * AFK-2305: a loop through a parked Do's wait is refused where it would be
 * written, and one already standing is named once by the stuck check. On
 * 24 Oct 2026 a move of parked Dos wrote two: AFK-1896 needed AFK-1810 while
 * AFK-1810 was parked on a message from AFK-1896's Do, and once an open need
 * holds a parked Do's revive (AFK-1921) neither would ever move.
 */

const tick = () => new Promise((r) => setTimeout(r, 5));
const tool = (tools: HarnessTool[], name: string) => tools.find((t) => t.name === name)!;
const run = (t: HarnessTool, input: unknown) => Promise.resolve().then(() => t.run(input as never));
const hooks = () => ({ finish: vi.fn(), speaker: () => null, holdsCard: true }) satisfies DoSessionHooks;
const doName = (ref: string) => `afk/do/${ref}`;

async function board() {
  const product = await createProduct(`Loops ${Math.random().toString(36).slice(2)}`);
  const todo = (title: string) => createTodo(product.id, title, BY_HUMAN);
  return { product, todo };
}

/** A Do's todo on Activity, with its tools. */
async function aDo(product: { id: string }, title: string) {
  const todo = await createTodo(product.id, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await tick();
  const h = hooks();
  const tools = await productTools(product.id, `session-${todo.ref}`, todo.id, { hooks: h });
  return { todo, hooks: h, tools };
}

const edge = (from: string, to: string, at: string, kind: LoopEdge["kind"] = "need", label: string | null = null): LoopEdge => ({
  fromId: from,
  fromRef: from.toUpperCase(),
  toId: to,
  toRef: to.toUpperCase(),
  kind,
  label,
  at,
  open: true,
  fromProductId: "p",
  toProductId: "p",
});

describe("the graph", () => {
  it("reads a session wait's todo off a Do's or Chat's name, and nobody's else", () => {
    expect(sessionWaitRef("afk/do/AFK-1896")).toBe("AFK-1896");
    expect(sessionWaitRef("dev-2393/afk/chat/afk-34")).toBe("AFK-34");
    expect(sessionWaitRef("afk/explore/AFK-2237")).toBeNull();
    expect(sessionWaitRef("afk/role/AFK-2312")).toBeNull();
  });

  it("finds the shortest path, and none where none runs", () => {
    const edges = [edge("a", "b", "1"), edge("b", "c", "2"), edge("a", "c", "3"), edge("c", "d", "4")];
    expect(pathBetween(edges, "a", "d")!.map((e) => e.toId)).toEqual(["c", "d"]);
    expect(pathBetween(edges, "d", "a")).toBeNull();
  });

  it("names each standing loop once, from its newest edge, and passes over closed ends", () => {
    const edges = [
      edge("a", "b", "2026-10-24T00:01"),
      edge("b", "c", "2026-10-24T00:03", "session", "afk/do/C"),
      edge("c", "a", "2026-10-24T00:02"),
      // A second loop through b, in the same knot: named once with it.
      edge("c", "b", "2026-10-24T00:00"),
      edge("x", "y", "2026-10-24T00:00"),
      { ...edge("y", "x", "2026-10-24T00:09"), open: false },
    ];
    const loops = standingLoops(edges);
    expect(loops).toHaveLength(1);
    expect(loops[0].edges.map((e) => `${e.fromId}>${e.toId}`)).toEqual(["b>c", "c>b"]);
  });

  it("says each edge, and keeps a loop of needs in the words the store has always said", () => {
    expect(edgeLine(edge("a", "b", "1", "session", "afk/do/B"))).toBe("A's Do waits on a message from afk/do/B, B's");
    expect(edgeLine(edge("a", "f", "1", "delivery", "stg"))).toBe("A's Do waits on stg, which F holds as a failed release Verify's fix");
    expect(loopRefusal({ fromRef: "A", toRef: "B", kind: "need", label: null }, [edge("b", "a", "1")])).toMatch(
      /^B already needs A, so this would be a loop — neither could ever be started\. Split the step/,
    );
  });
});

describe("writing a need", () => {
  it("is refused where the todo it names already waits on this one through a parked Do's wait, naming the loop", async () => {
    const { product, todo } = await board();
    const work = await todo("the work");
    const parked = await todo("parked on the work's Do");
    await setTodoWait(BY_PLATFORM, parked.id, { on: { kind: "session", name: doName(work.ref) }, why: "the next release write" });
    await expect(async () => await addTodoNeed(BY_PLATFORM, work.id, parked.ref)).rejects.toThrow(
      `${work.ref} needs ${parked.ref} would close a loop, since ${parked.ref}'s Do waits on a message from ${doName(work.ref)}, ${work.ref}'s`,
    );
    await expect(async () => await setTodoNeeds(BY_PLATFORM, work.id, [parked.ref])).rejects.toThrow(/would close a loop.*Split the step/);
    expect((await needsOf(work.id)).needs).toEqual([]);
    // The wait met, or its todo closed, is no edge any more.
    await setTodoState(BY_PLATFORM, parked.id, "closed", "done");
    await addTodoNeed(BY_PLATFORM, work.id, parked.ref);
    void product;
  });

  it("is refused through a chain of needs and waits, and through a held delivery's fix", async () => {
    const { product, todo } = await board();
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    await addTodoNeed(BY_PLATFORM, a.id, b.ref);
    await setTodoWait(BY_PLATFORM, b.id, { on: { kind: "todo", todoId: c.id, ref: c.ref }, why: "old todo wait" });
    await expect(async () => await addTodoNeed(BY_PLATFORM, c.id, a.ref)).rejects.toThrow(`since ${a.ref} needs ${b.ref}; ${b.ref}'s Do waits on ${c.ref}`);

    const fix = await todo("a fix");
    const held = await todo("waits on stg");
    const r = await createRangeReview({ productId: product.id, chain: "infra", target: "stg", ranges: [], askedBy: null });
    await endRangeReview(r.id, "failed", [], null);
    await setRangeReviewFixes(r.id, [fix.ref]);
    await setTodoWait(BY_PLATFORM, held.id, { on: { kind: "delivery", target: "stg", repo: "infra", commit: "abc1234" } as TodoWait, why: "stg" });
    await expect(async () => await addTodoNeed(BY_PLATFORM, fix.id, held.ref)).rejects.toThrow(`${held.ref}'s Do waits on stg, which ${fix.ref} holds`);
  });
});

describe("wait_for", () => {
  it("refuses a `todo` wait whose todo's Do already waits on this one, writing nothing", async () => {
    const { product } = await board();
    const me = await aDo(product, "mine");
    const other = await createTodo(product.id, "theirs", BY_HUMAN);
    await setTodoWait(BY_PLATFORM, other.id, { on: { kind: "session", name: doName(me.todo.ref) }, why: "word from mine" });
    await expect(run(tool(me.tools, "wait_for"), { todo: other.ref, why: "theirs closing" })).rejects.toThrow(
      `${me.todo.ref} needs ${other.ref} would close a loop`,
    );
    expect(me.hooks.finish).not.toHaveBeenCalled();
    expect((await needsOf(me.todo.id)).needs).toEqual([]);
    expect((await todoWaitOf(me.todo.id))?.waitOn ?? null).toBeNull();
  });

  it("is judged by the store for a delivery wait too", async () => {
    const { product, todo } = await board();
    const me = await todo("mine");
    const fix = await todo("fix");
    await addTodoNeed(BY_PLATFORM, fix.id, me.ref);
    const r = await createRangeReview({ productId: product.id, chain: "infra", target: "prd", ranges: [], askedBy: null });
    await endRangeReview(r.id, "failed", [], null);
    await setRangeReviewFixes(r.id, [fix.ref]);
    const wait = { kind: "delivery", target: "prd", repo: "infra", commit: "abc1234" } as TodoWait;
    expect(await waitLoopProblem(me.id, wait)).toMatch(`${me.ref}'s Do waits on prd, which ${fix.ref} holds as a failed release Verify's fix would close a loop`);
    expect(await waitLoopProblem(me.id, { ...wait, target: "stg" } as TodoWait)).toBeNull();
  });
});

describe("a loop already standing", () => {
  it("is read off the board once, and the stuck check names it once, on the todo whose edge is newest", async () => {
    const { product, todo } = await board();
    const [a, b] = [await todo("needs b"), await todo("parked on a's Do")];
    // Written in an order no refusal saw: the need first, then the wait straight into the store.
    await addTodoNeed(BY_PLATFORM, a.id, b.ref);
    await tick();
    await setTodoWait(BY_PLATFORM, b.id, { on: { kind: "session", name: doName(a.ref) }, why: "a's word" });
    const loops = (await standingWaitLoops()).filter((l) => l.edges.some((e) => e.fromId === a.id));
    expect(loops).toHaveLength(1);
    expect(loops[0].edges.map((e) => [e.fromRef, e.kind, e.toRef])).toEqual([
      [b.ref, "session", a.ref],
      [a.ref, "need", b.ref],
    ]);

    const listed = (t: { id: string; ref: string; title: string }, over: Partial<ListedTodo> = {}) =>
      ({ ...t, productId: product.id, state: "open", outcome: null, hold: null, onActivityAt: null, stoppedAt: null, icedAt: null, surfacesOn: null, awaits: null, createdAt: "2026-10-01T00:00:00Z", creatorSessionId: "filer", ...over }) as ListedTodo;
    const [la, lb] = [listed(a), listed(b)];
    const world = { needs: new Map(), inOrder: new Set<string>(), readable: () => true, unorderedUpkeep: new Set<string>(), asks: [], loops, now: new Date() };
    const items = stuckChains({ ...world, todos: [la, lb], todoById: (id) => [la, lb].find((t) => t.id === id) });
    expect(items.map((i) => [i.todo.ref, i.kind, i.leaf.ref, i.holds.map((h) => h.ref)])).toEqual([[b.ref, "loop", a.ref, [a.ref]]]);
    expect(items[0].why).toContain(`${b.ref}'s Do waits on a message from ${doName(a.ref)}, ${a.ref}'s; ${a.ref} needs ${b.ref}`);
    // Not this product's newest edge: another product's Delivery lead names it.
    expect(stuckChains({ ...world, todos: [la], todoById: (id) => [la, lb].find((t) => t.id === id) })).toEqual([]);
  });
});

/**
 * AFK-2320: writing an edge needs reach only on its two ends, but a refusal
 * names the whole path back. Each todo on it the writer can't see is said
 * only as a todo on a product they can't see, a run of them once, with
 * nothing of what each waits on.
 */
describe("a loop through a product the writer can't see", () => {
  const HIDDEN = "a todo on a product you can't see";
  const tag = () => Math.random().toString(36).slice(2);

  /** Products A and B under one client, C under another; B-1 needs C-1, and C-1 needs `onto`. */
  async function across(onto?: (a: { id: string }) => Promise<{ id: string; ref: string }>) {
    const near = await createClient(`Near ${tag()}`);
    const far = await createClient(`Far ${tag()}`);
    const a = await createProduct(`A ${tag()}`, { clientId: near.id });
    const b = await createProduct(`B ${tag()}`, { clientId: near.id });
    const c = await createProduct(`C ${tag()}`, { clientId: far.id });
    const a1 = onto ? await onto(a) : await createTodo(a.id, "a-1", BY_HUMAN);
    const b1 = await createTodo(b.id, "b-1", BY_HUMAN);
    const c1 = await createTodo(c.id, "c-1", BY_HUMAN);
    const c2 = await createTodo(c.id, "c-2", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, b1.id, c1.ref);
    await addTodoNeed(BY_PLATFORM, c1.id, c2.ref);
    await addTodoNeed(BY_PLATFORM, c2.id, a1.ref);
    return { a, b, c, a1, b1, c1, c2 };
  }

  it("says a hidden run once, wherever it falls, and leaves a loop in sight as it was", () => {
    const e = (from: string, to: string, fromProductId: string, toProductId: string, kind: LoopEdge["kind"] = "need", label: string | null = null) => ({
      ...edge(from, to, "1", kind, label),
      fromProductId,
      toProductId,
    });
    const loop = [e("a", "b", "A", "B"), e("b", "c", "B", "C", "session", "far/do/C"), e("c", "d", "C", "C", "delivery", "prd"), e("d", "a", "C", "A")];
    const sees = (id: string) => id !== "C";
    expect(loopLine(loopFor(loop, sees))).toBe(`A needs B; B's Do waits on a message from a session on a product you can't see, which waits on A`);
    // Starting inside the hidden run, as a wait on a hidden Do's session does.
    expect(loopLine(loopFor([loop[2], loop[3], loop[0], loop[1]], sees))).toBe(`${HIDDEN} waits on A; A needs B; B's Do waits on a message from a session on a product you can't see`);
    expect(loopFor(loop, () => true)).toEqual(loop);
    expect(loopLine(loop)).toBe("A needs B; B's Do waits on a message from far/do/C, C's; C's Do waits on prd, which D holds as a failed release Verify's fix; D needs A");
  });

  it("names none of them to a session writing it with update_todo", async () => {
    const { a, a1, b1, c1, c2 } = await across();
    const me = await aDo(a, "a session on A");
    const refused = run(tool(me.tools, "update_todo"), { todo_id: a1.ref, needs: [b1.ref] });
    await expect(refused).rejects.toThrow(`${b1.ref} already needs ${a1.ref} (${b1.ref} needs ${HIDDEN}, which waits on ${a1.ref})`);
    await expect(refused).rejects.not.toThrow(c1.ref);
    await expect(refused).rejects.not.toThrow(c2.ref);
    expect((await needsOf(a1.id)).needs).toEqual([]);
  });

  it("names none of them to a Do's wait_for on a todo", async () => {
    let me!: Awaited<ReturnType<typeof aDo>>;
    const { a1, b1, c1, c2 } = await across(async (a) => (me = await aDo(a, "mine")).todo);
    const onTodo = run(tool(me.tools, "wait_for"), { todo: b1.ref, why: "b closing", dependents_need_it: true });
    await expect(onTodo).rejects.toThrow(`(${b1.ref} needs ${HIDDEN}, which waits on ${a1.ref})`);
    await expect(onTodo).rejects.not.toThrow(c1.ref);
    await expect(onTodo).rejects.not.toThrow(c2.ref);
    expect(me.hooks.finish).not.toHaveBeenCalled();
  });

  it("names none of them in the stuck check's loop item, cut by its filer's reach", () => {
    const edges = [
      { ...edge("a", "c", "2026-10-24T00:09"), fromProductId: "A", toProductId: "C" },
      { ...edge("c", "a", "2026-10-24T00:01", "session", "far/do/A"), fromProductId: "C", toProductId: "A" },
    ];
    const listed = (id: string, productId: string) =>
      ({ id, ref: id.toUpperCase(), title: id, productId, state: "open", outcome: null, hold: null, onActivityAt: null, stoppedAt: null, icedAt: null, surfacesOn: null, awaits: null, createdAt: "2026-10-01T00:00:00Z", creatorSessionId: "filer" }) as ListedTodo;
    const [la, lc] = [listed("a", "A"), listed("c", "C")];
    const world = { needs: new Map(), inOrder: new Set<string>(), readable: () => true, unorderedUpkeep: new Set<string>(), asks: [], loops: standingLoops(edges), now: new Date() };
    const [item] = stuckChains({ ...world, todos: [la], todoById: (id) => [la, lc].find((t) => t.id === id), loopSees: () => (id) => id === "A" });
    expect([item.todo.ref, item.kind, item.leaf.ref, item.holds.map((h) => h.ref)]).toEqual(["A", "loop", "A", []]);
    expect(item.why).toContain(`: A needs ${HIDDEN}, which waits on A.`);
    expect(item.why).not.toContain("C");
  });

  /** The Delivery lead on B lists the loop B-1 → C-1 → A-1 → B-1, newest edge B-1's, cut by `loopSeesOf` for B-1 filed by `filer`. */
  async function loopOnB(filer: (c: { id: string }) => Promise<string>) {
    const { a, b, c, a1, b1, c1 } = await across();
    const filerId = await filer(c);
    const list = (t: { id: string; ref: string }, productId: string) =>
      ({ id: t.id, ref: t.ref, title: t.ref, productId, state: "open", outcome: null, hold: null, onActivityAt: null, stoppedAt: null, icedAt: null, surfacesOn: null, awaits: null, createdAt: "2026-10-01T00:00:00Z", creatorSessionId: filerId }) as ListedTodo;
    const [la, lb, lc] = [list(a1, a.id), list(b1, b.id), list(c1, c.id)];
    const e = (from: ListedTodo, to: ListedTodo, at: string): LoopEdge => ({
      ...edge(from.id, to.id, at),
      fromRef: from.ref,
      toRef: to.ref,
      fromProductId: from.productId,
      toProductId: to.productId,
    });
    const loops = standingLoops([e(lb, lc, "2026-10-24T00:09"), e(lc, la, "2026-10-24T00:05"), e(la, lb, "2026-10-24T00:01")]);
    const sees = await loopSeesOf(b.id, `lead-${tag()}`, [lb]);
    const [item] = stuckChains({
      needs: new Map(),
      inOrder: new Set<string>(),
      readable: () => true,
      unorderedUpkeep: new Set<string>(),
      asks: [],
      loops,
      now: new Date(),
      todos: [lb],
      todoById: (id) => [la, lb, lc].find((t) => t.id === id),
      loopSees: (t) => sees.get(t.id) ?? (() => false),
    });
    return { item, a1, b1, c1 };
  }

  it("names every todo the Delivery lead's product reaches in a loop item whose filer's session is gone", async () => {
    const { item, a1, b1, c1 } = await loopOnB(async () => `gone-${tag()}`);
    expect([item.todo.ref, item.kind]).toEqual([b1.ref, "loop"]);
    expect(item.why).toContain(`: ${b1.ref} needs ${HIDDEN}, which waits on ${a1.ref}; ${a1.ref} needs ${b1.ref}.`);
    expect(item.holds.map((h) => h.ref)).toEqual([a1.ref]);
    expect(item.why).not.toContain(c1.ref);
  });

  it("still cuts a loop item by its filer's reach where that filer can be woken", async () => {
    const { item, a1, b1, c1 } = await loopOnB(async (c) => {
      const filer = await createSession("product", c.id, "a filer on C");
      await setSessionCliId(filer.id, `cli-${tag()}`);
      return filer.id;
    });
    expect([item.todo.ref, item.kind]).toEqual([b1.ref, "loop"]);
    expect(item.why).toContain(`: ${HIDDEN} waits on ${HIDDEN}.`);
    expect(item.holds).toEqual([]);
    for (const ref of [a1.ref, c1.ref]) expect(item.why).not.toContain(ref);
  });
});
