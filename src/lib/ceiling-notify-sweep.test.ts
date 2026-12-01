import { describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { setSpendCeilingCap, setSpendCeilingReading } from "@/lib/store/bound/spend-ceilings";
import { sweepCeilingNotify, type CeilingNotifyWorld } from "./ceiling-notify-sweep";
import type { WakeJob, WakeOwner } from "./domain/sessions";
import { roleWakes } from "./role-wakes";

/**
 * The ceiling-notify sweep (AFK-343), against a scripted world: waking a
 * role is a list this suite writes, so nothing here spawns a CLI. What the
 * wake actually says is `wakeRole`'s own concern; this is about when a tick
 * decides to call it, and never more than once per crossing.
 *
 * Every test here shares one store with every other suite in the run (as
 * `pass-schedule-sweep.test.ts`'s own comment notes), so each filters the
 * woken list down to the owner it made.
 */
function world() {
  const woken: { owner: WakeOwner; job: WakeJob }[] = [];
  const w: CeilingNotifyWorld = {
    tell: async (productId, job) => {
      woken.push({ owner: { altitude: "product", id: productId }, job });
      return { woke: "s1" };
    },
  };
  return { w, woken };
}

function forOwner<T extends { owner: WakeOwner }>(woken: T[], id: string): T[] {
  return woken.filter((w) => w.owner.id === id);
}

/** A ceiling of `cap` read at `reading`. */
async function ceiling(productId: string, cap: number, reading: number) {
  await setSpendCeilingCap(productId, cap);
  await setSpendCeilingReading(productId, reading, new Date().toISOString());
}

describe("sweepCeilingNotify", () => {
  it("wakes every role with a stake, once, when a product's ceiling reaches its cap", async () => {
    const client = await createClient(`Ceiling ${Math.random()}`);
    const product = await createProduct(`Ceiling ${Math.random()}`, { clientId: client.id });
    await setProductRole(product.id, "product_manager", true);
    await setProductRole(product.id, "ops_manager", true);
    await ceiling(product.id, 10, 10);

    const { w, woken } = world();
    await sweepCeilingNotify(w);
    const jobs = forOwner(woken, product.id)
      .map((x) => x.job)
      .sort();
    expect(jobs).toEqual(["ops_manager", "product_manager"]);

    // Still over on the next tick: no repeat wake.
    await sweepCeilingNotify(w);
    expect(forOwner(woken, product.id)).toHaveLength(2);
  });

  it("wakes once when two ticks overlap (AFK-654)", async () => {
    const product = await createProduct(`Ceiling ${Math.random()}`);
    await setProductRole(product.id, "product_manager", true);
    await ceiling(product.id, 10, 10);
    const { w, woken } = world();
    await Promise.all([sweepCeilingNotify(w), sweepCeilingNotify(w)]);
    expect(forOwner(woken, product.id).map((x) => x.job)).toEqual(["product_manager"]);
  });

  it("wakes again on a later crossing, once the ceiling has dropped back under its cap", async () => {
    const client = await createClient(`Ceiling ${Math.random()}`);
    const product = await createProduct(`Ceiling ${Math.random()}`, { clientId: client.id });
    await setProductRole(product.id, "ops_manager", true);
    await ceiling(product.id, 10, 10);

    const { w, woken } = world();
    await sweepCeilingNotify(w);
    expect(forOwner(woken, product.id)).toHaveLength(1);

    await setSpendCeilingReading(product.id, 4, new Date().toISOString());
    await sweepCeilingNotify(w);
    expect(forOwner(woken, product.id)).toHaveLength(1); // dropped under: no wake, just cleared

    await setSpendCeilingReading(product.id, 10, new Date().toISOString());
    await sweepCeilingNotify(w);
    expect(forOwner(woken, product.id)).toHaveLength(2); // crossed again: woken again
  });

  it("skips a role that is off", async () => {
    const client = await createClient(`Ceiling ${Math.random()}`);
    const product = await createProduct(`Ceiling ${Math.random()}`, { clientId: client.id });
    await ceiling(product.id, 10, 10);

    const { w, woken } = world();
    await sweepCeilingNotify(w);
    expect(forOwner(woken, product.id)).toHaveLength(0);
  });

  /* AFK-2030, AFK-3462: the crossing is claimed before the words and never
     said again, so the door waits out a restart's adoption, and a wake on a
     wholly held pool is kept until the pool is back. */
  it("asks the door to keep its wake through a held pool", async () => {
    const client = await createClient(`Ceiling ${Math.random()}`);
    const product = await createProduct(`Ceiling ${Math.random()}`, { clientId: client.id });
    await setProductRole(product.id, "product_manager", true);
    await ceiling(product.id, 100, 120);
    const wake = vi.spyOn(roleWakes, "wakeRole").mockResolvedValue({ ok: true, sessionId: "s1" });
    try {
      await sweepCeilingNotify();
      const mine = wake.mock.calls.filter(([owner]) => owner.id === product.id);
      expect(mine.map(([, job, opts]) => [job, opts.untilPoolBack, opts.label])).toEqual([["product_manager", "ceiling", "Ceiling reached"]]);
    } finally {
      wake.mockRestore();
    }
  });
});
