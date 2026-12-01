import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { postgresDriver } from "./driver";
import { makeEnvironments } from "./environments";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";
import { backendPid, untilBlocked } from "./test-lock-wait";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A deploy's write at its commit (AFK-7942): a later request re-aims the
 * environment's row on another connection while the deploy under way ends,
 * and only Postgres's recheck of `sha = ?` once the row's lock is free keeps
 * the deploy's end off the row it no longer names.
 *
 * PGlite has one connection, so the two writes never overlap there; this
 * runs on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url: string) {
  const db = openPgDb(() => postgresDriver(url), { migrate: runPgMigrations, guard: scanGuard });
  const identity = makeIdentity(db);
  return { db, products: makeProducts(db, identity, () => false), environments: makeEnvironments(db) };
}

describe.runIf(realPostgres)("a deploy's write at its commit on a real Postgres", () => {
  it("writes nothing once a re-aim on another connection has moved the row on under its lock, and says so", async () => {
    const url = process.env.AFK_TEST_PG_URL ?? "";
    const store = open(url);
    const product = await store.products.createProduct(`Env ${Math.random()}`);
    const row = await store.environments.startEnvironmentDeploy(product.id, "integration", { namespace: "ns", sha: "aaa", requestedBy: "landing" });
    const driver = await store.db.driver;
    let ended: Promise<boolean> | null = null;
    await driver.begin(async (tx) => {
      // A later request, mid-transaction: the row locked and re-aimed at bbb.
      const moved = await tx.query("UPDATE environments SET sha = 'bbb', state = 'deploying', step = NULL, output = NULL WHERE id = $1", [row.id]);
      expect(moved.count).toBe(1);
      ended = store.environments.updateEnvironment(row.id, { state: "deployed", output: "✓ runs aaa" }, { onlyAt: "aaa" });
      // Until the guarded write waits on the row's lock, never a fixed sleep (AFK-9387).
      await untilBlocked(tx, await backendPid(tx), ended);
    });
    const wrote = await ended;
    const after = await store.environments.getEnvironment(product.id, "integration");
    expect(after).toMatchObject({ sha: "bbb", state: "deploying", output: null, deployedAt: null });
    expect(wrote).toBe(false);
  });
});
