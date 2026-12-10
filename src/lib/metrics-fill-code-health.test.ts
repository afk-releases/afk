import { beforeEach, describe, expect, it, vi } from "vitest";
import { dayStart } from "./board-calendar";

/**
 * AFK-11279: the fill reads Code health's three records behind each start
 * and each day's turn, as it reads Metrics' others, so a person's look
 * reads only today of them, and never the readings of main standing at the
 * six weeks' start (AFK-13691). The bound reads are logged where they reach
 * the store.
 */

const asked: { name: string; from: string }[] = [];
vi.mock("./store/bound/code-health-readings", async (real) => {
  const mod = await real<typeof import("./store/bound/code-health-readings")>();
  return {
    ...mod,
    codeHealthLandedBetween: async (from: string, to: string) => {
      asked.push({ name: "landed", from });
      return await mod.codeHealthLandedBetween(from, to);
    },
    mainReadingsBetween: async (from: string, to: string) => {
      asked.push({ name: "readings", from });
      return await mod.mainReadingsBetween(from, to);
    },
    mainReadingsStandingAt: async (at: string) => {
      asked.push({ name: "standing", from: at });
      return await mod.mainReadingsStandingAt(at);
    },
  };
});
vi.mock("./store/bound/verify-asks", async (real) => {
  const mod = await real<typeof import("./store/bound/verify-asks")>();
  return {
    ...mod,
    verifyAsksBetween: async (from: string, to: string) => {
      asked.push({ name: "asks", from });
      return await mod.verifyAsksBetween(from, to);
    },
  };
});

const { fillMetrics, forgetMetricsFill } = await import("./metrics-fill");
const { forgetMetricsKept } = await import("./metrics-kept");
const { readMetrics } = await import("./metrics-read");

beforeEach(() => {
  forgetMetricsFill();
  forgetMetricsKept();
  asked.length = 0;
});

describe("Metrics' fill and Code health", () => {
  it("reads the finished part of each record behind the look, so the look reads only today's", async () => {
    const now = new Date();
    const today = dayStart(now).toISOString();
    expect(await fillMetrics(now)).toBe(true);
    for (const name of ["landed", "asks", "readings", "standing"]) expect(asked.some((a) => a.name === name && a.from < today)).toBe(true);
    asked.length = 0;
    await readMetrics({ now: now.toISOString() });
    expect(asked.map((a) => [a.name, a.from]).sort()).toEqual([
      ["asks", today],
      ["landed", today],
      ["readings", today],
    ]);
  });
});
