import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// A hub, before anything reads it, as route-budgets-hub.test.ts sets one.
vi.hoisted(() => {
  process.env.AFK_HUB = "1";
});
import { addCell } from "../store/bound/cells";
import { createClient, updateClient } from "../store/bound/clients";
import { createProduct, getTodo, setTodoOnActivity } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { countStatements } from "../store/connection";
import { type QueueStatus } from "../domain/chrome-status";
import { type SessionStatus } from "../domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { setClientWeight } from "../capacity";
import { liveSessions } from "../live-sessions";
import { forgetReads } from "../read-memo";
import { measure } from "../statement-budget";
import { onHub } from "../hub";
import { reportSessions } from "./sessions";
import { cellsAtChart, cellsView } from "./coordinator";
import { GET } from "@/app/api/cells/route";

/*
 * The Cells card on a hub (AFK-2467). Each hosted cell's room once walked
 * every live Do on the hub to find its own, reading each Do's cell apart,
 * so a look grew with cells × live Dos. Now every room comes from one pass:
 * a look at `/api/cells` reads the same statements at 1, 5 and 15 live Dos,
 * with 1 hosted cell and with 3. Releases reads the cells' charts and
 * states without their rooms (`cellsAtChart`), in one statement however
 * many cells and Dos.
 */

type Live = { id: string; status: SessionStatus };
const live: Live[] = [];
const kept = globalThis as unknown as { __afkQueueStatus?: QueueStatus };
const run = Math.random().toString(36).slice(2, 8);
const cells: { cellId: string; clientId: string }[] = [];
let made = 0;

beforeAll(() => {
  expect(onHub(), "the world measured is a hub's").toBe(true);
  vi.spyOn(liveSessions, "listLive").mockImplementation(() =>
    live.map((s) => ({ ...s, userTurn: false, statusSince: new Date().toISOString(), rest: null, wokenByRoute: false, asksFirst: false, known: null })),
  );
});

afterAll(() => {
  vi.restoreAllMocks();
  kept.__afkQueueStatus = undefined;
  delete process.env.AFK_HUB;
});

/** One more hosted cell, serving a client of its own. */
async function hostedCell(): Promise<{ cellId: string; clientId: string }> {
  const cellId = `cells-reads-${run}-${cells.length + 1}`;
  await addCell(cellId, `Cell ${cells.length + 1}`);
  const client = await createClient(`Cells reads hub ${run} ${cells.length + 1}`);
  await updateClient(client.id, { cellId });
  const cell = { cellId, clientId: client.id };
  cells.push(cell);
  return cell;
}

/** A live Do on a new product of this cell's client. */
async function liveDo(cell: { clientId: string }): Promise<{ productId: string; ref: string; sessionId: string }> {
  const product = await createProduct(`Cells reads hub ${run} ${++made}`, { clientId: cell.clientId });
  const todo = await createTodo(product.id, `Do ${made}`, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  live.push({ id: row.id, status: "running" });
  return { productId: product.id, ref: (await getTodo(todo.id))!.ref, sessionId: row.id };
}

/** Live Dos spread over the cells in turn, to `n`, each product queued once in the tick's queue. */
async function dosTo(n: number, dos: { productId: string }[]) {
  while (dos.length < n) dos.push(await liveDo(cells[dos.length % cells.length]));
  kept.__afkQueueStatus = { products: dos.map((d) => ({ productId: d.productId, queued: 1 })) } as unknown as QueueStatus;
}

describe("the Cells card on a hub (AFK-2467)", () => {
  it("reads the same statements a look at 1, 5 and 15 live Dos, with 1 hosted cell and with 3", async () => {
    const counts: Record<string, number> = {};
    await hostedCell();
    for (const cellCount of [1, 3]) {
      while (cells.length < cellCount) await hostedCell();
      live.splice(0);
      const dos: { productId: string }[] = [];
      for (const n of [1, 5, 15]) {
        await dosTo(n, dos);
        forgetReads();
        counts[`${cellCount} cells, ${n} Dos`] = (await measure(async () => await GET())).count;
      }
      const view = await cellsView(kept.__afkQueueStatus!);
      expect(view.cells.map((c) => c.running.length), "the Dos spread over the cells").toEqual(cellCount === 1 ? [15] : [5, 5, 5]);
    }
    const first = Object.values(counts)[0];
    expect(counts).toEqual(Object.fromEntries(Object.keys(counts).map((k) => [k, first])));
  });

  it("answers each cell's running, waiting, and each client's live, queued and weight", async () => {
    live.splice(0);
    const [one, two] = cells;
    const a = await liveDo(one);
    const b = await liveDo(one);
    const c = await liveDo(two);
    await setClientWeight(two.cellId, two.clientId, 4);
    kept.__afkQueueStatus = {
      products: [
        { productId: a.productId, queued: 3 },
        { productId: c.productId, queued: 1 },
      ],
    } as unknown as QueueStatus;
    // b's pod waits for room in its cell (AFK-6586).
    reportSessions(one.cellId, {
      budget: { memoryBytes: 0, reserveBytes: 0 },
      server: "",
      queueDepth: 2,
      sandboxes: [{ session: b.sessionId, job: "do", mode: "Running" as const, memoryBytes: 1, node: null, waiting: "room" as const }],
    });
    const view = await cellsView(kept.__afkQueueStatus);
    const card = (id: string) => view.cells.find((x) => x.id === id)!;
    expect(card(one.cellId).running).toEqual([a.ref]);
    expect(card(one.cellId).waiting).toEqual([b.ref]);
    expect(card(two.cellId).running).toEqual([c.ref]);
    expect(card(two.cellId).waiting).toEqual([]);
    expect(card(cells[2].cellId).running).toEqual([]);
    expect(card(one.cellId).shares).toEqual([{ clientId: one.clientId, name: `Cells reads hub ${run} 1`, slug: expect.any(String), weight: 1, live: 2, queued: 3 }]);
    expect(card(two.cellId).shares).toEqual([{ clientId: two.clientId, name: `Cells reads hub ${run} 2`, slug: expect.any(String), weight: 4, live: 1, queued: 1 }]);
    // A hosted cell's clients are its own, each with when it was given the cell (AFK-3227).
    expect(card(two.cellId).clients).toEqual([{ id: two.clientId, slug: expect.any(String), name: `Cells reads hub ${run} 2`, since: expect.any(String) }]);
    expect(card(one.cellId).rested).toEqual([]);
  });

  it("reads Releases' cells without their rooms: one statement at 1 and at 3 cells, with live Dos", async () => {
    const counts: number[] = [];
    for (const cellCount of [1, 3]) {
      const read = await countStatements(async () => {
        const at = await cellsAtChart();
        return at.cells.filter((c) => cells.slice(0, cellCount).some((x) => x.cellId === c.id));
      });
      expect(read.value.length).toBe(cellCount);
      counts.push(read.count);
    }
    expect(live.length, "Dos are live while Releases reads").toBeGreaterThan(0);
    expect(counts).toEqual([1, 1]);
    const at = await cellsAtChart();
    expect(at.cells.map((c) => [c.name, c.state])).toEqual(cells.map((_, i) => [`Cell ${i + 1}`, "new"]));
  });
});
