import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { recordSpend } from "@/lib/store/bound/spend";
import {
  refreshSpendCeiling,
  setSpendCeiling,
  spendCeilingFor,
  spendCeilingProductIds,
} from "./spend-ceiling";

function unique(name: string) {
  return `${name} ${Math.random().toString(36).slice(2)}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

describe("spendCeilingFor / setSpendCeiling", () => {
  it("is null until someone sets one", async () => {
    const product = await createProduct(unique("shop"));
    expect(await spendCeilingFor(product.id)).toBeNull();
  });

  it("writes the product's own ceiling, and stamps a baseline", async () => {
    const product = await createProduct(unique("shop"));
    const row = await setSpendCeiling(product.id, 200);
    expect(row).toMatchObject({ productId: product.id, capUsd: 200, firedCount: 0 });
    expect(row.baselineAt).not.toBeNull();
    expect(await spendCeilingFor(product.id)).toMatchObject({ capUsd: 200 });
  });

  it("null clears the cap without losing the row or its baseline", async () => {
    const product = await createProduct(unique("shop"));
    const first = await setSpendCeiling(product.id, 200);
    const cleared = await setSpendCeiling(product.id, null);
    expect(cleared.capUsd).toBeNull();
    expect(cleared.baselineAt).toBe(first.baselineAt);
  });
});

describe("refreshSpendCeiling", () => {
  it("is a no-op for a product with no ceiling row", async () => {
    const product = await createProduct(unique("shop"));
    expect(await refreshSpendCeiling(product.id)).toBeNull();
  });

  it("sums the trailing seven days, not everything ever charged", async () => {
    const product = await createProduct(unique("shop"));
    await setSpendCeiling(product.id, 100);
    const now = Date.parse("2026-09-22T12:00:00.000Z");
    await recordSpend({
      source: "eval",
      productId: product.id,
      costUsd: 30,
      label: "eval",
      at: iso(now - 2 * DAY_MS),
    });
    await recordSpend({
      source: "eval",
      productId: product.id,
      costUsd: 900,
      label: "eval",
      at: iso(now - 10 * DAY_MS),
    });

    const refreshed = await refreshSpendCeiling(product.id, iso(now));
    expect(refreshed?.readingUsd).toBe(30);
  });

  it("crossing the cap is visible on the very next refresh", async () => {
    const product = await createProduct(unique("shop"));
    await setSpendCeiling(product.id, 50);
    const now = Date.parse("2026-09-22T12:00:00.000Z");
    await recordSpend({
      source: "eval",
      productId: product.id,
      costUsd: 75,
      label: "eval",
      at: iso(now - DAY_MS),
    });
    const refreshed = await refreshSpendCeiling(product.id, iso(now));
    expect(refreshed).toMatchObject({ capUsd: 50, readingUsd: 75 });
  });
});

describe("spendCeilingProductIds", () => {
  it("names every product with a ceiling, and none without", async () => {
    const product = await createProduct(unique("shop"));
    const bare = await createProduct(unique("shop"));
    await setSpendCeiling(product.id, 100);
    const ids = await spendCeilingProductIds();
    expect(ids).toContain(product.id);
    expect(ids).not.toContain(bare.id);
  });
});
