import { afterEach, describe, expect, it, vi } from "vitest";
// Its modules load inside each test, after the suite's setup would wire the Inbox's summary, so the file wires it as the boot does (AFK-6495).
import "./inbox-wire";

/**
 * Plan's kept reading is one per process (AFK-1832, Verification
 * standard 2.15). Next loads `plan-kept.ts` once per bundle: the journey
 * route's, Plan's route's and the pace route's. Loading it twice under
 * `vi.resetModules` makes two such copies; both read one reading, so what
 * one keeps the other answers with, and one's forgetting reaches the other.
 * Its own file, because it resets the module registry.
 */
/** Each product's Roadmaps worked out, so a refresh an earlier try left on its way counts against nobody's. */
const reads = vi.hoisted(() => ({ of: new Map<string, number>() }));
const readsOf = (productId: string) => reads.of.get(productId) ?? 0;

vi.mock("./plan-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("./plan-read")>();
  return {
    ...real,
    readPlan: (...args: Parameters<typeof real.readPlan>) => {
      reads.of.set(args[0], readsOf(args[0]) + 1);
      return real.readPlan(...args);
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

/**
 * Held at the start of an orders bucket (AFK-3469): a reading stands no
 * longer than the shared orders' bucket it read, so a test straddling the
 * bucket's end would find its reading's time up and work out another.
 */
async function holdClock() {
  const { ORDERS_KEEP_MS } = await import("./order-read");
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now - (now % ORDERS_KEEP_MS) + ORDERS_KEEP_MS);
}

/**
 * What the first Roadmap a process works out writes, made first (AFK-3469):
 * the local cell's row, made the first time anything asks for it. Its write
 * would land after the reading read `cells`, outdate it at once, and start a
 * second refresh at the next look.
 */
async function madeFirst() {
  await (await import("./capacity")).localCell();
}

async function twoCopies() {
  vi.resetModules();
  const journey = await import("./plan-kept");
  vi.resetModules();
  const page = await import("./plan-kept");
  expect(page.keptPlan).not.toBe(journey.keptPlan);
  return { journey, page };
}

describe("the Roadmap's kept reading, across bundles", () => {
  // Two loads of the module graph, cold, took past the 15 s default under the lander's load (AFK-3469).
  it("is the one reading every copy answers with, worked out once", { timeout: 60_000 }, async () => {
    const { createProduct } = await import("./store/bound/products");
    const product = await createProduct(`Kept copies ${Math.random()}`);
    await madeFirst();
    const { journey, page } = await twoCopies();
    await holdClock();
    journey.forgetPlanReadings();
    // The pace's PUT keeps a reading through one copy…
    const written = await page.planAfterWrite(product.id);
    expect(readsOf(product.id)).toBe(1);
    // …and the journey's copy answers with that very reading, and its orders, working none out.
    expect(await journey.keptPlan(product.id)).toBe(written);
    expect(await journey.keptOrders(product.id)).toBe(await page.keptOrders(product.id));
    // A look that found the reading outdated would have started a refresh: wait for any, so none lands after the count.
    await journey.freshenPlan(product.id);
    expect(readsOf(product.id)).toBe(1);
  });

  it("is forgotten in every copy when one forgets it", { timeout: 60_000 }, async () => {
    const { createProduct } = await import("./store/bound/products");
    const product = await createProduct(`Kept forgotten ${Math.random()}`);
    await madeFirst();
    const { journey, page } = await twoCopies();
    await holdClock();
    await journey.freshenPlan(product.id);
    const kept = await page.keptPlan(product.id);
    const before = readsOf(product.id);
    page.forgetPlanReadings();
    // Nothing kept in either copy now, so the other's first look works one out afresh.
    const again = await journey.keptPlan(product.id);
    expect(readsOf(product.id) - before).toBe(1);
    expect(again).not.toBe(kept);
  });
});
