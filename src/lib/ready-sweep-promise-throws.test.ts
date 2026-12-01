import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, listDueRests, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, resumeCell, setLocalCeiling } from "./capacity";
import { log } from "./log";
import { clearOrders, queue } from "./order-testing";
import { sweep, type SweepWorld } from "./ready-sweep";

/**
 * A promise of room that throws (AFK-4173), as `promiseDoRoom` does when
 * the store fails, is that todo's failed start or revive: logged against
 * it, its room released, while the rest of the tick goes on.
 */
function world(throwsFor: Set<string>) {
  const started: string[] = [];
  const revived: string[] = [];
  const released: string[] = [];
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => [],
    promiseRoom: async (todo) => {
      if (throwsFor.has(todo.id)) throw new Error("the store is down");
    },
    releaseRoom: async (todo) => void released.push(todo.id),
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      started.push((await getTodo(todoId))!.title);
    },
    reviveRest: async (todoId) => {
      await setTodoRest(BY_PLATFORM, todoId, null);
      revived.push((await getTodo(todoId))!.title);
      return null;
    },
  };
  return { w, started, revived, released };
}

async function resting(productId: string, title: string) {
  const todo = await createTodo(productId, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await setTodoRest(BY_PLATFORM, todo.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
  return todo;
}

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  await setLocalCeiling(8);
  await resumeCell(LOCAL_CELL_ID);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a promise of room that throws (AFK-4173)", () => {
  it("is logged as that todo's failed start, and the tick starts the next", async () => {
    const product = await createProduct(`Promise ${Math.random()}`);
    const first = await createTodo(product.id, "promise throws", BY_HUMAN);
    const second = await createTodo(product.id, "starts anyway", BY_HUMAN);
    await queue([first.id, second.id]);
    const error = vi.spyOn(log, "error");
    const { w, started, released } = world(new Set([first.id]));

    await sweep(w);
    expect(started).toEqual(["starts anyway"]);
    expect(released).toEqual([first.id]);
    expect(error).toHaveBeenCalledWith("ready-sweep", `the ready sweep could not start ${first.ref}`, expect.objectContaining({ message: "the store is down" }));
  });

  it("is logged as that todo's failed revive, which is parked with the reason, and the tick revives the next", async () => {
    const product = await createProduct(`Promise ${Math.random()}`);
    const first = await resting(product.id, "promise throws");
    await resting(product.id, "revives anyway");
    const error = vi.spyOn(log, "error");
    const { w, revived, released } = world(new Set([first.id]));

    await sweep(w);
    expect(revived).toEqual(["revives anyway"]);
    expect(released).toEqual([first.id]);
    expect(error).toHaveBeenCalledWith("ready-sweep", `the ready sweep could not revive ${first.ref}: the store is down`);
    const parked = (await getTodo(first.id))!;
    expect(parked.restAt).toBeNull();
    expect(parked.restWhy).toMatch(/· the store is down$/);
  });
});
