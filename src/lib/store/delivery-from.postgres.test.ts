import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeDeliveries } from "./deliveries";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A delivery moves on only from `evaluated` where its writer says so
 * (AFK-7403): a live card's Decline, written off the target's queue, can meet
 * a person's press writing `running` on another connection, and only
 * Postgres's recheck of `state = ?` once the row's lock is free lets exactly
 * one of them win.
 *
 * PGlite has one connection, so the two writes never overlap there; this
 * runs on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), {
    migrate: runPgMigrations,
    guard: scanGuard,
  });
  const identity = makeIdentity(db);
  return { db, products: makeProducts(db, identity, () => false), deliveries: makeDeliveries(db) };
}

describe.runIf(realPostgres)("a delivery's write from evaluated on a real Postgres", () => {
  it("writes nothing once another connection has moved it on under the row's lock, and hands back null", async () => {
    const store = open();
    const product = await store.products.createProduct(`From ${Math.random()}`);
    const d = await store.deliveries.recordEvaluation({
      productId: product.id, target: "hub", version: "abc1234", changes: [], changeText: "", pins: {}, sessionId: null, job: null,
    });
    const driver = await store.db.driver;
    let declined: Promise<unknown> | null = null;
    let settled = false;
    await driver.begin(async (tx) => {
      // A person's press, mid-transaction: the row locked and written running.
      const moved = await tx.query("UPDATE deliveries SET state = 'running', judgement = 'on a press' WHERE id = $1 AND state = 'evaluated'", [d.id]);
      expect(moved.count).toBe(1);
      declined = store.deliveries.updateDelivery(d.id, { state: "declined", judgement: "a dropped card" }, { from: "evaluated" });
      void declined.then(() => (settled = true));
      await new Promise((r) => setTimeout(r, 300));
      // Waiting on the row's lock, not yet written.
      expect(settled).toBe(false);
    });
    expect(await declined).toBeNull();
    const after = await store.deliveries.getDelivery(d.id);
    expect(after?.state).toBe("running");
    expect(after?.judgement).toBe("on a press");
  });
});
