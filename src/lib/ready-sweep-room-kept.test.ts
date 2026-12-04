/* AFK-12491: room kept on a pool's accounts for the sessions running there holds a Do's start or revive in the ready sweep's admission. */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createProduct, getTodo, recordStartFailure, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { connection } from "@/lib/store/bound/connection";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM, type ListedTodo } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, resumeCell, setLocalCeiling } from "./capacity";
import { roomKeptLine } from "./hold-words";
import { clearOrders, queue } from "./order-testing";
import { queuedReasonFor, queueStatus, retryHolds, sweep, type RoomFit, type SweepWorld } from "./ready-sweep";
import { forgetRoom, pendPick, readRoom, reservedNow } from "./room-reading";
import { preparedBoard } from "./store/prepared-state";
import type { MeterHolder } from "./store/meter-stretches";

const R = roomKeptLine("Acme");

/**
 * The sweep's world with a scripted fit: `held` todos find no account with
 * room; every other fits account `a` at `usd`. Starts and revives write the
 * rows a real one would.
 */
function world(held: Set<string>, usd = 4) {
  const started: string[] = [];
  const revived: string[] = [];
  const asked: { ref: string; path: string }[] = [];
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => [],
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      const row = await createSession("todo", todoId, "Do", "do");
      started.push((await getTodo(todoId))!.ref);
      return row.id;
    },
    reviveRest: async (todoId) => {
      await setTodoRest(BY_PLATFORM, todoId, null);
      revived.push((await getTodo(todoId))!.ref);
      return null;
    },
    roomFor: async (todo: ListedTodo, path): Promise<RoomFit> => {
      asked.push({ ref: todo.ref, path });
      return held.has(todo.id) ? { held: R } : { accountId: "a", usd, sessionId: null };
    },
  };
  return { w, started, revived, asked };
}

let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedBoard();
});
beforeEach(async () => {
  await restore();
  await setLocalCeiling(8);
  await resumeCell(LOCAL_CELL_ID);
  forgetRoom();
});
afterEach(async () => {
  await clearOrders();
  forgetRoom();
});

describe("room kept in the ready sweep (AFK-12491)", () => {
  it("holds a bigger Do no account fits, starts a smaller one behind it in the same tick, and keeps the held one first", async () => {
    const product = await createProduct(`Room kept ${Math.random()}`);
    const big = await createTodo(product.id, "big", BY_HUMAN);
    const small = await createTodo(product.id, "small", BY_HUMAN);
    await queue([big.id, small.id]);
    const { w, started } = world(new Set([big.id]));

    await sweep(w);
    expect(started).toEqual([small.ref]);
    const status = await queueStatus(w);
    expect(status.products.find((p) => p.productId === product.id)).toMatchObject({ next: { ref: big.ref }, roomKept: { level: "All clients", line: R } });
  });

  it("stores room kept's kind and R in sweep_holds and sweep_starts", async () => {
    const product = await createProduct(`Room kept ${Math.random()}`);
    const big = await createTodo(product.id, "big", BY_HUMAN);
    const small = await createTodo(product.id, "small", BY_HUMAN);
    await queue([big.id, small.id]);

    await sweep(world(new Set([big.id])).w);
    const starts = (await connection.db.prepare("SELECT passed FROM sweep_starts WHERE todo_id = ?").all(small.id)) as { passed: unknown }[];
    const passed = starts.flatMap((r) => (typeof r.passed === "string" ? JSON.parse(r.passed) : r.passed) as unknown[]);
    expect(passed).toContainEqual({ ref: big.ref, hold: "room", line: R });
    // A product whose only work room kept held: its stretch is held, under room kept's kind and R.
    const alone = await createProduct(`Room kept ${Math.random()}`);
    const only = await createTodo(alone.id, "only", BY_HUMAN);
    await queue([only.id]);
    await sweep(world(new Set([only.id])).w);
    const holds = (await connection.db.prepare("SELECT hold, line FROM sweep_holds WHERE product_id = ?").all(alone.id)) as { hold: string; line: string }[];
    expect(holds).toContainEqual(expect.objectContaining({ hold: "room", line: R }));
  });

  it("holds a due revive no account fits, and a queued card says R", async () => {
    const product = await createProduct(`Room kept ${Math.random()}`);
    const resting = await createTodo(product.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, resting.id, true);
    await setTodoRest(BY_PLATFORM, resting.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
    const { w, revived, asked } = world(new Set([resting.id]));

    await sweep(w);
    expect(revived).toEqual([]);
    expect(asked).toContainEqual({ ref: resting.ref, path: "revive" });
    expect(await queuedReasonFor((await getTodo(resting.id))!, w)).toBe(R);
    // A retried start's card reads the same hold, as "next try held: R".
    expect(await retryHolds(w)((await getTodo(resting.id))!)).toBe(R);
  });

  it("reserves each admitted start's estimate on its account at once, before the next todo meets the fit", async () => {
    const product = await createProduct(`Room kept ${Math.random()}`);
    const todos = [];
    for (let i = 0; i < 3; i++) todos.push(await createTodo(product.id, `t${i}`, BY_HUMAN));
    await queue(todos.map((t) => t.id));
    const now = Date.now();
    await readRoom(now, { holders: async () => [], ended: async () => new Set<string>() });

    await sweep(world(new Set(), 4).w);
    expect(reservedNow(Date.now())?.get("a")).toBe(12);
  });

  it("keys a retried start's pick by its todo with no session, so its old warm Do on the meter or ended leaves it, until the spawn names one (AFK-12794)", async () => {
    const product = await createProduct(`Room kept ${Math.random()}`);
    const todo = await createTodo(product.id, "died on Start", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await recordStartFailure(todo.id, "didn't start · its runner died");
    const t = Date.parse((await getTodo(todo.id))!.startFailedAt!) + 60_001;
    // The meter shows a session on account "b", so what it holds there never hides the pick's on "a".
    const on = (sessionId: string): MeterHolder => ({ sessionId, job: "do", size: null, todoId: todo.id, accountId: "b", lastCallAt: t, stretchUsd: 1, recentUsd: 1, canRunAgain: true });
    const none = async () => new Set<string>();
    // The fit reads the todo's old warm Do on the revive path, as roomFitOf does.
    const retried = (spawned: string | null) => {
      const { w } = world(new Set());
      w.roomFor = async (_todo, path) => ({ accountId: "a", usd: 4, sessionId: path === "revive" ? "old" : null });
      w.startFailed = async () => [(await getTodo(todo.id))!];
      w.freshStartNeverUp = async () => true;
      w.retryStart = async () => {
        if (spawned) pendPick({ key: todo.id, sessionId: spawned, accountId: "a", usd: 4 }, t);
      };
      return w;
    };

    await sweep(retried(null), t);
    await readRoom(t, { holders: async () => [on("old")], ended: none });
    expect(reservedNow(t)?.get("a")).toBe(4);
    await readRoom(t, { holders: async () => [], ended: async () => new Set(["old"]) });
    expect(reservedNow(t)?.get("a")).toBe(4);

    // Its spawn names the new session: the old one's reading leaves it, the new one's ends it.
    forgetRoom();
    await sweep(retried("new"), t);
    await readRoom(t, { holders: async () => [on("old")], ended: none });
    expect(reservedNow(t)?.get("a")).toBe(4);
    await readRoom(t, { holders: async () => [on("new")], ended: none });
    expect(reservedNow(t)?.get("a")).toBeUndefined();
  });
});
