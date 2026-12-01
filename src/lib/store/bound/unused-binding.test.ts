import { describe, expect, it } from "vitest";
import { pgliteDriver, pgliteStores } from "../driver";
// Imported, and never sent a statement.
import "./products";

/**
 * Under the suite the platform's connection opens at its first statement
 * (AFK-7068), so a file that imports a binding and never uses it keeps no
 * store. Each test's store is then dropped after it, the instance starts
 * again on the whole pool once it runs low, and every store the file opens
 * is a pooled schema rather than a copy of one. `store/kept-store.test.ts`
 * holds the other side: a binding used is kept, and later stores are copies.
 */
const onPglite = process.env.HARNESS_DB === "pglite:";

describe.runIf(onPglite)("a file that imports a binding and never uses it", () => {
  for (let i = 1; i <= 6; i++) {
    it(`keeps no store, and its store ${i} is pooled`, async () => {
      expect(pgliteStores()).toBe(0);
      const driver = await pgliteDriver(undefined, { pooled: true });
      expect(driver.channel).toMatch(/^afk_write_pool_\d+$/);
    });
  }
});
