import { describe, expect, it, vi } from "vitest";
import { listSettingWrites, signInPerson } from "@/lib/store/bound/people";
import { createProduct } from "@/lib/store/bound/products";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { clearOrders, queue } from "@/lib/order-testing";
import { scheduleAfterWrite } from "@/lib/schedule-kept";
import { macPerson } from "@/lib/people";
import { setLocalCeiling } from "@/lib/capacity";
import { SUPERSEDED_HEADER } from "@/lib/refetch-mark";
import type { PaceView } from "@/lib/pace-view-types";
import { heavy } from "@/lib/tried-testing";
import { GET, PUT } from "./route";

vi.mock("@/lib/order-horizon", async (importOriginal) =>
  (await import("@/lib/tried-testing")).slowTried(await importOriginal<typeof import("@/lib/order-horizon")>()),
);

/** A pace a person chooses is on the settings log (AFK-1758). */
async function put(productId: string, personId: string, usdPerDay: number | null) {
  const res = await PUT(
    new Request(`http://x/api/products/${productId}/pace`, {
      method: "PUT",
      headers: { [PERSON_HEADER]: `person:${personId}` },
      body: JSON.stringify({ usdPerDay }),
    }),
    { params: Promise.resolve({ id: productId }) },
  );
  expect(res.status).toBe(200);
}

const paceWrites = async (productId: string) =>
  (await listSettingWrites(500)).filter((w) => w.scope === `product:${productId}` && w.what === "product.pace");

describe("PUT /api/products/[id]/pace", () => {
  it("records who set the pace, and to what, a null pace included", async () => {
    const p = await createProduct(`Pace ${Math.random().toString(36).slice(2)}`);
    const ada = await signInPerson({ issuer: "https://pace.test", subject: `ada-${p.id}`, name: "Ada" });
    await put(p.id, ada.id, 42.505);
    expect(await paceWrites(p.id)).toEqual([expect.objectContaining({ person: { id: ada.id, name: "Ada" }, value: { usdPerDay: 42.51 } })]);
    await put(p.id, ada.id, null);
    const writes = await paceWrites(p.id);
    expect(writes).toHaveLength(2);
    expect(writes.map((w) => w.value)).toContainEqual({ usdPerDay: null });
  });

  it("records nothing for a pace it refuses", async () => {
    const p = await createProduct(`Pace ${Math.random().toString(36).slice(2)}`);
    const res = await PUT(
      new Request(`http://x/api/products/${p.id}/pace`, { method: "PUT", body: JSON.stringify({ usdPerDay: -1 }) }),
      { params: Promise.resolve({ id: p.id }) },
    );
    expect(res.status).toBe(400);
    expect(await paceWrites(p.id)).toEqual([]);
  });

  /** A product with work queued, its schedule kept, and two people who try paces on it. */
  async function tried() {
    await macPerson();
    await setLocalCeiling(3);
    await clearOrders();
    const p = await createProduct(`Pace ${Math.random().toString(36).slice(2)}`);
    const ada = await signInPerson({ issuer: "https://pace.test", subject: `ada-${p.id}`, name: "Ada" });
    const bo = await signInPerson({ issuer: "https://pace.test", subject: `bo-${p.id}`, name: "Bo" });
    const todos = [];
    for (let i = 0; i < 3; i++) todos.push(await createTodo(p.id, `work ${i}`, BY_HUMAN));
    await queue(todos.map((t) => t.id));
    await scheduleAfterWrite();
    const look = (perDay: number, personId: string) =>
      GET(new Request(`http://x/api/products/${p.id}/pace?try=${perDay}`, { headers: { [PERSON_HEADER]: `person:${personId}` } }), {
        params: Promise.resolve({ id: p.id }),
      });
    return { p, ada, bo, look };
  }

  it("answers a look at a pace its viewer has stepped past 409, marked so, and another viewer's pace as ever (AFK-11366)", async () => {
    const { ada, bo, look } = await tried();
    heavy.todos = 1000;
    try {
      const passed = look(9, ada.id);
      const other = look(10, bo.id);
      const rested = look(8, ada.id);
      const dropped = await passed;
      expect(dropped.status).toBe(409);
      expect(dropped.headers.get(SUPERSEDED_HEADER)).toBe("1");
      expect((await rested).status).toBe(200);
      expect(((await (await other).json()) as PaceView).tried?.perDay).toBe(10);
    } finally {
      heavy.todos = 0;
    }
    // The pace stepped past, asked again, is worked out, since a 409 is never remembered.
    expect((await look(9, ada.id)).status).toBe(200);
  });

  it("answers the pace chosen after a run of presses within Q2, dropping the paces still being tried (AFK-11366)", async () => {
    const { p, ada, look } = await tried();
    heavy.todos = 4000;
    try {
      // Ten presses down from $20, each pace asked before the one before has answered, then the last chosen.
      const run = Array.from({ length: 10 }, (_, i) => look(20 - i, ada.id));
      const started = performance.now();
      await put(p.id, ada.id, 11);
      expect(performance.now() - started).toBeLessThan(2000);
      expect((await Promise.all(run)).map((r) => r.status)).toEqual(Array(10).fill(409));
    } finally {
      heavy.todos = 0;
    }
  });
});
