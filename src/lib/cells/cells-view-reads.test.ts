import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "../store/bound/clients";
import { createProduct, getProduct, getTodo, setTodoOnActivity, setTodoRest } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { type QueueStatus } from "../domain/chrome-status";
import { type SessionStatus } from "../domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { LOCAL_CELL_ID, pauseCell, pausedRestLine, resumeCell, setClientWeight, setLocalCeiling } from "../capacity";
import { liveSessions } from "../live-sessions";
import { forgetReads } from "../read-memo";
import { measure } from "../statement-budget";
import { onHub } from "../hub";
import { cellsView } from "./coordinator";
import { GET } from "@/app/api/cells/route";

/*
 * The Cells card off a hub (AFK-2467): every cell's room comes from one
 * pass, so a look at `/api/cells` reads the same statements at 1, 5 and 15
 * live Dos, each on a product of its own, where each Do once cost a read of
 * the local cell and of its product. Stand-ins on the live map hold the
 * slots, as `slots.test.ts`'s do, and the ready sweep's tick keeps the
 * queue's status, as it does on the board.
 */

type Live = { id: string; status: SessionStatus };
const live: Live[] = [];
const kept = globalThis as unknown as { __afkQueueStatus?: QueueStatus };
const run = Math.random().toString(36).slice(2, 8);
let clients: { id: string }[] = [];
let made = 0;

beforeAll(async () => {
  expect(onHub(), "the world measured is off a hub").toBe(false);
  await setLocalCeiling(20);
  await resumeCell(LOCAL_CELL_ID);
  clients = [await createClient(`Cells reads ${run} A`), await createClient(`Cells reads ${run} B`), await createClient(`Cells reads ${run} C`)];
  vi.spyOn(liveSessions, "listLive").mockImplementation(() =>
    live.map((s) => ({ ...s, userTurn: false, statusSince: new Date().toISOString(), rest: null, wokenByRoute: false, asksFirst: false, known: null })),
  );
});

afterAll(() => {
  vi.restoreAllMocks();
  kept.__afkQueueStatus = undefined;
});

/** A live Do on a new product of the next client, queued once more there too. */
async function liveDo(): Promise<{ productId: string; ref: string }> {
  const product = await createProduct(`Cells reads ${run} ${++made}`, { clientId: clients[made % clients.length].id });
  const todo = await createTodo(product.id, `Do ${made}`, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  live.push({ id: row.id, status: "running" });
  return { productId: product.id, ref: (await getTodo(todo.id))!.ref };
}

/** The queue a tick keeps: each of these products with this many queued. */
function keepQueue(products: { productId: string; queued: number }[]) {
  kept.__afkQueueStatus = { products } as unknown as QueueStatus;
}

describe("the Cells card off a hub (AFK-2467)", () => {
  it("reads the same statements a look at 1, 5 and 15 live Dos", async () => {
    const counts: number[] = [];
    const dos: { productId: string }[] = [];
    for (const n of [1, 5, 15]) {
      while (dos.length < n) dos.push(await liveDo());
      keepQueue(dos.map((d) => ({ productId: d.productId, queued: 1 })));
      forgetReads();
      counts.push((await measure(async () => await GET())).count);
    }
    const card = (await cellsView(kept.__afkQueueStatus!)).cells.find((c) => c.id === LOCAL_CELL_ID)!;
    expect(card.running, "every stand-in Do holds a slot of the local cell").toHaveLength(15);
    expect(counts, "statements a look at 1, 5 and 15 live Dos").toEqual([counts[0], counts[0], counts[0]]);
  });

  it("answers each client's live, queued and weight, what runs and what its pause rested", async () => {
    live.splice(0);
    const a = await liveDo();
    const b = await liveDo();
    const c = await liveDo();
    await setClientWeight(LOCAL_CELL_ID, clients[0].id, 3);
    keepQueue([
      { productId: a.productId, queued: 2 },
      { productId: b.productId, queued: 0 },
      { productId: c.productId, queued: 4 },
    ]);
    // A todo its pause rested, and one rested for another reason.
    const restedProduct = await createProduct(`Cells reads ${run} rested ${++made}`, { clientId: clients[0].id });
    const restedTodo = await createTodo(restedProduct.id, "Rested by the pause", BY_HUMAN);
    const otherTodo = await createTodo(restedProduct.id, "Rested for its own reason", BY_HUMAN);
    for (const t of [restedTodo, otherTodo]) await setTodoOnActivity(BY_PLATFORM, t.id, true);
    await pauseCell(LOCAL_CELL_ID, "todos", "Pat");
    try {
      const card = (await cellsView(kept.__afkQueueStatus!)).cells.find((x) => x.id === LOCAL_CELL_ID)!;
      const at = new Date(Date.now() - 60_000).toISOString();
      await setTodoRest(BY_PLATFORM, restedTodo.id, { at, why: pausedRestLine(card.name), for: "blocked" });
      await setTodoRest(BY_PLATFORM, otherTodo.id, { at, why: "DNS settling", for: "blocked" });
      const after = (await cellsView(kept.__afkQueueStatus!)).cells.find((x) => x.id === LOCAL_CELL_ID)!;
      expect([...after.running].sort()).toEqual([a.ref, b.ref, c.ref].sort());
      expect(after.waiting).toEqual([]);
      expect(after.rested).toEqual([{ ref: (await getTodo(restedTodo.id))!.ref, at: expect.any(String) }]);
      const byClient = new Map(after.shares.map((s) => [s.clientId, s]));
      // The three Dos fall on the three clients in turn.
      const owner = async (p: { productId: string }) => (await getProduct(p.productId))!.clientId;
      const [ca, cb, cc] = [await owner(a), await owner(b), await owner(c)];
      expect(new Set([ca, cb, cc]).size, "each Do on a client of its own").toBe(3);
      expect(byClient.get(ca)).toMatchObject({ live: 1, queued: 2 });
      expect(byClient.get(cb)).toMatchObject({ live: 1, queued: 0 });
      expect(byClient.get(cc)).toMatchObject({ live: 1, queued: 4 });
      expect(byClient.get(clients[0].id)?.weight).toBe(3);
      for (const id of [clients[1].id, clients[2].id]) expect(byClient.get(id)?.weight).toBe(1);
      // The local cell serves every client, by name, as the card lists them.
      expect(after.clients.map((x) => x.id)).toEqual(after.shares.map((s) => s.clientId));
      expect(after.clients.find((x) => x.id === clients[0].id)).toEqual({ id: clients[0].id, slug: expect.any(String), name: `Cells reads ${run} A` });
    } finally {
      await setTodoRest(BY_PLATFORM, restedTodo.id, null);
      await setTodoRest(BY_PLATFORM, otherTodo.id, null);
      await resumeCell(LOCAL_CELL_ID);
    }
  });
});
