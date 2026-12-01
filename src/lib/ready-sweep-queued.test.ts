import { beforeEach, describe, expect, it } from "vitest";
import { createProduct, getTodo, listDueRests, recordStartFailure, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, localCell, resumeCell, setLocalCeiling } from "./capacity";
import { queuedReasonFor, queuedReasons, sweep, type SweepWorld } from "./ready-sweep";

/**
 * A queued Do's card names the hold the sweep stops its revive at
 * (AFK-1111), the two holds `queuedReason` once missed included: room in
 * its cell on a hub (AFK-639), and adoption settling after a restart
 * (AFK-705). Each is held by the sweep and said on the card, and once it
 * lifts the Do revives.
 */
function world() {
  const live: { id: string; status: SessionStatus }[] = [];
  const revived: string[] = [];
  const room = { free: false };
  const adoption = { settled: false };
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    startDo: async () => {},
    reviveRest: async (todoId) => {
      await setTodoRest(BY_PLATFORM, todoId, null);
      const row = await createSession("todo", todoId, "Do", "do");
      live.push({ id: row.id, status: "running" });
      revived.push((await getTodo(todoId))!.ref);
      return null;
    },
  };
  return { w, live, revived, room, adoption };
}

async function resting() {
  const product = await createProduct(`Queued ${Math.random()}`);
  const todo = await createTodo(product.id, "resting", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await setTodoRest(BY_PLATFORM, todo.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
  return todo;
}

beforeEach(async () => {
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  await setLocalCeiling(4);
  await resumeCell(LOCAL_CELL_ID);
});

describe("a queued Do's card names what holds it (AFK-1111)", () => {
  it("says it waits for room in its cell, and revives once there is room", async () => {
    const todo = await resting();
    const { w, revived, room } = world();
    w.roomForDo = async () => room.free;

    await sweep(w);
    expect(revived).toEqual([]);
    expect(await queuedReasonFor(todo, w)).toBe(`${(await localCell())!.name} has no room for another Do yet`);

    room.free = true;
    expect(await queuedReasonFor(todo, w)).toBe("resuming now");
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
  });

  it("says it waits for afk to finish reconnecting after a restart, and revives once it has", async () => {
    const todo = await resting();
    const { w, revived, adoption } = world();
    w.adoptionSettled = () => adoption.settled;

    await sweep(w);
    expect(revived).toEqual([]);
    expect(await queuedReasonFor(todo, w)).toBe("afk has just restarted and is still reconnecting to its running sessions");

    adoption.settled = true;
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
  });

  it("says a ceiling of 0 as a hold of its own", async () => {
    const todo = await resting();
    const { w, revived } = world();
    await setLocalCeiling(0);

    await sweep(w);
    expect(revived).toEqual([]);
    expect(await queuedReasonFor(todo, w)).toBe(`nothing can start on ${(await localCell())!.name}: its ceiling is 0`);
  });
});

/**
 * What the sweep passes a due card over for before it asks admission
 * (AFK-4059) is on the card too, rather than "resuming now": another of its
 * sessions still live, and the backoff after a revive that didn't come up.
 */
describe("a queued Do's card names what the sweep passes it over for (AFK-4059)", () => {
  it("says another of its sessions is still live, and revives once it has gone", async () => {
    const todo = await resting();
    const { w, live, revived } = world();
    const other = await createSession("todo", todo.id, "Do", "do");
    live.push({ id: other.id, status: "idle" });
    // Its wait is offered to the live one (AFK-4483), which a Do on its way out leaves standing.
    const offered: string[] = [];
    w.reviveRest = async (id) => {
      offered.push(id);
      return null;
    };

    await sweep(w);
    expect(offered).toEqual([todo.id]);
    expect(revived).toEqual([]);
    expect(await queuedReasonFor(todo, w)).toBe("the last session is still ending");

    live.splice(0);
    expect(await queuedReasonFor(todo, w)).toBe("resuming now");
  });

  it("says a failed revive's backoff, with why and when it is tried again", async () => {
    const todo = await resting();
    const { w, revived } = world();
    await recordStartFailure(todo.id, "didn't start · no room came free in the cell in 6 h");
    const failed = (await getTodo(todo.id))!;

    await sweep(w);
    expect(revived).toEqual([]);
    // Read at a failure at local noon (AFK-4173), so the next try is the same day and reads as its hour, whatever the wall clock says.
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const reason = await queuedReasons(w, noon.getTime())({ ...failed, startFailedAt: noon.toISOString() });
    expect(reason).toBe("the last start didn't come up (no room came free in the cell in 6 h), and it is tried again at 12:01");
  });
});

/**
 * A due Do that a lost runner's revive is bringing back (AFK-9330) is not
 * revived by the sweep: the lost revive tells it what it is owed after the
 * words of the loss. Its stamp stands, so the sweep revives it once that
 * revive ends without waking it.
 */
describe("a due Do whose lost runner's revive is pending (AFK-9330)", () => {
  it("is held while the revive is pending, its stamp kept, and revived once it ends", async () => {
    const todo = await resting();
    const { w, revived } = world();
    const reviving = { now: true };
    w.revivingDo = async (id) => id === todo.id && reviving.now;

    await sweep(w);
    expect(revived).toEqual([]);
    expect((await listDueRests("9999-12-31T00:00:00.000Z")).map((t) => t.id)).toContain(todo.id);

    reviving.now = false;
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
  });
});

/**
 * A bare due stamp the revive found nothing owed under (AFK-9548): nothing
 * came up, so the sweep counts no revive, gives back the room it promised,
 * and demotes nothing.
 */
describe("a due Do whose stamp had nothing owed under it (AFK-9548)", () => {
  it("is no revive: its room goes back and its card keeps no missed line", async () => {
    const todo = await resting();
    const { w } = world();
    const promised: string[] = [];
    const released: string[] = [];
    w.promiseRoom = async (t) => void promised.push(t.id);
    w.releaseRoom = async (t) => void released.push(t.id);
    w.reviveRest = async (id) => {
      await setTodoRest(BY_PLATFORM, id, null);
      return { nothingOwed: true };
    };

    expect(await sweep(w)).not.toContain(todo.id);
    expect(promised).toEqual([todo.id]);
    expect(released).toEqual([todo.id]);
    expect((await getTodo(todo.id))!.restWhy).toBeNull();
  });
});
