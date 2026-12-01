import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Todo, TodoWait } from "../domain/todos";
import { aheadOf, callAheadOf, clearLines, joinLine, KEEP_PLACE_MS, leaveLine, MET_COUNTS_MS, placeOf } from "./room-line";

const world = vi.hoisted(() => ({ cellId: "cell-1" as string | null }));
vi.mock("../store/bound/products", () => ({
  getProduct: async () => ({ id: "p-afk", clientId: "c1" }),
  listOpenOnActivity: async () => [],
}));
vi.mock("../store/bound/cells", () => ({ getCell: async () => null }));
vi.mock("./place", () => ({ placeOfClientNow: async () => (world.cellId ? { kind: "cell", cellId: world.cellId } : { kind: "none", why: "" }) }));
vi.mock("./pool-room", () => ({ poolFreeNow: async () => 0 }));
vi.mock("./cell-budget", () => ({ cellBudgetRoom: async () => ({ free: 0, why: "" }) }));

const { roomWaitFor, roomWaitMet } = await import("./room-wait");

/**
 * A Do parked on its turn for room in its cell (AFK-5080): the place a
 * refused call kept is written as its wait, kept while it is parked, and
 * met once the room fits it and every need ahead of it.
 */

type RoomWait = Extract<TodoWait, { kind: "room" }>;
const T0 = Date.parse("2026-11-16T15:00:00Z");

function parkedTodo(id: string, wait: RoomWait): Todo {
  return { id, productId: "p-afk", waitOn: wait, waitMetAt: null } as unknown as Todo;
}

beforeEach(() => {
  clearLines();
  world.cellId = "cell-1";
});

describe("a Do's turn for room in its cell (AFK-5080)", () => {
  it("writes the place a refused call kept, and refuses one that holds none", async () => {
    await expect(roomWaitFor("p-afk", "s1", T0)).rejects.toThrow(/you hold no place in a line for room/);
    joinLine("cell-1", "session:s1", 5, T0);
    leaveLine("cell-1", "session:s1", false, T0 + 60_000);
    expect(await roomWaitFor("p-afk", "s1", T0 + 120_000)).toEqual({ kind: "room", cellId: "cell-1", holder: "session:s1", since: "2026-11-16T15:00:00.000Z", need: 5 });
    world.cellId = null;
    await expect(roomWaitFor("p-afk", "s1", T0 + 120_000)).rejects.toThrow(/you hold no place/);
  });

  it("keeps a parked Do's place past the refused call's while, ahead of a later ask, and meets it once the room fits it and everyone ahead", async () => {
    const a: RoomWait = { kind: "room", cellId: "cell-1", holder: "session:a", since: new Date(T0).toISOString(), need: 5 };
    const b: RoomWait = { kind: "room", cellId: "cell-1", holder: "session:b", since: new Date(T0 + 60_000).toISOString(), need: 5 };
    const todos = [parkedTodo("t-a", a), parkedTodo("t-b", b)];
    let free = 0;
    const reach = { parked: async () => todos, cellOf: async () => "cell-1", fits: async (_c: string, _t: unknown, w: RoomWait, ahead: { need: number }) => free >= w.need + ahead.need };
    // Long past the 30 minutes a refused call keeps, and lost to a restart: the sweep puts both back, a first.
    const later = T0 + 3 * KEEP_PLACE_MS;
    expect(await roomWaitMet(b, todos[1], reach, later)).toBe(false);
    expect(placeOf("cell-1", "session:a", later)).toEqual({ need: 5, since: T0 });
    joinLine("cell-1", "session:c", 5, later);
    expect(aheadOf("cell-1", "session:c", later)).toMatchObject({ places: 2, need: 10 });
    // Room for one: a's turn, not b's.
    free = 5;
    expect(await roomWaitMet(a, todos[0], reach, later + 60_000)).toBe(true);
    expect(await roomWaitMet(b, todos[1], reach, later + 60_000)).toBe(false);
    // Revived, a has its while to call again at its place.
    expect(placeOf("cell-1", "session:a", later + 60_000 + KEEP_PLACE_MS - 1)).toEqual({ need: 5, since: T0 });
    free = 10;
    expect(await roomWaitMet(b, todos[1], reach, later + 120_000)).toBe(true);
  });

  it("has a met place give way to a call behind it that fits, and a met Do refused on its return revived at the next fit (AFK-10768)", async () => {
    const a: RoomWait = { kind: "room", cellId: "cell-1", holder: "session:a", since: new Date(T0).toISOString(), need: 5 };
    const todos = [parkedTodo("t-a", a)];
    let free = 0;
    const reach = { parked: async () => todos.filter((t) => !t.waitMetAt), cellOf: async () => "cell-1", fits: async (_c: string, _t: unknown, w: RoomWait, ahead: { need: number }) => free >= w.need + ahead.need };
    expect(await roomWaitMet(a, todos[0], reach, T0 + 60_000)).toBe(false);
    // Parked unmet, a holds the room against a call behind it.
    joinLine("cell-1", "session:c", 3, T0 + 90_000);
    free = 3;
    expect(callAheadOf("cell-1", "session:c", T0 + 90_000)).toMatchObject({ places: 1, need: 5 });
    // The room fits a: met, and while its revived pod starts, c's call fits the room on its own and is let in.
    free = 5;
    expect(await roomWaitMet(a, todos[0], reach, T0 + 120_000)).toBe(true);
    (todos[0] as { waitMetAt: string | null }).waitMetAt = new Date(T0 + 120_000).toISOString();
    expect(callAheadOf("cell-1", "session:c", T0 + 150_000)).toMatchObject({ places: 0, need: 0 });
    leaveLine("cell-1", "session:c", true, T0 + 150_000);
    free = 2;
    // a's call is refused on its return: still first in line, and parked again it is met once the room fits.
    joinLine("cell-1", "session:a", 5, T0 + 600_000);
    leaveLine("cell-1", "session:a", false, T0 + 660_000);
    joinLine("cell-1", "session:d", 3, T0 + 660_000);
    expect(aheadOf("cell-1", "session:a", T0 + 660_000)).toMatchObject({ places: 0 });
    const again = parkedTodo("t-a", await roomWaitFor("p-afk", "a", T0 + 700_000));
    expect(again.waitOn).toMatchObject({ since: new Date(T0).toISOString() });
    todos[0] = again;
    expect(await roomWaitMet(again.waitOn as RoomWait, again, reach, T0 + 720_000)).toBe(false);
    expect(callAheadOf("cell-1", "session:d", T0 + 720_000)).toMatchObject({ places: 1, need: 5 });
    free = 5;
    expect(await roomWaitMet(again.waitOn as RoomWait, again, reach, T0 + 780_000)).toBe(true);
  });

  it("meets a parked Do behind a holder met on an earlier tick where the free room fits it alone, never two with one room in a tick (AFK-11645)", async () => {
    const a: RoomWait = { kind: "room", cellId: "cell-1", holder: "session:a", since: new Date(T0).toISOString(), need: 5 };
    const b: RoomWait = { kind: "room", cellId: "cell-1", holder: "session:b", since: new Date(T0 + 60_000).toISOString(), need: 3 };
    const todos = [parkedTodo("t-a", a), parkedTodo("t-b", b)];
    let free = 5;
    const reach = { parked: async () => todos.filter((t) => !t.waitMetAt), cellOf: async () => "cell-1", fits: async (_c: string, _t: unknown, w: RoomWait, ahead: { need: number }) => free >= w.need + ahead.need };
    // One tick: the room fits a, and b behind it waits rather than take the same room.
    expect(await roomWaitMet(a, todos[0], reach, T0 + 120_000)).toBe(true);
    (todos[0] as { waitMetAt: string | null }).waitMetAt = new Date(T0 + 120_000).toISOString();
    expect(await roomWaitMet(b, todos[1], reach, T0 + 121_000)).toBe(false);
    // The next tick, a's revived pod has yet to call and the room has shrunk to fit b alone: b is met.
    free = 3;
    expect(await roomWaitMet(b, todos[1], reach, T0 + 120_000 + MET_COUNTS_MS + 30_000)).toBe(true);
  });

  it("holds a parked Do behind a holder met on the same tick however long the holder's read took (AFK-11645)", async () => {
    const a: RoomWait = { kind: "room", cellId: "cell-1", holder: "session:a", since: new Date(T0).toISOString(), need: 5 };
    const b: RoomWait = { kind: "room", cellId: "cell-1", holder: "session:b", since: new Date(T0 + 60_000).toISOString(), need: 3 };
    const todos = [parkedTodo("t-a", a), parkedTodo("t-b", b)];
    const tick = T0 + 120_000;
    // a's read of the cell takes 31 s of wall time; b is judged after it, at the tick's own now.
    const reach = { parked: async () => todos.filter((t) => !t.waitMetAt), cellOf: async () => "cell-1", fits: async (_c: string, _t: unknown, w: RoomWait, ahead: { need: number }) => 5 >= w.need + ahead.need };
    vi.useFakeTimers({ now: tick });
    try {
      expect(await roomWaitMet(a, todos[0], reach, tick)).toBe(true);
      vi.setSystemTime(tick + 31_000);
      (todos[0] as { waitMetAt: string | null }).waitMetAt = new Date(tick + 31_000).toISOString();
      expect(await roomWaitMet(b, todos[1], reach, tick)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is met where its product's environments no longer run in that cell, or the cell can't be judged", async () => {
    const a: RoomWait = { kind: "room", cellId: "cell-1", holder: "session:a", since: new Date(T0).toISOString(), need: 5 };
    const todo = parkedTodo("t-a", a);
    expect(await roomWaitMet(a, todo, { parked: async () => [todo], cellOf: async () => "cell-2", fits: async () => false }, T0)).toBe(true);
    expect(await roomWaitMet(a, todo, { parked: async () => [todo], cellOf: async () => "cell-1", fits: async () => null }, T0)).toBe(true);
  });
});
