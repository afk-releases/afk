import { describe, expect, it, vi } from "vitest";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getTodo, setTodoOnActivity, setTodoWait } from "@/lib/store/bound/products";
import { listPlacements } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { epicKey } from "@/lib/order";
import { alone, rowKeyOf } from "@/lib/order-testing";
import { readOrders } from "@/lib/order-read";
import { SIGHT_HEADER } from "@/lib/access";
import { placingOfTodo } from "@/lib/todo-maps";
import { liveSessions } from "@/lib/live-sessions";
import { DELETE, POST } from "./route";

/**
 * The sweep a move ticks, which the route starts and doesn't wait for
 * (AFK-1597): while `held` stands every tick hangs on it, and the route
 * must answer all the same.
 */
const sweep = vi.hoisted(() => ({ held: null as Promise<void> | null, ticks: 0 }));
vi.mock("@/lib/ready-sweep", async (actual) => {
  const real = await actual<typeof import("@/lib/ready-sweep")>();
  const tick = async () => {
    sweep.ticks++;
    if (sweep.held) await sweep.held;
    return real.tick();
  };
  return { ...real, tick, nudgeTick: () => void tick() };
});

/** Run `body` with every tick held until it is done. */
async function withSweepHeld(body: () => Promise<void>) {
  let release = () => {};
  sweep.held = new Promise<void>((r) => (release = r));
  try {
    await body();
  } finally {
    sweep.held = null;
    release();
  }
}

/**
 * A human's Place (AFK-1184): the todo's Roadmap row goes to the end of its
 * product's order, the rows of its needs just ahead of it.
 */
async function press(ref: string, body: object, headers: Record<string, string> = {}) {
  const res = await POST(
    new Request(`http://x/api/todos/${ref}/place`, { method: "POST", body: JSON.stringify(body), headers }),
    { params: Promise.resolve({ id: ref }) },
  );
  return { status: res.status, data: await res.json() };
}

async function product() {
  return await createProduct(`Place ${Math.random().toString(36).slice(2)}`);
}

const keys = async (productId: string) =>
  (await listPlacements([productId])).filter((p) => p.position !== null).map((p) => p.key);

describe("POST /api/todos/[id]/place", () => {
  it("puts the todo's row at the end of its product's order, and a whole epic with it", async () => {
    const p = await product();
    const first = await alone(p.id, "first");
    expect((await press(first.ref, { with: [] })).status).toBe(200);
    const epic = await createEpic({ productId: p.id, title: "An epic" });
    const a = await createTodo(p.id, "a", BY_HUMAN);
    const b = await createTodo(p.id, "b", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, a.id, epic.id);
    await setTodoEpic(BY_PLATFORM, b.id, epic.id);
    const { status, data } = await press(a.ref, { with: [] });
    expect(status).toBe(200);
    expect(data.placing).toMatchObject({ queued: true, row: { key: epicKey(epic.id), state: "placed", place: 2 } });
    expect(await keys(p.id)).toEqual([rowKeyOf(first), epicKey(epic.id)]);
    // The epic's other member came with its row.
    expect((await readOrders()).byProduct.get(p.id)!.inOrder.has(b.id)).toBe(true);
  });

  /* AFK-1597: Place answers with the placing; the sweep it starts runs after. */
  it("answers a placing without waiting for the sweep it starts", async () => {
    const p = await product();
    const t = await alone(p.id, "placed while the sweep is held");
    await withSweepHeld(async () => {
      const before = sweep.ticks;
      const { status, data } = await press(t.ref, { with: [] });
      expect(status).toBe(200);
      expect(data.placing).toMatchObject({ row: { key: rowKeyOf(t), state: "placed" } });
      expect(sweep.ticks).toBe(before + 1);
    });
  });

  it("lands its needs' rows just ahead of it, and refuses a press whose needs moved under it", async () => {
    const p = await product();
    const need = await alone(p.id, "need of root");
    const root = await alone(p.id, "root");
    await addTodoNeed(BY_PLATFORM, root.id, need.id);
    const stale = await press(root.ref, { with: [] });
    expect(stale.status).toBe(409);
    expect(stale.data.placing.marks.map((m: { ref: string }) => m.ref)).toEqual([need.ref]);
    expect((await press(root.ref, { with: [need.ref] })).status).toBe(200);
    expect(await keys(p.id)).toEqual([rowKeyOf(need), rowKeyOf(root)]);
  });

  /* AFK-2042: the placing reads the orders of the products its needs are on, as Place does. */
  describe("a need already placed on another product", () => {
    it("brings nothing, places with no marks, and leaves the todo not stalled", async () => {
      const [mine, theirs] = [await product(), await product()];
      const need = await alone(theirs.id, "placed over there");
      expect((await press(need.ref, { with: [] })).status).toBe(200);
      const root = await alone(mine.id, "needs it");
      await addTodoNeed(BY_PLATFORM, root.id, need.id);

      expect(await placingOfTodo((await getTodo(root.id))!)).toMatchObject({ marks: [], blockedBy: [], stalled: false });
      const { status, data } = await press(root.ref, { with: [] });
      expect(status).toBe(200);
      expect(data.placing).toMatchObject({ queued: true, marks: [], stalled: false });
      expect(await keys(mine.id)).toEqual([rowKeyOf(root)]);
      expect(await keys(theirs.id)).toEqual([rowKeyOf(need)]);
    });

    it("reads one placed on a product reached only through another need", async () => {
      const [mine, middle, far] = [await product(), await product(), await product()];
      const farNeed = await createTodo(far.id, "placed on the far product", BY_HUMAN);
      const between = await createTodo(middle.id, "placed between", BY_HUMAN);
      await addTodoNeed(BY_PLATFORM, between.id, farNeed.id);
      expect((await press(between.ref, { with: [farNeed.ref] })).status).toBe(200);
      const root = await alone(mine.id, "needs the middle");
      await addTodoNeed(BY_PLATFORM, root.id, between.id);

      expect(await placingOfTodo((await getTodo(root.id))!)).toMatchObject({ marks: [], blockedBy: [] });
      expect((await press(root.ref, { with: [] })).status).toBe(200);
      expect(await placingOfTodo((await getTodo(root.id))!)).toMatchObject({ queued: true, stalled: false });
    });

    it("doesn't refuse a reader who can't see that product", async () => {
      const [mine, theirs] = [await product(), await product()];
      const need = await alone(theirs.id, "placed where the reader can't see");
      expect((await press(need.ref, { with: [] })).status).toBe(200);
      const root = await alone(mine.id, "needs it");
      await addTodoNeed(BY_PLATFORM, root.id, need.id);

      const member = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [mine.id]: "member" } }) };
      const { status, data } = await press(root.ref, { with: [] }, member);
      expect(status).toBe(200);
      expect(data.placing).toMatchObject({ queued: true, stalled: false });
    });
  });

  it("places a todo whose need a live Do is working, with no marks and no refusal (AFK-2776)", async () => {
    const [mine, theirs] = [await product(), await product()];
    const need = await alone(theirs.id, "being worked");
    await setTodoOnActivity(BY_PLATFORM, need.id, true);
    const working = await createSession("todo", need.id, "Do", "do");
    const root = await alone(mine.id, "needs it");
    await addTodoNeed(BY_PLATFORM, root.id, need.id);
    // Not live, the need on Activity reads parked, and Place refuses it.
    expect((await press(root.ref, { with: [] })).status).toBe(409);

    const listLive = vi
      .spyOn(liveSessions, "listLive")
      .mockReturnValue([{ id: working.id, status: "running", wokenByRoute: false, known: null }] as never);
    try {
      expect(await placingOfTodo((await getTodo(root.id))!)).toMatchObject({ marks: [], blockedBy: [] });
      const { status, data } = await press(root.ref, { with: [] });
      expect(status).toBe(200);
      expect(data.placing).toMatchObject({ queued: true, marks: [] });
      expect(await keys(mine.id)).toEqual([rowKeyOf(root)]);
      expect(await keys(theirs.id)).toEqual([]);
    } finally {
      listLive.mockRestore();
    }
  });

  // AFK-10663: a need whose Do waits on what lifts without a person is no decision; one on a person's answer still is.
  it("places a todo whose need's Do is parked on its Verify, and refuses one parked on the user's answer", async () => {
    const p = await product();
    const need = await alone(p.id, "parked");
    await setTodoOnActivity(BY_PLATFORM, need.id, true);
    const root = await alone(p.id, "needs it");
    await addTodoNeed(BY_PLATFORM, root.id, need.id);

    await setTodoWait(BY_PLATFORM, need.id, { on: { kind: "card" }, why: "your answer" });
    const refused = await press(root.ref, { with: [] });
    expect(refused.status).toBe(409);
    expect(refused.data.error).toContain(`${need.ref} (parked)`);

    await setTodoWait(BY_PLATFORM, need.id, {
      on: { kind: "verify", verificationId: "v", repo: "app", branch: "b", round: 2 },
      why: "the Verify",
    });
    expect(await placingOfTodo((await getTodo(root.id))!)).toMatchObject({ marks: [], blockedBy: [] });
    const { status, data } = await press(root.ref, { with: [] });
    expect(status).toBe(200);
    expect(data.placing).toMatchObject({ queued: true, marks: [], stalled: false });
    expect(await keys(p.id)).toEqual([rowKeyOf(root)]);
  });

  it("takes the row out again with DELETE, and ices and thaws it", async () => {
    const p = await product();
    const t = await alone(p.id, "t");
    await press(t.ref, { with: [] });
    expect((await press(t.ref, { ice: true })).data.placing.row.state).toBe("iced");
    expect((await press(t.ref, { ice: false })).data.placing.row.state).toBe("placed");
    const res = await DELETE(new Request(`http://x/api/todos/${t.ref}/place`, { method: "DELETE" }), {
      params: Promise.resolve({ id: t.ref }),
    });
    expect((await res.json()).placing).toMatchObject({ queued: false, row: { state: "held" } });
    expect((await getTodo(t.id))!.state).toBe("open");
  });

  it("refuses an ice it does not understand", async () => {
    const t = await alone((await product()).id, "odd");
    expect((await press(t.ref, { ice: "yes" })).status).toBe(400);
  });
});
