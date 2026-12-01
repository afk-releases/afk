import { describe, expect, it } from "vitest";

/**
 * The platform's store is kept for a file's later tests wherever the file
 * first imports a binding (AFK-2345). Until then a store opened by a test's
 * first `await import("../db")`, as the façade was then, was dropped after that test as the test's own, and
 * a later test found `relation "products" does not exist`. Under the pool
 * it would be worse: the platform's store claims the first instance's only pooled
 * schema, and with nothing held the instance would start again under it.
 * Nothing in this file may import the store at its top, or it proves nothing.
 */
const onPglite = process.env.HARNESS_DB === "pglite:";
const name = `Kept ${Math.random().toString(36).slice(2)}`;

describe.runIf(onPglite)("the platform's store, first opened inside a test", () => {
  it("writes in the test that opened it", async () => {
    const { createProduct } = await import("./bound/products");
    await createProduct(name);
  });

  it("still holds it in the next test", async () => {
    const { listProducts } = await import("./bound/products");
    expect((await listProducts()).map((p) => p.name)).toContain(name);
  });

  it("still holds it after a test that opened and left stores of its own", async () => {
    const { openStore } = await import("./index");
    const { TEST_DB } = await import("./test-store");
    for (let i = 0; i < 3; i++) await openStore(TEST_DB).createProduct(`Other ${i}`);
  });

  // Kept, it holds the instance, which never starts again on the whole pool,
  // so a store opened past the pool is a copy of a migrated schema (AFK-3380).
  // `bound/unused-binding.test.ts` holds a binding imported and never used.
  it("so a store opened once the pool is spent is a copy", async () => {
    const { pgliteDriver, pgliteStores } = await import("./driver");
    expect(pgliteStores()).toBe(1);
    const driver = await pgliteDriver(undefined, { pooled: true });
    expect(driver.channel).toMatch(/^afk_write_store_\d+_\d+$/);
  });

  it("and after that one", async () => {
    const { listProducts } = await import("./bound/products");
    expect((await listProducts()).map((p) => p.name)).toContain(name);
  });
});
