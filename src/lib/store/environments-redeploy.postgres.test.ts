import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeEnvironments } from "./environments";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";
import { backendPid, untilBlocked } from "./test-lock-wait";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A deploy that must run again at the commit the deploy ahead ended at
 * (AFK-9213) writes the row deploying only while it is neither deploying nor
 * stopped: a person's stop, written on another connection between the
 * queued request's read and its write, holds the row's lock, and only
 * Postgres's recheck of `state` once the lock is free keeps the row stopped.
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
  return { db, products: makeProducts(db, identity, () => false), environments: makeEnvironments(db) };
}

describe.runIf(realPostgres)("writing an environment deploying again on a real Postgres", () => {
  it("writes nothing once a stop on another connection has taken the row under its lock, and hands back false", async () => {
    const store = open();
    const product = await store.products.createProduct(`Redeploy ${Math.random()}`);
    const row = await store.environments.startEnvironmentDeploy(product.id, "integration", { namespace: "ns", sha: "aaa", requestedBy: "main" });
    // The deploy ahead ended in the old cell, at the commit the move asks for.
    await store.environments.updateEnvironment(row.id, { state: "deployed", output: "✓ integration runs aaa" });
    const driver = await store.db.driver;
    let redeployed: Promise<boolean> | null = null;
    await driver.begin(async (tx) => {
      // A person's stop, mid-transaction: the row locked and written stopped.
      const stopped = await tx.query("UPDATE environments SET state = 'stopped' WHERE id = $1", [row.id]);
      expect(stopped.count).toBe(1);
      redeployed = store.environments.redeployEnvironment(row.id, "aaa");
      // Until the redeploy's write waits on this transaction's lock, however long it takes to arrive.
      await untilBlocked(tx, await backendPid(tx), redeployed);
    });
    expect(await redeployed).toBe(false);
    expect(await store.environments.getEnvironment(product.id, "integration")).toMatchObject({ state: "stopped", sha: "aaa", output: "✓ integration runs aaa" });
  });
});
