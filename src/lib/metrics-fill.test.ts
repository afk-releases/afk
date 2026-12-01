import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fillMetrics, forgetMetricsFill, keepToday, METRICS_FILL_EVERY_MS, type FillReads } from "./metrics-fill";

/**
 * Metrics' fill (AFK-3862): every scope a person opens Metrics at, read one
 * after another behind each start and each turn of the installation's day.
 */
function reads(fail = () => false, keeps = () => 0) {
  const asked: (string | null)[] = [];
  let running = 0;
  let most = 0;
  const r: FillReads = {
    read: async ({ scope }) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((res) => setTimeout(res, 1));
      running -= 1;
      if (fail()) throw new Error("statement timeout");
      asked.push(scope ? `${scope.kind} ${scope.name} ${scope.productIds.join(",")}` : null);
    },
    kept: keeps,
    products: async () => [
      { id: "p1", name: "Shop", clientId: "c1", status: "active" },
      { id: "p2", name: "Till", clientId: "c1", status: "active" },
      { id: "p3", name: "Old", clientId: "c2", status: "archived" },
    ],
    clients: async () => [
      { id: "c1", name: "Example client" },
      { id: "c2", name: "Gone client" },
    ],
  };
  return { r, asked, most: () => most };
}

beforeEach(() => forgetMetricsFill());
afterEach(() => vi.useRealTimers());

describe("fillMetrics", () => {
  it("reads All, each live product and each client with one, one at a time", async () => {
    const { r, asked, most } = reads();
    expect(await fillMetrics(new Date("2026-11-16T09:00:00Z"), r)).toBe(true);
    expect(asked).toEqual([null, "product Shop p1", "product Till p2", "client Example client p1,p2"]);
    expect(most()).toBe(1);
  });

  it("fills once a day, and again once the installation's day turns", async () => {
    const { r, asked } = reads();
    await fillMetrics(new Date("2026-11-16T09:00:00Z"), r);
    expect(await fillMetrics(new Date("2026-11-16T22:00:00Z"), r)).toBe(false);
    expect(asked).toHaveLength(4);
    expect(await fillMetrics(new Date("2026-11-17T09:00:00Z"), r)).toBe(true);
    expect(asked).toHaveLength(8);
  });

  it("joins a fill under way rather than starting another", async () => {
    const { r, asked } = reads();
    const now = new Date("2026-11-16T09:00:00Z");
    const [a, b] = await Promise.all([fillMetrics(now, r), fillMetrics(now, r)]);
    expect([a, b]).toEqual([true, false]);
    expect(asked).toHaveLength(4);
  });

  it("tries a failed fill again after a gap that doubles (rule 2.35)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let failing = true;
    const { r } = reads(() => failing);
    const t0 = Date.now();
    const at = (ms: number) => new Date(t0 + ms);
    expect(await fillMetrics(at(0), r)).toBe(false);
    vi.setSystemTime(t0 + METRICS_FILL_EVERY_MS - 1000);
    expect(await fillMetrics(at(METRICS_FILL_EVERY_MS - 1000), r)).toBe(false);
    // Ten minutes on it tries again, and fails again: the next gap is twenty.
    vi.setSystemTime(t0 + METRICS_FILL_EVERY_MS + 1000);
    expect(await fillMetrics(at(METRICS_FILL_EVERY_MS + 1000), r)).toBe(false);
    failing = false;
    vi.setSystemTime(t0 + 2 * METRICS_FILL_EVERY_MS + 2000);
    expect(await fillMetrics(at(2 * METRICS_FILL_EVERY_MS + 2000), r)).toBe(false);
    vi.setSystemTime(t0 + 3 * METRICS_FILL_EVERY_MS + 2000);
    expect(await fillMetrics(at(3 * METRICS_FILL_EVERY_MS + 2000), r)).toBe(true);
  });

  it("tries a failed fill that kept new parts again at the next tick, and doubles the gap only once a try keeps none (AFK-8041)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let kept = 0;
    let gaining = true;
    // Each try keeps a part before it fails, as a cold week read a day at a time does, until gaining stops.
    const { r } = reads(
      () => {
        if (gaining) kept += 1;
        return true;
      },
      () => kept,
    );
    const t0 = Date.now();
    const at = (ms: number) => (vi.setSystemTime(t0 + ms), new Date(t0 + ms));
    expect(await fillMetrics(at(0), r)).toBe(false);
    // No gap: the next tick tries again.
    expect(await fillMetrics(at(1000), r)).toBe(false);
    gaining = false;
    // This try keeps nothing new, so it waits ten minutes, then twenty.
    expect(await fillMetrics(at(2000), r)).toBe(false);
    const asked = vi.fn(r.read);
    const watched = { ...r, read: asked };
    expect(await fillMetrics(at(2000 + METRICS_FILL_EVERY_MS - 1000), watched)).toBe(false);
    expect(asked).not.toHaveBeenCalled();
    expect(await fillMetrics(at(2000 + METRICS_FILL_EVERY_MS + 1000), watched)).toBe(false);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(await fillMetrics(at(3000 + 2 * METRICS_FILL_EVERY_MS), watched)).toBe(false);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("is one fill across two copies of the module, as the boot's and the clock's imports may load it (rule 2.15)", async () => {
    vi.resetModules();
    const one = await import("./metrics-fill");
    vi.resetModules();
    const two = await import("./metrics-fill");
    expect(one).not.toBe(two);
    const { r, asked } = reads();
    const now = new Date("2026-11-16T09:00:00Z");
    // A call from the other copy while the fill runs joins it, and afterwards reads the same day as filled.
    expect(await Promise.all([one.fillMetrics(now, r), two.fillMetrics(now, r)])).toEqual([true, false]);
    expect(asked).toHaveLength(4);
    expect(await two.fillMetrics(new Date("2026-11-16T22:00:00Z"), r)).toBe(false);
    expect(asked).toHaveLength(4);
  });
});

describe("keepToday (AFK-8511)", () => {
  it("reads All once at each tick between the day's fills, and nothing before the day's fill has answered", async () => {
    const { r, asked } = reads();
    const morning = new Date("2026-11-16T09:00:00Z");
    expect(await keepToday(morning, r)).toBe(false);
    expect(asked).toEqual([]);
    await fillMetrics(morning, r);
    asked.length = 0;
    expect(await keepToday(new Date("2026-11-16T09:10:00Z"), r)).toBe(true);
    expect(asked).toEqual([null]);
    // Once the day turns, the day's fill comes first.
    expect(await keepToday(new Date("2026-11-17T09:00:00Z"), r)).toBe(false);
  });

  it("logs a failed read and throws nothing, so the clock tries again at its next tick", async () => {
    let failing = false;
    const { r } = reads(() => failing);
    await fillMetrics(new Date("2026-11-16T09:00:00Z"), r);
    failing = true;
    expect(await keepToday(new Date("2026-11-16T09:10:00Z"), r)).toBe(false);
  });
});
