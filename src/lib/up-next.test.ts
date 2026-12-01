// AFK-3593. Up next, Activity's first column: the head of the order as the
// sweep takes it, read from the shared orders, never from the Activity mark.

import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished as onExit, vi } from "vitest";
import { createEpic, setTodoEpic } from "./store/bound/epics";
import { addTodoNeed } from "./store/bound/needs";
import { createClient } from "./store/bound/clients";
import { createProduct, setTodoIced, setTodoIncident, setTodoOnActivity } from "./store/bound/products";
import { createTodo, setTodoState, updateTodo } from "./store/bound/todo-writes";
import { type UpNext } from "./domain/route-contracts";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { macPerson } from "./people";
import { readOrders } from "./order-read";
import { clearOrders, queue } from "./order-testing";
import { forgetReads } from "./read-memo";
import { sharedUpNextCounts, upNextCountsOf, upNextOf, upNextRefsOf } from "./up-next";
import { cellSlotsOfProducts } from "./order-horizon";
import { upNextAt, upNextCount, upNextSize } from "./up-next-scope";
import { liveDosByProduct, startableNow, startOrder } from "./start-order";
import { localCeiling, localCell, setLocalCeiling } from "./capacity";
import type { Cell } from "./cells/types";

// Every projection worked out, counted across each copy of the module (2.15), as `order-horizon.test.ts` counts them.
vi.mock("./projection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./projection")>();
  const counted = globalThis as unknown as { __projectionsWorkedOut?: number };
  return {
    ...actual,
    projectCellSliced: (...args: Parameters<typeof actual.projectCellSliced>) => {
      counted.__projectionsWorkedOut = (counted.__projectionsWorkedOut ?? 0) + 1;
      return actual.projectCellSliced(...args);
    },
    cellUse: (...args: Parameters<typeof actual.cellUse>) => {
      (counted as { __cellUses?: number }).__cellUses = ((counted as { __cellUses?: number }).__cellUses ?? 0) + 1;
      return actual.cellUse(...args);
    },
  };
});

// The shared orders, held back where a case holds them (AFK-7740), to show what is read while they are still being read.
vi.mock("./order-read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./order-read")>();
  const held = globalThis as unknown as { __ordersHeld?: Promise<void> };
  return {
    ...actual,
    sharedOrders: async () => {
      const orders = await actual.sharedOrders();
      await held.__ordersHeld;
      return orders;
    },
  };
});

// Each product's cell, where a case names them: off a hub every product is in the local cell, and a hub's run in several.
vi.mock("./capacity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./capacity")>();
  const named = globalThis as unknown as { __upNextCells?: Map<string, Cell> };
  return {
    ...actual,
    cellsOfProducts: async (...args: Parameters<typeof actual.cellsOfProducts>) => {
      (named as { __cellsAsked?: number }).__cellsAsked = ((named as { __cellsAsked?: number }).__cellsAsked ?? 0) + 1;
      const cells = named.__upNextCells;
      if (!cells) return await actual.cellsOfProducts(...args);
      return new Map((await args[0]).map((p) => [p.id, cells.get(p.id) ?? null]));
    },
  };
});

const workedOut = () => (globalThis as unknown as { __projectionsWorkedOut?: number }).__projectionsWorkedOut ?? 0;

/** The sweep's own list across products, refs, less what a need or a wait holds: what Up next is held to. */
async function sweepsNext(orders: Awaited<ReturnType<typeof readOrders>>, liveDos: { todoId: string }[] = []): Promise<string[]> {
  const waiting = new Set(orders.orders.flatMap((o) => [...o.waiting, ...o.blocked]));
  return (await startOrder(orders, await liveDosByProduct(orders, liveDos))).filter((t) => !waiting.has(t.id)).map((t) => t.ref);
}

beforeAll(async () => {
  await macPerson();
});

beforeEach(() => {
  forgetReads();
});

afterEach(() => {
  delete (globalThis as unknown as { __upNextCells?: Map<string, Cell> }).__upNextCells;
  delete (globalThis as unknown as { __ordersHeld?: Promise<void> }).__ordersHeld;
});

describe("Up next across products", () => {
  it("is the sweep's next starts, a product with a live Do taking its turn after one without, and leaves out what a need holds", async () => {
    await clearOrders();
    const [a, b] = [await createProduct(`Up next first ${Math.random()}`), await createProduct(`Up next second ${Math.random()}`)];
    const a1 = await createTodo(a.id, "a1", BY_HUMAN);
    const a2 = await createTodo(a.id, "a2", BY_HUMAN);
    const b1 = await createTodo(b.id, "b1", BY_HUMAN);
    const held = await createTodo(b.id, "b held by a need", BY_HUMAN);
    const need = await createTodo(b.id, "b's need, not placed", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, held.id, need.id);
    const working = await createTodo(a.id, "a's work under way", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, working.id, true);
    await queue([a1.id, a2.id, b1.id, held.id]);
    const orders = await readOrders();
    const mine = new Set([a1.ref, a2.ref, b1.ref, held.ref, need.ref, working.ref]);
    const refs = (up: UpNext) => up.cards.map((c) => c.todo.ref).filter((r) => mine.has(r));

    // With nothing live, a's row was placed first: a1, then b1, then a2. The held one is not next.
    const quiet = await upNextOf(orders, []);
    expect(refs(quiet)).toEqual([a1.ref, b1.ref, a2.ref]);
    expect(refs(quiet)).toEqual((await sweepsNext(orders)).filter((r) => mine.has(r)));
    // With a Do live on a, the sweep takes b first, and so does Up next.
    const live = [{ todoId: working.id }];
    const busy = await upNextOf(orders, live);
    expect(refs(busy)).toEqual([b1.ref, a1.ref, a2.ref]);
    expect(refs(busy)).toEqual((await sweepsNext(orders, live)).filter((r) => mine.has(r)));
    // Nothing on Activity is in it, and each card names its product and its item: upkeep's order, here.
    const card = busy.cards.find((c) => c.todo.ref === a1.ref)!;
    expect(card.product).toEqual({ id: a.id, name: a.name });
    expect(card.item).toEqual({ key: "upkeep", kind: "upkeep", ref: null, title: "Upkeep", epic: null });
    expect(busy.cards.some((c) => c.todo.ref === working.ref)).toBe(false);
  });

  /* AFK-5094. Up next may read the kept schedule's orders, a refresh behind: one fresh read of its own cards' rows keeps a person's act in the next answer. */
  it("drops a card whose todo has started, been iced or closed since the orders were read, and takes each card's title as it reads now", async () => {
    await clearOrders();
    const p = await createProduct(`Up next moved ${Math.random()}`);
    const [started, iced, closed, renamed, kept] = await Promise.all(
      ["started", "iced", "closed", "renamed", "kept"].map((name) => createTodo(p.id, `${name} work`, BY_HUMAN)),
    );
    await queue([started.id, iced.id, closed.id, renamed.id, kept.id]);
    // Room for every card: the cell's slots plus two.
    const ceiling = await localCeiling();
    await setLocalCeiling(3);
    onExit(async () => void (await setLocalCeiling(ceiling)));
    const orders = await readOrders();
    expect((await upNextOf(orders, [])).cards.filter((c) => c.product.id === p.id).map((c) => c.todo.ref)).toEqual(
      [started, iced, closed, renamed, kept].map((t) => t.ref),
    );
    await setTodoOnActivity(BY_PLATFORM, started.id, true);
    await setTodoIced(BY_PLATFORM, iced.id, true);
    await setTodoState(BY_PLATFORM, closed.id, "closed");
    await updateTodo(BY_PLATFORM, renamed.id, { title: "renamed since" });
    const cards = (await upNextOf(orders, [])).cards.filter((c) => c.product.id === p.id);
    expect(cards.map((c) => c.todo.ref)).toEqual([renamed.ref, kept.ref]);
    expect(cards[0].todo.title).toBe("renamed since");
  });

  it("names the epic a card starts with, by its pill", async () => {
    await clearOrders();
    const p = await createProduct(`Up next epic ${Math.random()}`);
    const epic = await createEpic({ productId: p.id, title: "Fixture epic" });
    const member = await createTodo(p.id, "epic work", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, epic.id);
    await queue([member.id]);
    const card = (await upNextOf(await readOrders(), [])).cards.find((c) => c.todo.ref === member.ref)!;
    expect(card.item).toMatchObject({ kind: "epic", ref: epic.ref, title: "Fixture epic", epic: { ref: epic.ref, productId: p.id } });
  });

  /* AFK-4028. A card carries its todo's incident line, for the badge. */
  it("carries an incident's line on its card", async () => {
    await clearOrders();
    const p = await createProduct(`Up next incident ${Math.random()}`);
    const marked = await createTodo(p.id, "live and broken", BY_HUMAN);
    const plain = await createTodo(p.id, "plain work", BY_HUMAN);
    await setTodoIncident(BY_PLATFORM, marked.id, "stg returns 502");
    await queue([plain.id, marked.id]);
    const cards = (await upNextOf(await readOrders(), [])).cards;
    expect(cards.find((c) => c.todo.ref === marked.ref)!.todo.incident).toBe("stg returns 502");
    expect(cards.find((c) => c.todo.ref === plain.ref)!.todo.incident).toBeNull();
  });

  it("reads Up next at a product's hover card and Overview's tile as Activity cuts it", async () => {
    await clearOrders();
    const p = await createProduct(`Up next sized ${Math.random()}`);
    const todos = [];
    for (let i = 0; i < 12; i++) todos.push(await createTodo(p.id, `work ${i}`, BY_HUMAN));
    await queue(todos.map((t) => t.id));
    const orders = await readOrders();
    const up = await upNextOf(orders, []);
    const shown = upNextAt(up, [p.id]).map((c) => c.todo.ref);
    expect(shown).toHaveLength(Math.min(12, upNextSize(up.cells, [p.id])));
    expect([...(await upNextRefsOf(orders, p.id))]).toEqual(shown);
    expect(upNextCount(await upNextCountsOf(orders), [p.id])).toBe(shown.length);
  });

  /* AFK-7152. Overview's count reads each cell's count as the schedule does, and works no schedule out. */
  it("counts Overview's tile with no cell's schedule worked out", async () => {
    await clearOrders();
    const p = await createProduct(`Up next unscheduled ${Math.random()}`);
    const todos = [];
    for (let i = 0; i < 4; i++) todos.push(await createTodo(p.id, `work ${i}`, BY_HUMAN));
    await queue(todos.map((t) => t.id));
    const orders = await readOrders();
    const before = workedOut();
    const counts = await upNextCountsOf(orders);
    expect(workedOut()).toBe(before);
    // Activity's column on the same reading does work one out, so the count above can't pass by counting nothing.
    const up = await upNextOf(orders, []);
    expect(workedOut()).toBeGreaterThan(before);
    expect(upNextCount(counts, [p.id])).toBe(upNextAt(up, [p.id]).length);
  });

  it("reads Overview's tile at All, at a client and at a product as Activity cuts it, across two cells", async () => {
    await clearOrders();
    const local = (await localCell())!;
    const big: Cell = { ...local, id: randomUUID(), name: `Big ${Math.random()}`, sessionBudget: 3 };
    const small: Cell = { ...local, id: randomUUID(), name: `Small ${Math.random()}`, sessionBudget: 1 };
    const [x, y] = [await createClient(`Up next x ${Math.random()}`), await createClient(`Up next y ${Math.random()}`)];
    const a = await createProduct(`Up next a ${Math.random()}`, { clientId: x.id });
    const b = await createProduct(`Up next b ${Math.random()}`, { clientId: x.id });
    const c = await createProduct(`Up next c ${Math.random()}`, { clientId: y.id });
    // Every other product has no cell, so All counts these two alone.
    (globalThis as unknown as { __upNextCells?: Map<string, Cell> }).__upNextCells = new Map([
      [a.id, big],
      [b.id, big],
      [c.id, small],
    ]);
    const todos = [];
    for (const p of [a, b, c]) for (let i = 0; i < 6; i++) todos.push(await createTodo(p.id, `work ${i}`, BY_HUMAN));
    await queue(todos.map((t) => t.id));
    const orders = await readOrders();
    const counts = await upNextCountsOf(orders);
    const up = await upNextOf(orders, []);
    const scopes: [readonly string[] | null, number][] = [
      [null, 3 + 1 + 2],
      [[a.id, b.id], 3 + 2],
      [[c.id], 1 + 2],
      [[a.id], 3 + 2],
    ];
    for (const [scope, size] of scopes) {
      expect(upNextCount(counts, scope)).toBe(size);
      expect(upNextCount(counts, scope)).toBe(upNextAt(up, scope).length);
    }
  });
});

describe("Up next at a scope", () => {
  const cells: UpNext["cells"] = {
    a: { name: "M5", slots: 3, inUse: 0, hold: null },
    b: { name: "M5", slots: 3, inUse: 0, hold: null },
    c: { name: "Cell 2", slots: 1, inUse: 0, hold: null },
  };

  it("holds every distinct cell's slots, summed, plus two", () => {
    expect(upNextSize(cells, ["a"])).toBe(5);
    expect(upNextSize(cells, ["a", "b"])).toBe(5);
    expect(upNextSize(cells, ["a", "c"])).toBe(6);
    expect(upNextSize(cells, null)).toBe(6);
  });

  it("cuts the across list to the scope's products, then to its size", () => {
    const card = (ref: string, productId: string) => ({
      todo: { id: ref, ref, title: ref, kind: null, productId, incident: null },
      product: { id: productId, name: productId },
      item: { key: "upkeep", kind: "upkeep" as const, ref: null, title: "Upkeep", epic: null },
      startsAt: null,
    });
    const up: UpNext = { cards: ["a1", "c1", "a2", "a3", "a4", "a5", "a6", "c2"].map((r) => card(r, r[0])), cells };
    expect(upNextAt(up, ["c"]).map((c) => c.todo.ref)).toEqual(["c1", "c2"]);
    expect(upNextAt(up, ["a"]).map((c) => c.todo.ref)).toEqual(["a1", "a2", "a3", "a4", "a5"]);
    expect(upNextAt(up, null).map((c) => c.todo.ref)).toEqual(["a1", "c1", "a2", "a3", "a4", "a5"]);
    expect(upNextCount({ startable: { a: 6, c: 2 }, cells }, ["c"])).toBe(2);
  });
});

describe("what the sweep could start now (AFK-3593's one decider)", () => {
  const t = (id: string, over: object = {}) => ({ id, startFailedAt: null, startFailures: 0, ...over }) as never;
  const order = { blocked: new Set(["b"]), waiting: new Set(["w"]) };
  const now = Date.parse("2026-10-30T10:00:00.000Z");

  it("leaves out a todo its need or its check holds, one waiting, and one backing off a failed start", () => {
    expect(startableNow(order, t("a"), now)).toBe(true);
    expect(startableNow(order, t("b"), now)).toBe(false);
    expect(startableNow(order, t("w"), now)).toBe(false);
    expect(startableNow(order, t("f", { startFailedAt: new Date(now - 1000).toISOString(), startFailures: 1 }), now)).toBe(false);
  });
  /* AFK-7740. Overview's count reads the cells beside the shared orders, never after them, and counts as over them. */
  it("reads Overview's cells while the shared orders are still being read", async () => {
    await clearOrders();
    const p = await createProduct(`Up next beside ${Math.random()}`);
    const todos = [];
    for (let i = 0; i < 4; i++) todos.push(await createTodo(p.id, `work ${i}`, BY_HUMAN));
    await queue(todos.map((t) => t.id));
    const g = globalThis as unknown as { __ordersHeld?: Promise<void>; __cellsAsked?: number };
    let release!: () => void;
    g.__ordersHeld = new Promise((r) => (release = r));
    const asked = g.__cellsAsked ?? 0;
    const counts = sharedUpNextCounts();
    await vi.waitFor(() => expect(g.__cellsAsked ?? 0).toBeGreaterThan(asked));
    release();
    expect(await counts).toEqual(await upNextCountsOf(await readOrders()));
  });

  /* AFK-7740. A local cell's count is its ceiling, so its use, which only a hosted cell's count stands on, is never read for it. */
  it("counts a local cell by its ceiling, reading none of its use", async () => {
    const p = await createProduct(`Up next ceiling ${Math.random()}`);
    const g = globalThis as unknown as { __cellUses?: number };
    const before = g.__cellUses ?? 0;
    const slots = await cellSlotsOfProducts([p.id]);
    expect(slots.get(p.id)).toEqual({ name: (await localCell())!.name, slots: await localCeiling() });
    expect(g.__cellUses ?? 0).toBe(before);
  });
});
