import { describe, expect, it } from "vitest";
import type { RouteReading } from "./domain/delivery-chains";
import { routeFigures } from "./route-readings-read";
import { BUCKETS, bucketOf } from "./route-timings";

function reading(over: Partial<RouteReading> & { n: number; ms: number }): RouteReading {
  const { n, ms, ...rest } = over;
  const histogram = new Array<number>(BUCKETS).fill(0);
  histogram[bucketOf(ms)] = n;
  return {
    version: "v2",
    method: "GET",
    route: "/api/status",
    hour: "2026-10-22T08:00:00.000Z",
    warm: false,
    requests: n,
    errors: 0,
    timed: n,
    histogram,
    counted: 0,
    statements: 0,
    statementsMax: 0,
    bytes: 0,
    bytesMax: 0,
    ...rest,
  };
}

describe("the read's figures (AFK-4642)", () => {
  it("counts the warm-up in routes and byInstall, hands it back on its own too, and leaves prefetches and software's requests out", () => {
    const f = routeFigures([
      reading({ warm: true, n: 10, ms: 2400 }),
      reading({ hour: "2026-10-22T09:00:00.000Z", n: 30, ms: 100 }),
      reading({ warm: true, prefetch: true, n: 50, ms: 3000 }),
      reading({ warm: true, automated: true, n: 70, ms: 3000 }),
      reading({ version: "v1", hour: "2026-10-21T08:00:00.000Z", warm: true, n: 5, ms: 50 }),
    ]);
    expect(f.routes.map((r) => [r.route, r.requests])).toEqual([["/api/status", 45]]);
    expect(f.byInstall.map((i) => [i.version, i.routes[0].requests])).toEqual([["v2", 40], ["v1", 5]]);
    expect(f.byInstall[0].routes[0].p95).toBeGreaterThan(2000);
    expect(f.warmUp.map((i) => [i.version, i.routes[0].requests])).toEqual([["v2", 10], ["v1", 5]]);
    expect(f.prefetches.map((i) => [i.version, i.routes[0].requests])).toEqual([["v2", 50]]);
    expect(f.automated.map((i) => [i.version, i.routes[0].requests])).toEqual([["v2", 70]]);
  });
});
