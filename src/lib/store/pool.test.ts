import { beforeAll, describe, expect, it } from "vitest";
import { pgliteDriver, POOL } from "./driver";
import type { Driver } from "./driver-types";
import { runPgMigrations } from "./migrations";

/**
 * The suite's pool of migrated schemas (AFK-2345, `driver.ts`). The worker's
 * first instance holds one; once it is used and no store is left after a
 * test, the next store starts the instance again on all `POOL`. A pooled
 * store past the pool is a copy of a migrated schema (AFK-3380), so its
 * migrations find nothing to do there either. A store nobody asked to be
 * pooled is an empty schema, as a test that migrates part of the way needs.
 */
const pooling = process.env.HARNESS_DB === "pglite:" && Boolean(process.env.AFK_PGLITE_POOL_ALL);

const schemaOf = async (d: Driver) => (await d.query("SELECT current_schema() AS s", [])).rows[0].s as string;
const tables = async (d: Driver) =>
  Number((await d.query("SELECT count(*) AS n FROM pg_tables WHERE schemaname = current_schema()", [])).rows[0].n);
const steps = async (d: Driver) => Number((await d.query("SELECT count(*) AS n FROM schema_migrations", [])).rows[0].n);

/** Migrated as it opens, and its migrations run no step: each would record one. */
async function migratedAlready(d: Driver): Promise<void> {
  expect(await tables(d)).toBeGreaterThan(50);
  const before = await steps(d);
  await runPgMigrations(d);
  expect(await steps(d)).toBe(before);
  expect((await d.query("SELECT id FROM clients", [])).rows).toEqual([{ id: "personal" }]);
}

describe.runIf(pooling)("the pool of migrated schemas", () => {
  it("hands a pooled store the first instance's one schema, migrated, and a bare one an empty schema", async () => {
    const pooled = await pgliteDriver(undefined, { pooled: true });
    expect(await schemaOf(pooled)).toBe("pool_1");
    expect(await tables(pooled)).toBeGreaterThan(50);
    await runPgMigrations(pooled);
    expect((await pooled.query("SELECT id FROM clients", [])).rows).toEqual([{ id: "personal" }]);
    const bare = await pgliteDriver();
    expect(await schemaOf(bare)).toMatch(/^store_\d+_\d+$/);
    expect(await tables(bare)).toBe(0);
  });

  it("starts the instance again on the whole pool once it is used, and makes a store past it", async () => {
    const schemas: string[] = [];
    let last: Driver | undefined;
    for (let i = 0; i <= POOL; i++) schemas.push(await schemaOf((last = await pgliteDriver(undefined, { pooled: true }))));
    expect(schemas).toEqual([...Array.from({ length: POOL }, (_, i) => `pool_${i + 1}`), expect.stringMatching(/^store_/)]);
    // One past the pool, with no store kept: a copy, and no restart under the test.
    await migratedAlready(last!);
    // The first test's empty schema went with the instance it was on.
    const stores = await (await pgliteDriver()).query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'store_%'", []);
    expect(stores.rows).toHaveLength(2);
  });

  it("starts again after that test, which left nothing and none of the pool", async () => {
    expect(await schemaOf(await pgliteDriver(undefined, { pooled: true }))).toBe("pool_1");
  });

  describe("with a store opened before the tests", () => {
    let held: Driver;
    beforeAll(async () => {
      // Three of the pool left after the test before: not started again.
      held = await pgliteDriver(undefined, { pooled: true });
      await held.exec("INSERT INTO products (id, name, slug, client_id) VALUES ('held', 'Held', 'held', 'personal')");
    });

    it("uses up the pool and makes a store past it, migrated without its migrations", async () => {
      expect(await schemaOf(held)).toBe("pool_2");
      const next = [await pgliteDriver(undefined, { pooled: true }), await pgliteDriver(undefined, { pooled: true })];
      expect(await Promise.all(next.map(schemaOf))).toEqual(["pool_3", "pool_4"]);
      const past = await pgliteDriver(undefined, { pooled: true });
      expect(await schemaOf(past)).toMatch(/^store_/);
      await migratedAlready(past);
    });

    it("is not started again under it, and drops the store the last test made", async () => {
      expect((await held.query("SELECT id FROM products", [])).rows).toEqual([{ id: "held" }]);
      const fresh = await pgliteDriver(undefined, { pooled: true });
      expect(await schemaOf(fresh)).toMatch(/^store_/);
      await migratedAlready(fresh);
      expect((await fresh.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'store_%'", [])).rows).toHaveLength(1);
    });
  });
});
