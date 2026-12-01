import { describe, expect, it, vi } from "vitest";

const ticks = vi.hoisted(() => [] as unknown[]);
vi.mock("./health-metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./health-metrics")>()),
  metricsTick: async (opts: unknown) => void ticks.push(opts),
}));

const { healthMetricsClock } = await import("./health-metrics-clock");
const { EVERY_MS } = await import("./health-metrics");
const { currentQueueStatus } = await import("./ready-sweep");
const { currentRules } = await import("./redaction-rules");

describe("the health metrics' clock (AFK-6048)", () => {
  it("sends once a minute, handing the sender the ready sweep's survey and the redaction rules", async () => {
    expect(healthMetricsClock).toMatchObject({ name: "health metrics", everyMs: EVERY_MS, first: EVERY_MS });
    await healthMetricsClock.tick(new Date());
    expect(ticks).toEqual([{ rules: await currentRules(), queue: currentQueueStatus }]);
  });
});
