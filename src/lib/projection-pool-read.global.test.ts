import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Each subscription's dollars a point, its week's and its five hours'
 * (AFK-12487), is read once an hour per process (Verification standard 2.15). Next loads
 * `projection-pool-read.ts` once per bundle: the ready sweep's in
 * instrumentation, and each route's. Loading it twice under
 * `vi.resetModules` makes those two copies; both read one keep. Its own
 * file, because it resets the module registry.
 */
const reads = vi.hoisted(() => ({ n: 0, weeks: 0 }));

vi.mock("./store/bound/limit-readings", async (importOriginal) => {
  const real = await importOriginal<typeof import("./store/bound/limit-readings")>();
  return {
    ...real,
    fiveHourWindowsAt: (...args: Parameters<typeof real.fiveHourWindowsAt>) => {
      reads.n++;
      return real.fiveHourWindowsAt(...args);
    },
    limitWindows: (...args: Parameters<typeof real.limitWindows>) => {
      reads.weeks++;
      return real.limitWindows(...args);
    },
  };
});

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const sweep = await import("./projection-pool-read");
  vi.resetModules();
  const route = await import("./projection-pool-read");
  expect(route.usdPerFiveHourPointOf).not.toBe(sweep.usdPerFiveHourPointOf);
  return { sweep, route };
}

describe("the five-hour rates, across bundles", () => {
  it("are read once within the hour, whichever copy asks, and forgotten by either", async () => {
    const { createAccount } = await import("./store/bound/accounts");
    const sub = await createAccount(`Five-hour copies ${Math.random()}`, `/tmp/five-hour-copies-${Math.random()}.key`);
    const { sweep, route } = await twoCopies();
    route.forgetFiveHourRates();
    const now = Date.now();
    const before = reads.n;
    await sweep.usdPerFiveHourPointOf([sub.id], now);
    await route.usdPerFiveHourPointOf([sub.id], now + 1_000);
    expect(reads.n - before).toBe(1);
    sweep.forgetFiveHourRates();
    await route.usdPerFiveHourPointOf([sub.id], now + 2_000);
    expect(reads.n - before).toBe(2);
  });

  it("read a week's rate once within the hour, whichever copy asks", async () => {
    const { createAccount } = await import("./store/bound/accounts");
    const sub = await createAccount(`Week copies ${Math.random()}`, `/tmp/week-copies-${Math.random()}.key`);
    const { sweep, route } = await twoCopies();
    route.forgetPoolRates();
    const now = Date.now();
    const before = reads.weeks;
    await sweep.usdPerPointOf([sub.id], now);
    await route.usdPerPointOf([sub.id], now + 1_000);
    expect(reads.weeks - before).toBe(1);
  });
});
