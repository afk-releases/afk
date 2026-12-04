import { describe, expect, it } from "vitest";

/**
 * A file that reaches the store only inside a test (AFK-2344). `test-setup.ts`
 * warms PGlite only where `driver.ts` or `open.ts` has loaded, so here nothing is warmed
 * and the first test pays PGlite's cold start itself. Nothing in this file
 * may import the store at its top, or it proves nothing.
 */
const onPglite = process.env.HARNESS_DB === "pglite:";
const storeLoaded = () => (globalThis as { __afkStoreLoaded?: boolean }).__afkStoreLoaded === true;

describe.runIf(onPglite)("a store loaded inside a test", () => {
  it("is not loaded before a test imports it", () => {
    expect(storeLoaded()).toBe(false);
  });

  it("opens and writes once a test imports it", async () => {
    const { createProduct, listProducts } = await import("./bound/products");
    expect(storeLoaded()).toBe(true);
    const product = await createProduct(`Loaded in a test ${Math.random().toString(36).slice(2)}`);
    expect((await listProducts()).map((p) => p.id)).toContain(product.id);
  });
});
