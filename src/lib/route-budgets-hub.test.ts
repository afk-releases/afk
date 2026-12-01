import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// A hub (AFK-4086), before anything reads it: `managerWorld` takes its cell
// asks by `onHub()` as ready-sweep.ts loads, so a stub in a hook is too late.
// A product whose Do no node of the cell can hold, by its slug, read as
// cells/sessions.ts loads.
vi.hoisted(() => {
  process.env.AFK_HUB = "1";
  process.env.AFK_PRODUCT_SESSION_SIZES = JSON.stringify({ "hub-budget-never": { do: { cpuRequestMillis: 1000, cpuLimitMillis: 2000, memoryBytes: 64 * 1024 ** 3 } } });
});
import { BY_PLATFORM, BY_HUMAN } from "./domain/todos";
import { addCell } from "./store/bound/cells";
import { defaultAccount, setAccountHolder } from "./store/bound/accounts";
import { createClient, updateClient } from "./store/bound/clients";
import { createProduct, setTodoOnActivity, setTodoOwner, setTodoRest } from "./store/bound/products";
import { createTodo } from "./store/bound/todo-writes";
import { noteCellCluster, reportSessions, sizeFor } from "./cells/sessions";
import { forgetReadings } from "./cells/learned-sizes";
import { readQueuedLines } from "./queued-lines";
import { forgetReads } from "./read-memo";
import { measure } from "./statement-budget";
import { onHub } from "./hub";
import { GET } from "@/app/api/activity/route";

/**
 * Activity's budget on a hub's world (AFK-4086). The route budgets run off a
 * hub (Verification standard 2.7), so the asks only a hub makes of each
 * queued card's cell (`neverHoldsDo`, `roomForDo`, `dosAheadOf`) were counted
 * nowhere, and `neverHoldsDo` read the cell's row once per queued card. Here
 * a cell placing by Kubernetes has its queue full, so every due card is
 * held for room, and the cards grow on the same products from N to 3N: a
 * full recompute reads the same statements at each, cold and warm. A unit
 * that added a product would add that product's own asks once each
 * (`cellFor`, the spend ceiling's name), so the products stay fixed.
 */
const N = 3;
const PERSON = { id: "p-hub-budget", name: "Pat Budget" };
const GiB = 1024 ** 3;
const CELL = "hub-budget-cell";
let products: { id: string }[] = [];
let never: { id: string };
const mine: string[] = [];

afterAll(() => {
  delete process.env.AFK_HUB;
  delete process.env.AFK_PRODUCT_SESSION_SIZES;
});

beforeAll(async () => {
  expect(onHub(), "the world measured is a hub's").toBe(true);
  await addCell(CELL, "Budget cell");
  const DO = sizeFor("do", null);
  reportSessions(CELL, {
    budget: { memoryBytes: 0, reserveBytes: 0 },
    server: "",
    queueDepth: 2,
    sandboxes: ["w1", "w2"].map((session) => ({ session, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting: "room" as const })),
  });
  const node = (name: string) => ({ name, pool: "burst" as const, kubelet: "v1.36.4", capacityBytes: 16.5 * GiB, allocatableBytes: 16 * GiB, swapBytes: 0 });
  noteCellCluster(CELL, { version: "1.36.4", nodes: [node("n1"), node("n2")], swap: "none", throttling: false, resize: true, unread: null, at: new Date().toISOString() });
  const client = await createClient("Hub budget");
  await updateClient(client.id, { cellId: CELL });
  // The work is its holder's own, so no account holds it before its room does.
  await setAccountHolder((await defaultAccount()).id, PERSON);
  products = [await createProduct("Hub budget one", { clientId: client.id }), await createProduct("Hub budget two", { clientId: client.id })];
  never = await createProduct("Hub budget never", { clientId: client.id });
  products.push(never);
});

/** One more due queued card on each product. */
async function addCards(): Promise<void> {
  for (const p of products) {
    const todo = await createTodo(p.id, `Queued ${Math.random().toString(36).slice(2, 8)}`, BY_HUMAN);
    mine.push(todo.id);
    await setTodoOwner(BY_PLATFORM, todo.id, PERSON);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() - 60_000).toISOString(), why: "budget", for: "blocked" });
  }
}

/** A full recompute: Activity's keep, the shared queued lines' and the learned sizes forgotten. */
async function recompute(warm: boolean) {
  forgetReads();
  forgetReadings();
  if (warm) await GET();
  if (warm) forgetReads();
  return await measure(async () => await GET());
}

describe("Activity on a hub, its queued cards held for room (AFK-4086)", () => {
  it("reads the same statements as queued cards grow, cold and warm", async () => {
    const cold: number[] = [];
    const warm: number[] = [];
    // The first look after boot reads what only it reads, cards or none.
    await recompute(false);
    for (let step = 1; step <= 3; step++) {
      for (let i = 0; i < N; i++) await addCards();
      const lines = await readQueuedLines();
      expect(mine.filter((id) => lines.reasons.has(id)), "every due card has a queued line").toHaveLength(step * N * products.length);
      cold.push((await recompute(false)).count);
      warm.push((await recompute(true)).count);
    }
    expect(cold, "cold, at N, 2N and 3N cards").toEqual([cold[0], cold[0], cold[0]]);
    expect(warm, "warm, at N, 2N and 3N cards").toEqual([warm[0], warm[0], warm[0]]);
  });

  it("keeps each queued line's words: room for the rest, and the never-held product's cell by name", async () => {
    const lines = await readQueuedLines();
    const byProduct = new Map<string, Set<string>>();
    const { listTodosOnActivity } = await import("./store/bound/products");
    for (const t of await listTodosOnActivity()) {
      const reason = lines.reasons.get(t.id);
      if (reason) byProduct.set(t.productId, (byProduct.get(t.productId) ?? new Set()).add(reason));
    }
    expect([...byProduct.get(products[0].id)!]).toEqual(["waiting for room in Budget cell, 2 ahead"]);
    expect([...byProduct.get(never.id)!]).toEqual(["a do session needs 65536 MiB, more than the largest node of Budget cell holds (16384 MiB)"]);
  });
});
