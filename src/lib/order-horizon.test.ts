// AFK-3312. Each cell's projection is kept by what went into it: the board's
// churn (a Do between live statuses, a turn, a spend row) works nothing out
// again, while a person's own act, or a Do giving its slot back, does.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, setTodoOnActivity } from "./store/bound/products";
import { setPace } from "./store/bound/roadmap";
import { createSession, recordSessionStatus } from "./store/bound/sessions";
import { recordSpend } from "./store/bound/spend";
import { createTodo } from "./store/bound/todo-writes";
import { createEpic, setTodoEpic } from "./store/bound/epics";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { macPerson } from "./people";
import { setLocalCeiling } from "./capacity";
import { readOrders } from "./order-read";
import { clearOrders, queue } from "./order-testing";
import { forgetReads } from "./read-memo";
import { cellSchedules, inputKey, projectOrder, runOutOf } from "./order-horizon";
import { CellScheduleUnread, scheduleOf } from "./schedule-failed";
import { upNextOf } from "./up-next";
import type { Orders } from "./order-read";
import type { CellInput } from "./projection";

// Every projection worked out, counted across each copy of the module (2.15).
vi.mock("./projection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./projection")>();
  const counted = globalThis as unknown as { __projectionsWorkedOut?: number };
  return {
    ...actual,
    projectCellSliced: (...args: Parameters<typeof actual.projectCellSliced>) => {
      counted.__projectionsWorkedOut = (counted.__projectionsWorkedOut ?? 0) + 1;
      return actual.projectCellSliced(...args);
    },
  };
});

// The products a test puts in a cell of their own, apart from the local cell every other product is in.
const apart = new Set<string>();
vi.mock("./capacity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./capacity")>();
  return {
    ...actual,
    cellsOfProducts: async (...args: Parameters<typeof actual.cellsOfProducts>) => {
      const cells = await actual.cellsOfProducts(...args);
      for (const id of apart) if (cells.has(id)) cells.set(id, null);
      return cells;
    },
  };
});

const workedOut = () => (globalThis as unknown as { __projectionsWorkedOut?: number }).__projectionsWorkedOut ?? 0;

/** One instant inside a bucket of the orders' keep, so every read below is in the same one. */
const at = () => Math.floor(Date.now() / 10_000) * 10_000 + 1;

interface Live {
  id: string;
  status: string;
  statusSince: number;
  rest: null;
  wokenByRoute: boolean;
  userTurn: boolean;
  asksFirst: boolean;
  known: { altitude: "todo"; attachId: string; mode: "do" };
}

/** A Do live on `todoId`, as the session manager's map holds one, with its row. */
async function liveDo(todoId: string): Promise<Live> {
  const s = await createSession("todo", todoId, "Do", "do");
  await setTodoOnActivity(BY_PLATFORM, todoId, true);
  const g = globalThis as unknown as { __harnessLiveSessions?: Map<string, Live> };
  g.__harnessLiveSessions ??= new Map();
  const live: Live = {
    id: s.id,
    status: "running",
    statusSince: Date.now(),
    rest: null,
    wokenByRoute: false,
    userTurn: false,
    asksFirst: false,
    known: { altitude: "todo", attachId: todoId, mode: "do" },
  };
  g.__harnessLiveSessions.set(s.id, live);
  return live;
}

/** A product at a pace, with a few todos queued and a Do live on one. */
async function board(name: string) {
  await clearOrders();
  const p = await createProduct(`${name} ${Math.random()}`);
  // A pace someone chose, so the schedule starts what is queued.
  await setPace(p.id, 20);
  const todos = [];
  for (let i = 0; i < 4; i++) todos.push(await createTodo(p.id, `work ${i}`, BY_HUMAN));
  await queue(todos.slice(0, 3).map((t) => t.id));
  const live = await liveDo(todos[0].id);
  return { p, todos, live };
}

beforeAll(async () => {
  await macPerson();
  // Slots to start queued work in, so what is placed is in the schedule.
  await setLocalCeiling(3);
});

beforeEach(() => {
  forgetReads();
});

describe("each cell's kept projection", () => {
  it("works nothing out again for a status change, a turn or a spend row", async () => {
    const { p, todos, live } = await board("Kept projection churn");
    const now = at();
    await cellSchedules(await readOrders(), now);
    const first = workedOut();

    live.status = "idle";
    await recordSessionStatus(live.id, "idle");
    await cellSchedules(await readOrders(), now);
    live.userTurn = true;
    await cellSchedules(await readOrders(), now);
    await recordSpend({ source: "session", sessionId: live.id, productId: p.id, todoId: todos[0].id, costUsd: 0.5 });
    await cellSchedules(await readOrders(), now);
    expect(workedOut()).toBe(first);
  });

  it("works one out when a Do gives its slot back", async () => {
    const { live } = await board("Kept projection slot");
    const now = at();
    await cellSchedules(await readOrders(), now);
    const first = workedOut();
    live.status = "ended";
    await recordSessionStatus(live.id, "ended");
    await cellSchedules(await readOrders(), now);
    expect(workedOut()).toBe(first + 1);
  });

  it("shows a placed row and a chosen pace in the next answer", async () => {
    const { p, todos } = await board("Kept projection acts");
    const now = at();
    const before = (await cellSchedules(await readOrders(), now)).get(p.id)!;
    expect(before.projection.todos[todos[3].ref]).toBeUndefined();
    const first = workedOut();

    await queue([todos[3].id]);
    const placed = (await cellSchedules(await readOrders(), now)).get(p.id)!;
    expect(workedOut()).toBe(first + 1);
    expect(placed.projection.todos[todos[3].ref]).toBeDefined();

    await setPace(p.id, 40);
    const paced = (await cellSchedules(await readOrders(), now)).get(p.id)!;
    expect(workedOut()).toBe(first + 2);
    expect(paced.perDay).toBe(40);
  });

  it("is one keep for every copy of the module, and a forget reaches each (2.15)", async () => {
    await board("Kept projection copies");
    const now = at();
    vi.resetModules();
    const one = await import("./order-horizon");
    vi.resetModules();
    const two = await import("./order-horizon");
    expect(one).not.toBe(two);

    await one.cellSchedules(await readOrders(), now);
    const first = workedOut();
    await two.cellSchedules(await readOrders(), now);
    expect(workedOut()).toBe(first);

    one.forgetProjections();
    await two.cellSchedules(await readOrders(), now);
    expect(workedOut()).toBe(first + 1);
    forgetReads();
    await one.cellSchedules(await readOrders(), now);
    expect(workedOut()).toBe(first + 2);
  });
});

describe("a cell's input as a key", () => {
  const input = (extra: Partial<CellInput> = {}): CellInput => ({
    now: "2026-11-03T12:00:00.000Z",
    slots: 3,
    weights: new Map([["client", 1]]),
    products: [],
    pools: [{ id: "pool", name: "Pool", members: [], clock: (iso) => iso }],
    ...extra,
  });

  it("leaves out now and each pool's clock, and writes Maps and Sets out", () => {
    expect(inputKey(input({ now: "2026-11-03T12:00:09.000Z" }))).toBe(inputKey(input()));
    expect(inputKey(input({ pools: [{ id: "pool", name: "Pool", members: [], clock: () => "later" }] }))).toBe(inputKey(input()));
    expect(inputKey(input({ weights: new Map([["client", 2]]) }))).not.toBe(inputKey(input()));
    expect(inputKey(input({ slots: 4 }))).not.toBe(inputKey(input()));
  });

  it("refuses a function anywhere else", () => {
    const products = [{ productId: "p", clientId: "c", rows: [], upkeep: [], incidents: [], elsewhere: [], open: new Set<string>(), asks: new Set<string>(), pace: { perDay: null }, averages: { line: () => 1 } }] as unknown as CellInput["products"];
    expect(() => inputKey(input({ products }))).toThrow(/a function at input\.products\[0\]\.averages\.line/);
  });
});

describe("a cell whose schedule fails (AFK-8864)", () => {
  /** Three products at a pace, each with an epic placed, so each has a run-out: `failing` and `beside` share the local cell, and `elsewhere` is in one of its own. */
  async function cells() {
    await clearOrders();
    apart.clear();
    // No cell is failing yet, whatever an earlier test left.
    (globalThis as unknown as { __afkScheduleFailingCellsV1?: Set<string> }).__afkScheduleFailingCellsV1?.clear();
    const made = [];
    for (const name of ["failing", "beside", "elsewhere"]) {
      const p = await createProduct(`Cell alone ${name} ${Math.random()}`);
      await setPace(p.id, 20);
      const todos = [];
      const epic = await createEpic({ productId: p.id, title: "A deliverable" });
      for (let i = 0; i < 3; i++) todos.push(await createTodo(p.id, `work ${i}`, BY_HUMAN));
      for (const t of todos) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
      made.push({ p, todos });
    }
    for (const { todos } of made) await queue(todos.map((t) => t.id));
    const [failing, beside, elsewhere] = made;
    apart.add(elsewhere.p.id);
    return { failing, beside, elsewhere };
  }

  /** The orders as read, but with `productId`'s averages unread, as `readPaces` settles a failed read. */
  function unreadAverages(orders: Orders, productId: string, failure: Error): Orders {
    const pace = orders.paces.get(productId)!;
    return { ...orders, paces: new Map(orders.paces).set(productId, { ...pace, averages: null, averagesFailed: failure }) };
  }

  it("fails its own cell's products alone, and every other cell's read whole", async () => {
    const { failing, beside, elsewhere } = await cells();
    const failure = new Error("the averages read timed out");
    const orders = unreadAverages(await readOrders(), failing.p.id, failure);
    const now = orders.at;

    const schedules = await cellSchedules(orders, now);
    // The other cell's product keeps its dates and its run-out.
    const whole = scheduleOf(schedules, elsewhere.p.id)!;
    expect(whole.projection.todos[elsewhere.todos[0].ref]?.startsAt).toBeTruthy();
    expect((await runOutOf(orders.byProduct.get(elsewhere.p.id)!, orders, now)).at).toBeTruthy();

    // The failing cell's products read as can't be read, never as nothing scheduled.
    const read = projectOrder(orders.byProduct.get(beside.p.id)!, orders, now);
    await expect(read).rejects.toBeInstanceOf(CellScheduleUnread);
    await expect(read).rejects.toMatchObject({ cause: failure, scheduleUnread: true });
    expect(() => scheduleOf(schedules, failing.p.id)).toThrow(CellScheduleUnread);
    expect(schedules.has(beside.p.id)).toBe(false);
    // The ready sweep's run-out reads null for either, as its catch leaves it.
    await expect(runOutOf(orders.byProduct.get(beside.p.id)!, orders, now)).rejects.toBeInstanceOf(CellScheduleUnread);
  });

  it("puts Up next on its unread path where a card of the failing cell would show", async () => {
    const { failing } = await cells();
    const orders = unreadAverages(await readOrders(), failing.p.id, new Error("the averages read timed out"));
    await expect(upNextOf(orders, [], orders.at)).rejects.toMatchObject({ scheduleUnread: true });
  });

  it("is one record of failed cells for every copy of the module, and each copy logs a cell once each way (2.15)", async () => {
    const { failing, beside } = await cells();
    const failure = new Error("the averages read timed out");
    const read = await readOrders();
    const failed = () => unreadAverages(read, failing.p.id, failure);
    const lines: string[] = [];
    const take = (chunk: unknown) => (lines.push(String(chunk)), true);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(take);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(take);
    try {
      vi.resetModules();
      const one = { horizon: await import("./order-horizon"), failed: await import("./schedule-failed") };
      vi.resetModules();
      const two = { horizon: await import("./order-horizon"), failed: await import("./schedule-failed") };
      expect(one.horizon).not.toBe(two.horizon);
      expect(one.failed).not.toBe(two.failed);
      const said = (words: string) => lines.filter((l) => l.includes(words)).length;

      // One copy works the schedule out; the other's scheduleOf reads its failure.
      const schedules = await one.horizon.cellSchedules(failed(), read.at);
      expect(() => two.failed.scheduleOf(schedules, beside.p.id)).toThrow(expect.objectContaining({ scheduleUnread: true, cause: failure }));
      expect(said("schedule couldn't be read")).toBe(1);
      // The other copy finds the cell already failing, and says nothing again.
      await two.horizon.cellSchedules(failed(), read.at);
      expect(said("schedule couldn't be read")).toBe(1);

      // Read again whole by one copy, it is said once; the other finds it already reading.
      await one.horizon.cellSchedules({ ...read }, read.at);
      await two.horizon.cellSchedules({ ...read }, read.at);
      expect(said("schedule reads again")).toBe(1);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("keeps a tried pace's run out of what is said of a cell", async () => {
    const { failing, beside } = await cells();
    const read = await readOrders();
    const failed = unreadAverages(read, failing.p.id, new Error("the averages read timed out"));
    const lines: string[] = [];
    const take = (chunk: unknown) => (lines.push(String(chunk)), true);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(take);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(take);
    try {
      await cellSchedules(failed, read.at);
      // A what-if with the averages read whole doesn't say the cell reads again.
      await cellSchedules({ ...read }, read.at, { productId: beside.p.id, perDay: 40 });
      expect(lines.filter((l) => l.includes("schedule reads again"))).toEqual([]);
      await cellSchedules({ ...read }, read.at);
      expect(lines.filter((l) => l.includes("schedule reads again"))).toHaveLength(1);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});
