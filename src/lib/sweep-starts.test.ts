import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getTodo, setTodoOnActivity } from "@/lib/store/bound/products";
import { placeRow, setMilestone, setUpkeepPosition, setUpkeepShare } from "@/lib/store/bound/roadmap";
import { createSession, recordStartLane } from "@/lib/store/bound/sessions";
import { sweepStartsBetween } from "@/lib/store/bound/sweep-starts";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type SessionStatus } from "./domain/sessions";
import { BY_HUMAN, type ListedTodo, BY_PLATFORM } from "./domain/todos";
import { setLocalCeiling } from "./capacity";
import { epicKey, milestoneKey } from "./order";
import { laneAtStart, readOrders } from "./order-read";
import { sweep, type SweepWorld } from "./ready-sweep";
import { startsReading } from "./sweep-starts";
import { upNextOf } from "./up-next";
import { preparedBoard } from "./store/prepared-state";

/**
 * The record of the ready sweep's starts (AFK-4458), against a scripted
 * world: a start puts its todo on Activity and writes a Do row with its
 * lane, as `startTodoSession` does, and the suite ends each Do before the
 * next tick, so one slot takes the order's head tick by tick.
 */
function world() {
  const live: { id: string; status: SessionStatus }[] = [];
  const held = new Set<string>();
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      const row = await createSession("todo", todoId, "Do", "do");
      const lane = await laneAtStart((await getTodo(todoId))!);
      if (lane) await recordStartLane(row.id, lane);
      live.push({ id: row.id, status: "running" });
      return row.id;
    },
    reviveRest: async () => null,
    // A hold on one todo alone, as a subscription that doesn't serve its owner is (AFK-1053).
    accountHold: async (todo: ListedTodo) => (held.has(todo.id) ? "its subscription serves another person" : null),
  };
  /** Every live Do ends, freeing the slot. */
  const endAll = () => {
    for (const s of live) s.status = "ended";
  };
  return { w, held, endAll };
}

/** A product with a milestone placed first, needing two todos, an epic below it with one, and two upkeep todos ordered. */
async function day() {
  const product = await createProduct(`Starts ${Math.random()}`);
  const milestone = await createTodo(product.id, "Milestone: shipped", BY_HUMAN);
  await setMilestone(BY_PLATFORM, milestone.id, true);
  const m1 = await createTodo(product.id, "Milestone's first need", BY_HUMAN);
  const m2 = await createTodo(product.id, "Milestone's second need", BY_HUMAN);
  await addTodoNeed(BY_PLATFORM, milestone.id, m1.id);
  await addTodoNeed(BY_PLATFORM, milestone.id, m2.id);
  const epic = await createEpic({ productId: product.id, title: "Checks graph", label: "Checks" });
  const e1 = await createTodo(product.id, "Epic's member", BY_HUMAN);
  await setTodoEpic(BY_PLATFORM, e1.id, epic.id);
  const u1 = await createTodo(product.id, "Upkeep one", BY_HUMAN);
  const u2 = await createTodo(product.id, "Upkeep two", BY_HUMAN);
  await setUpkeepPosition(BY_PLATFORM, u1.id, "end");
  await setUpkeepPosition(BY_PLATFORM, u2.id, "end");
  await placeRow(BY_PLATFORM, product.id, milestoneKey(milestone.id), "end");
  await placeRow(BY_PLATFORM, product.id, epicKey(epic.id), "end");
  return { product, milestone, m1, m2, epic, e1, u1, u2 };
}

const DAY_FROM = "2000-01-01T00:00:00.000Z";
const DAY_TO = "2100-01-01T00:00:00.000Z";

let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedBoard();
});
beforeEach(async () => {
  await restore();
  await setLocalCeiling(1);
});

describe("the record of the sweep's starts (AFK-4458)", () => {
  it("records each start's lane, item, places and the day's turns, and a day's reading finds each one first", async () => {
    const { product, epic, m1, m2, e1, u1 } = await day();
    await setUpkeepShare(product.id, 25);
    const { w, endAll } = world();
    for (let i = 0; i < 5; i++) {
      await sweep(w);
      endAll();
    }
    const starts = await sweepStartsBetween(DAY_FROM, DAY_TO, product.id);
    // The milestone's and the epic's three turns, then upkeep's at a quarter, then what is left.
    expect(starts.map((s) => s.ref)).toEqual([m1.ref, m2.ref, e1.ref, u1.ref, expect.any(String)]);
    const [first, , third, fourth] = starts;
    expect(first).toMatchObject({ lane: "item", item: { kind: "milestone", place: 1 }, place: 1, productPlace: 1, ahead: [], passed: [], first: true, why: null });
    expect(first.sessionId).toEqual(expect.any(String));
    expect(first.upkeep).toEqual({ share: 25, item: 0, upkeep: 0 });
    expect(third).toMatchObject({ lane: "item", item: { kind: "epic", ref: epic.ref, place: 2 }, ahead: [], first: true });
    expect(third.upkeep).toEqual({ share: 25, item: 2, upkeep: 0 });
    expect(fourth).toMatchObject({ lane: "upkeep", item: { kind: "upkeep", place: null }, first: true });

    const reading = startsReading(starts);
    expect(reading.notFirst).toBe(0);
    expect(reading.starts.map((s) => [s.ref, s.lane, s.first])).toEqual(starts.map((s) => [s.ref, s.lane, true]));
    expect(reading.starts[2].item).toBe(`epic ${epic.ref}`);
    expect(reading.products[product.id]).toMatchObject({ share: 25, item: 3, upkeep: 2, incident: 0 });
  });

  it("says a start was not first where an item above held work able to start, naming what held it", async () => {
    const { product, milestone, m1, m2, e1 } = await day();
    const { w, held } = world();
    await setLocalCeiling(4);
    held.add(m1.id);
    held.add(m2.id);
    await sweep(w);
    const starts = await sweepStartsBetween(DAY_FROM, DAY_TO, product.id);
    const epicStart = starts.find((s) => s.ref === e1.ref)!;
    expect(epicStart.first).toBe(false);
    expect(epicStart.ahead).toEqual([expect.objectContaining({ key: milestoneKey(milestone.id), place: 1, refs: [m1.ref, m2.ref] })]);
    expect(epicStart.passed.map((p) => [p.ref, p.hold])).toEqual([
      [m1.ref, "holder"],
      [m2.ref, "holder"],
    ]);
    expect(epicStart.why).toContain(`milestone ${milestone.ref} (place 1) still held work able to start`);
    expect(epicStart.why).toContain(`${m1.ref} (holder)`);
    expect(startsReading(starts).notFirst).toBeGreaterThan(0);
  });

  it("takes the next start from an epic a person places above the milestone, as Up next shows it first", async () => {
    const { product, epic, e1 } = await day();
    await placeRow(BY_PLATFORM, product.id, epicKey(epic.id), "front");
    const cards = (await upNextOf(await readOrders(), [])).cards.filter((c) => c.product.id === product.id);
    expect(cards[0].todo.ref).toBe(e1.ref);
    const { w } = world();
    await sweep(w);
    const [start] = await sweepStartsBetween(DAY_FROM, DAY_TO, product.id);
    expect(start).toMatchObject({ ref: e1.ref, lane: "item", first: true, place: 1 });
    // The record names the item as Up next's card does.
    expect(start.item).toMatchObject({ key: cards[0].item.key, kind: cards[0].item.kind, ref: cards[0].item.ref, title: cards[0].item.title, place: 1 });
    expect((await getTodo(e1.id))!.onActivityAt).not.toBeNull();
  });
});
