import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createProduct, getTodo, listDueRests, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { setCellPause } from "@/lib/store/bound/cells";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { queue } from "./order-testing";
import { preparedBoard } from "./store/prepared-state";
import { LOCAL_CELL_ID, localCell, pauseCell, pausedRestLine, resumeCell, resumedRestLine, retellResumedRests, setLocalCeiling, type PauseActs } from "./capacity";
import { sweep, type SweepWorld } from "./ready-sweep";

/**
 * A Do its cell's pause rested, once the cell resumes (AFK-14619): its
 * rest says the cell has resumed while it waits for room, rather than that
 * the cell is paused, and it is still revived first. A pause that holds
 * revives again says so again.
 */

const AT = "2026-12-21T09:00:00.000Z";
const noActs: PauseActs = { liveDosIn: async () => [], restAfterTurn: async () => {}, restNow: async () => {} };

/** The sweep's world: a start or a revive puts a running Do in `live`, as `startTodoSession` does without a CLI. */
function world() {
  const live: { id: string; status: SessionStatus }[] = [];
  const started: string[] = [];
  const revived: string[] = [];
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      live.push({ id: (await createSession("todo", todoId, "Do", "do")).id, status: "running" });
      started.push((await getTodo(todoId))!.ref);
    },
    reviveRest: async (todoId) => {
      await setTodoRest(BY_PLATFORM, todoId, null);
      live.push({ id: (await createSession("todo", todoId, "Do", "do")).id, status: "running" });
      revived.push((await getTodo(todoId))!.ref);
      return null;
    },
  };
  return { w, live, started, revived };
}

async function cellName(): Promise<string> {
  return (await localCell())!.name;
}

/** A todo on Activity whose Do rests on `why`, as a pause's `restPaused` leaves it. */
async function rested(why: string) {
  const product = await createProduct(`Resumed rest ${Math.random()}`);
  const todo = await createTodo(product.id, "resting", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await setTodoRest(BY_PLATFORM, todo.id, { at: AT, why, for: "blocked" });
  return { product, todo };
}

const lineOf = async (id: string) => (await getTodo(id))!.restWhy;

let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedBoard();
});
beforeEach(async () => {
  await restore();
  await setLocalCeiling(4);
});

describe("a Do a pause rested, once its cell resumes (AFK-14619)", () => {
  it("says the cell has resumed while the cell is full, and is revived ahead of new work once room frees", async () => {
    await setLocalCeiling(1);
    const name = await cellName();
    await pauseCell(LOCAL_CELL_ID, "turn", null, noActs);
    const { todo, product } = await rested(pausedRestLine(name));
    const fresh = await createTodo(product.id, "new work", BY_HUMAN);
    await queue([fresh.id]);
    const { w, live, started, revived } = world();
    // Another Do takes the cell's one slot.
    const other = await createTodo(product.id, "running", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, other.id, true);
    live.push({ id: (await createSession("todo", other.id, "Do", "do")).id, status: "running" });

    // While the pause holds, the line says so.
    await sweep(w);
    expect(revived).toEqual([]);
    expect(await lineOf(todo.id)).toBe(`${name} is paused`);

    await resumeCell(LOCAL_CELL_ID);
    expect(await getTodo(todo.id)).toMatchObject({ restWhy: `${name} has resumed. It's revived when there's room.`, restAt: AT, restFor: "blocked" });
    // Full: nothing comes back, and the line stands, still due.
    await sweep(w);
    expect([...revived, ...started]).toEqual([]);
    expect(await lineOf(todo.id)).toBe(resumedRestLine(name));
    expect((await listDueRests(new Date().toISOString())).map((t) => t.id)).toContain(todo.id);

    // Room frees: the rested Do comes back, and the new work waits behind it.
    live[0].status = "ended";
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
    expect(started).toEqual([]);
  });

  it("retells only that cell's exact line, keeping every other rest as it was", async () => {
    const name = await cellName();
    await pauseCell(LOCAL_CELL_ID, "now", null, noActs);
    const mine = await rested(pausedRestLine(name));
    const elsewhere = await rested(pausedRestLine(`${name} 2`));
    const own = await rested(`waiting until ${name} is paused`);
    await resumeCell(LOCAL_CELL_ID);
    expect(await lineOf(mine.todo.id)).toBe(resumedRestLine(name));
    expect(await lineOf(elsewhere.todo.id)).toBe(`${name} 2 is paused`);
    expect(await lineOf(own.todo.id)).toBe(`waiting until ${name} is paused`);
  });

  it("says the pause again when one that holds revives comes back, and not for one at todos", async () => {
    const name = await cellName();
    await pauseCell(LOCAL_CELL_ID, "turn", null, noActs);
    const { todo } = await rested(pausedRestLine(name));
    await resumeCell(LOCAL_CELL_ID);
    await pauseCell(LOCAL_CELL_ID, "todos", null, noActs);
    expect(await lineOf(todo.id)).toBe(resumedRestLine(name));
    await pauseCell(LOCAL_CELL_ID, "now", null, noActs);
    expect(await getTodo(todo.id)).toMatchObject({ restWhy: pausedRestLine(name), restAt: AT, restFor: "blocked" });
  });

  it("leaves the pause's line where a pause that holds is written before the resume's retelling reads it", async () => {
    const name = await cellName();
    await pauseCell(LOCAL_CELL_ID, "turn", null, noActs);
    const { todo } = await rested(pausedRestLine(name));
    // Resume's write, then a pause's, then resume's retelling.
    await setCellPause(LOCAL_CELL_ID, null, null);
    await setCellPause(LOCAL_CELL_ID, "turn", null);
    await retellResumedRests({ id: LOCAL_CELL_ID, name });
    expect(await lineOf(todo.id)).toBe(pausedRestLine(name));
    await resumeCell(LOCAL_CELL_ID);
    expect(await lineOf(todo.id)).toBe(resumedRestLine(name));
  });
});
