import { beforeEach, describe, expect, it } from "vitest";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createProduct, getTodo, listDueRests, setTodoOnActivity, setTodoRest, updateProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, localCell, resumeCell, setLocalCeiling } from "./capacity";
import { admit, neverHoldsDo, released, reportSessions, roomForDo, SESSION_SIZES, sizeFor, warmPoolFor } from "./cells/sessions";
import { clearOrders, queue } from "./order-testing";
import { sweep, type SweepWorld } from "./ready-sweep";

/**
 * A Do no node of its cell can hold (AFK-2509), against a cell that reports
 * its pools: the sweep reads `roomForDo` and `neverHoldsDo` as a hub does,
 * from the cell's report, and fails such a Do on its first tick rather than
 * holding it for room that never comes. AFK-1400's fixture cell had 4 GiB
 * nodes, under a Do's size. A cell that reports no pools (AFK-2854) is read by
 * its memory instead, as the Fixture cell is: a Do past it is failed the same
 * way.
 */
const GiB = 1024 ** 3;

function world() {
  const live: { id: string; status: SessionStatus }[] = [];
  const started: string[] = [];
  const revived: string[] = [];
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    roomForDo,
    neverHoldsDo,
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      const row = await createSession("todo", todoId, "Do", "do");
      live.push({ id: row.id, status: "running" });
      started.push((await getTodo(todoId))!.ref);
    },
    reviveRest: async (todoId) => {
      await setTodoRest(BY_PLATFORM, todoId, null);
      revived.push((await getTodo(todoId))!.ref);
      return null;
    },
  };
  return { w, started, revived };
}

/** The cell's pools as its agent reports them: up to `most` burst nodes of this size, and no steady pool. */
function report(nodeGiB: number, most = 1) {
  reportSessions(LOCAL_CELL_ID, {
    budget: { memoryBytes: 0, reserveBytes: 0, pools: { burst: { nodeBytes: nodeGiB * GiB, mostNodes: most, nodes: [] } } },
    server: "",
    sandboxes: [],
  });
}

/** A cell that reports no pools, only this memory, as the Fixture cell's values give it. */
function budgetOnly(memoryGiB: number, reserveGiB = 0) {
  reportSessions(LOCAL_CELL_ID, { budget: { memoryBytes: memoryGiB * GiB, reserveBytes: reserveGiB * GiB }, server: "", sandboxes: [] });
}

async function inCell(title: string) {
  const client = await createClient(`Cell ${Math.random()}`);
  await updateClient(client.id, { cellId: LOCAL_CELL_ID });
  const product = await createProduct(`Cell ${Math.random()}`);
  await updateProduct(product.id, { clientId: client.id });
  return { product, todo: await createTodo(product.id, title, BY_HUMAN) };
}

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  await setLocalCeiling(4);
  await resumeCell(LOCAL_CELL_ID);
});

describe("a Do no node of its cell can hold (AFK-2509)", () => {
  it("starts a Do bigger than its pool's node, its request clamped at the node (AFK-10860)", async () => {
    expect(SESSION_SIZES.do.memoryBytes).toBeGreaterThan(4 * GiB);
    report(4);
    const { todo } = await inCell("clamped");
    await queue([todo.id]);
    const { w, started } = world();
    expect(await sweep(w)).toEqual([todo.id]);
    expect(started).toEqual([todo.ref]);
  });

  it("fails a fresh start and demotes a due rest on the first tick, with the cell's line, where its pool may have no node", async () => {
    expect(SESSION_SIZES.do.memoryBytes).toBeGreaterThan(4 * GiB);
    report(4, 0);
    const name = (await localCell())!.name;
    const line = `a do session needs ${Math.round(SESSION_SIZES.do.memoryBytes / 1024 ** 2)} MiB, more than a node of ${name}'s pool holds (4096 MiB)`;
    const { todo: fresh } = await inCell("fresh");
    await queue([fresh.id]);
    const { todo: rest } = await inCell("resting");
    await setTodoOnActivity(BY_PLATFORM, rest.id, true);
    await setTodoRest(BY_PLATFORM, rest.id, { at: "2026-01-01T00:00:00.000Z", why: "the deploy", for: "blocked" });
    const { w, started, revived } = world();

    expect(await sweep(w)).toEqual([]);
    expect([started, revived]).toEqual([[], []]);
    expect((await getTodo(fresh.id))!.startFailedWhy).toBe(`didn't start · ${line}`);
    const after = (await getTodo(rest.id))!;
    expect(after.restAt).toBeNull();
    expect(after.restWhy!.endsWith(` · ${line}`)).toBe(true);
  });

  it("starts a Do once a node can hold it", async () => {
    report(16);
    const { todo } = await inCell("fits");
    await queue([todo.id]);
    const { w, started } = world();

    expect(await sweep(w)).toEqual([todo.id]);
    expect(started).toEqual([todo.ref]);
    expect((await getTodo(todo.id))!.startFailedAt).toBeNull();
  });
});

describe("a Do its pool-less cell's memory can never hold (AFK-2854)", () => {
  it("starts a Do bigger than the cell's whole memory, its request clamped at it (AFK-10860)", async () => {
    expect(SESSION_SIZES.do.memoryBytes).toBeGreaterThan(4 * GiB);
    budgetOnly(4);
    const { todo } = await inCell("clamped");
    await queue([todo.id]);
    const { w, started } = world();
    expect(await sweep(w)).toEqual([todo.id]);
    expect(started).toEqual([todo.ref]);
  });

  it("fails a fresh start and demotes a due rest on the first tick, with the cell's line, where the reserve leaves a Do nothing", async () => {
    expect(SESSION_SIZES.do.memoryBytes).toBeGreaterThan(4 * GiB);
    budgetOnly(4, 4);
    const name = (await localCell())!.name;
    const line = `a do session needs ${Math.round(SESSION_SIZES.do.memoryBytes / 1024 ** 2)} MiB, more than ${name}'s whole memory (4096 MiB)`;
    const { todo: fresh } = await inCell("fresh");
    await queue([fresh.id]);
    const { todo: rest } = await inCell("resting");
    await setTodoOnActivity(BY_PLATFORM, rest.id, true);
    await setTodoRest(BY_PLATFORM, rest.id, { at: "2026-01-01T00:00:00.000Z", why: "the deploy", for: "blocked" });
    const { w, started, revived } = world();

    expect(await sweep(w)).toEqual([]);
    expect([started, revived]).toEqual([[], []]);
    expect((await getTodo(fresh.id))!.startFailedWhy).toBe(`didn't start · ${line}`);
    const after = (await getTodo(rest.id))!;
    expect(after.restAt).toBeNull();
    expect(after.restWhy!.endsWith(` · ${line}`)).toBe(true);
  });

  it("still admits a conversation that fits there", async () => {
    budgetOnly(6);
    const name = (await localCell())!.name;
    const placement = { sessionId: "talk-1", cellId: LOCAL_CELL_ID, cellName: name, clientId: "c", clientSlug: "c", productId: "p", productSlug: "afk", job: "explore" as const, size: sizeFor("explore", "afk"), warm: warmPoolFor("explore", "afk") };
    try {
      await expect(admit(placement, undefined, 1_000)).resolves.toBe("cold");
    } finally {
      released("talk-1");
    }
  });

  it("starts a Do once the cell's memory holds it", async () => {
    budgetOnly(16);
    const { todo } = await inCell("fits");
    await queue([todo.id]);
    const { w, started } = world();

    expect(await sweep(w)).toEqual([todo.id]);
    expect(started).toEqual([todo.ref]);
    expect((await getTodo(todo.id))!.startFailedAt).toBeNull();
  });
});
