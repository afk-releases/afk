import { describe, expect, it, vi } from "vitest";
import type { DeliveryTargetSpec } from "../domain/releases";
import { openPgDb } from "./connection";
import { postgresDriver } from "./driver";
import { makeDeliveries } from "./deliveries";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeOps } from "./ops";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A proposal stands only while its target does (AFK-6683). A landing reads the
 * targets, then git, then writes its proposal, so a removal can commit on
 * another connection in between: the write reads the target's row and keeps
 * it (`FOR KEY SHARE`) in its own statement, and a removal deletes that row
 * before the proposal, so whichever holds first, no proposal outlives its
 * target.
 *
 * PGlite has one connection, so the two writes never overlap there; this runs
 * on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";
const SPEC = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", namespace: "afk-terraform", credential: null, health: null } as DeliveryTargetSpec;
const SHA = "a".repeat(40);

function open(url: string) {
  const db = openPgDb(() => postgresDriver(url), { migrate: runPgMigrations, guard: scanGuard });
  const identity = makeIdentity(db);
  return { db, products: makeProducts(db, identity, () => false), deliveries: makeDeliveries(db), ops: makeOps(db) };
}

/** Until a statement matching `like` waits on a lock, as `pg_stat_activity` shows it, never a fixed sleep. */
async function untilWaiting(watch: Awaited<ReturnType<typeof postgresDriver>>, like: string, what: string): Promise<void> {
  for (let i = 0; ; i++) {
    const { rows } = await watch.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1", [like]);
    if (rows.length) return;
    if (i > 200) throw new Error(`${what} never waited on the target's row`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe.runIf(realPostgres)("a proposal and its target's removal on a real Postgres", () => {
  it("writes no proposal once a removal on another connection has taken the target", async () => {
    const url = process.env.AFK_TEST_PG_URL ?? "";
    const store = open(url);
    const product = await store.products.createProduct(`Proposals ${Math.random()}`);
    await store.deliveries.putDeliveryTarget(product.id, "stg", SPEC);
    const driver = await store.db.driver;
    const watch = await postgresDriver(url);
    let proposed: Promise<boolean> | null = null;
    try {
      await driver.begin(async (tx) => {
        // A removal, mid-transaction: the target's row deleted, not yet committed.
        expect((await tx.query("DELETE FROM delivery_targets WHERE product_id = $1 AND name = 'stg'", [product.id])).count).toBe(1);
        proposed = store.ops.proposeDelivery(product.id, "stg", SHA);
        await untilWaiting(watch, "INSERT INTO delivery_proposals%", "the proposal");
      });
      expect(await proposed).toBe(false);
      expect(await store.ops.listDeliveryProposals(product.id)).toEqual([]);
    } finally {
      await watch.close();
    }
  });

  it("takes the proposal a landing wrote while the removal waited for it", async () => {
    const url = process.env.AFK_TEST_PG_URL ?? "";
    const store = open(url);
    const product = await store.products.createProduct(`Proposals ${Math.random()}`);
    await store.deliveries.putDeliveryTarget(product.id, "stg", SPEC);
    const driver = await store.db.driver;
    const watch = await postgresDriver(url);
    let removed: Promise<boolean> | null = null;
    try {
      await driver.begin(async (tx) => {
        // A landing's proposal, mid-transaction: written, the target's row kept, not yet committed.
        const wrote = await tx.query(
          `INSERT INTO delivery_proposals (product_id, target, commit_sha, landed_at)
           SELECT product_id, name, $1::text, now() FROM delivery_targets WHERE product_id = $2 AND name = 'stg' FOR KEY SHARE`,
          [SHA, product.id],
        );
        expect(wrote.count).toBe(1);
        removed = store.deliveries.removeDeliveryTarget(product.id, "stg");
        await untilWaiting(watch, "DELETE FROM delivery_targets%", "the removal");
      });
      expect(await removed).toBe(true);
      expect(await store.ops.listDeliveryProposals(product.id)).toEqual([]);
      expect(await store.deliveries.getDeliveryTarget(product.id, "stg")).toBeNull();
    } finally {
      await watch.close();
    }
  });
});
