import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The spend read is one per process (AFK-2978, Verification standard 2.15).
 * Next loads `pace-read.ts` once per bundle: the ready sweep's in
 * instrumentation, and each route's. Loading it twice under
 * `vi.resetModules` makes those two copies; both read one memo, and the pace
 * route's invalidation reaches the sweep's copy. Its own file, because it
 * resets the module registry.
 */
const reads = vi.hoisted(() => ({ n: 0 }));

vi.mock("./store/bound/measures", async (importOriginal) => {
  const real = await importOriginal<typeof import("./store/bound/measures")>();
  return ({
  ...real,
  paceSpend: (...args: Parameters<typeof real.paceSpend>) => {
      reads.n++;
      return real.paceSpend(...args);
    },
});
});

afterEach(() => {
  vi.resetModules();
});

const world = { epics: new Map(), explorations: new Map(), placementsOf: () => new Map() };

async function twoCopies() {
  vi.resetModules();
  const sweep = await import("./pace-read");
  vi.resetModules();
  const route = await import("./pace-read");
  expect(route.readPaces).not.toBe(sweep.readPaces);
  return { sweep, route };
}

describe("the pace's spend read, across bundles", () => {
  it("is read once within its 30 s, whichever copy asks", async () => {
    const { createProduct } = await import("./store/bound/products");
    const product = await createProduct(`Pace copies ${Math.random()}`);
    const { sweep, route } = await twoCopies();
    sweep.invalidatePaceSpend();
    const now = Date.now();
    const before = reads.n;
    await sweep.readPaces([product], world, now);
    await route.readPaces([product], world, now + 1_000);
    await sweep.readPaces([product], world, now + 29_000);
    expect(reads.n - before).toBe(1);
    // Past its 30 s the next read takes it from the ledger again.
    await route.readPaces([product], world, now + 30_000);
    expect(reads.n - before).toBe(2);
  });

  it("forgets it in every copy when one invalidates", async () => {
    const { createProduct } = await import("./store/bound/products");
    const product = await createProduct(`Pace invalidated ${Math.random()}`);
    const { sweep, route } = await twoCopies();
    sweep.invalidatePaceSpend();
    const now = Date.now();
    const before = reads.n;
    await sweep.readPaces([product], world, now);
    // The pace route's POST, in its own bundle.
    route.invalidatePaceSpend();
    await sweep.readPaces([product], world, now + 1_000);
    expect(reads.n - before).toBe(2);
  });
});
