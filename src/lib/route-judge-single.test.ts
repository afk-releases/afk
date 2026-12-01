import { describe, expect, it } from "vitest";
import type { RouteReading } from "./domain/delivery-chains";
import { routeRow } from "./finding-words";
import { BUCKETS, bucketOf, judge, judged, singleSlow, speedWindows } from "./route-judge";

// One person's slow request to a route too quiet for a p95 (AFK-4640).

const hour = (h: number) => new Date(Date.UTC(2026, 10, 3, h)).toISOString();

/** `fast` requests at 120 ms and `slow` at `ms`, in one hour, with the slow count AFK-2213 keeps against the target. */
function looks(route: string, h: number, fast: number, slow: number, opts: { method?: string; ms?: number; slowCount?: number; warm?: boolean; prefetch?: boolean; automated?: boolean } = {}): RouteReading {
  const histogram = new Array<number>(BUCKETS).fill(0);
  histogram[bucketOf(120)] += fast;
  histogram[bucketOf(opts.ms ?? 45_000)] += slow;
  const n = fast + slow;
  return {
    version: "v",
    method: opts.method ?? "POST",
    route,
    hour: hour(h),
    warm: opts.warm ?? false,
    prefetch: opts.prefetch,
    automated: opts.automated,
    requests: n,
    errors: 0,
    timed: n,
    histogram,
    counted: 0,
    statements: 0,
    statementsMax: 0,
    bytes: 0,
    bytesMax: 0,
    slow: opts.slowCount ?? slow,
  };
}

const check = (day: RouteReading[]) => judge({ version: "v", day: judged(day), life: judged(day), before: null, single: true });

describe("a route too quiet for a p95 judged on one slow request (AFK-4640)", () => {
  it("raises Q2's row on one POST over 2 s among 3 looks, and Q1's on one GET over 1 s", () => {
    expect(check([looks("/api/release", 7, 2, 1)])).toEqual([
      expect.objectContaining({ method: "POST", route: "/api/release", kind: "target", quality: "Q2", reading: expect.objectContaining({ target: 2_000, single: { ms: expect.any(Number), looks: 3 }, slowMark: { hour: hour(7), slow: 1 } }) }),
    ]);
    const [c] = check([looks("/api/releases", 7, 0, 1, { method: "GET", ms: 1_400 })]);
    expect(c).toMatchObject({ quality: "Q1", reading: { target: 1_000, single: { looks: 1 } } });
    // About: the middle of the slowest look's bucket, within 19% of it.
    expect(c.reading.single!.ms).toBeGreaterThan(1_400 * 0.85);
    expect(c.reading.single!.ms).toBeLessThan(1_400 * 1.15);
  });

  it("words a request just over its target on the target's far side, though its bucket straddles it", () => {
    const words = (method: string, ms: number) => {
      const [c] = check([looks("/api/x", 7, 0, 1, { method, ms })]);
      return { ms: c.reading.single!.ms, row: routeRow({ ...c, key: "x", since: null, flag: c.kind, owner: "tech_lead" }, "afk", true) };
    };
    const post = words("POST", 2_010);
    expect(post.ms).toBeGreaterThan(2_000);
    expect(post.row).toMatch(/^POST \/api\/x took about 2,0\d\d ms on one person's request, over its 2 s target\./);
    const get = words("GET", 1_010);
    expect(get.ms).toBeGreaterThan(1_000);
    expect(get.row).toMatch(/^GET \/api\/x took about 1,0\d\d ms on one person's request, over its 1 s target\./);
  });

  it("raises nothing where no look was over target, judged by the exact slow count", () => {
    // 1.9 s on a POST is within Q2: the histogram's bucket reaches past 2 s, the slow count says it wasn't.
    expect(check([looks("/api/release", 7, 2, 1, { ms: 1_900, slowCount: 0 })])).toEqual([]);
    expect(check([looks("/api/release", 7, 5, 0)])).toEqual([]);
  });

  it("raises nothing where a row was kept without its slow count", () => {
    const old = { ...looks("/api/release", 7, 2, 1), slow: null };
    expect(check([old])).toEqual([]);
  });

  it("judges 19 looks on the slow one, and from 20 looks judges the p95 as before", () => {
    expect(check([looks("/api/release", 7, 18, 1)])).toHaveLength(1);
    // 20 looks, one slow: the p95 is within target, so nothing stands.
    expect(check([looks("/api/release", 7, 19, 1)])).toEqual([]);
    // 20 looks, two slow: the p95 is over, and the row is a p95 row.
    expect(check([looks("/api/release", 7, 18, 2)])).toEqual([
      expect.objectContaining({ quality: "Q2", reading: expect.not.objectContaining({ single: expect.anything() }) }),
    ]);
  });

  it("clears once a later hour holds only looks within target, and stands while the slow look's own hour is the newest", () => {
    expect(check([looks("/api/release", 7, 0, 1), looks("/api/release", 8, 1, 0)])).toEqual([]);
    // A fast look in the slow look's own hour: nothing says which came last.
    expect(check([looks("/api/release", 7, 1, 1)])).toHaveLength(1);
    // A slow look after a fast hour stands.
    expect(check([looks("/api/release", 7, 1, 0), looks("/api/release", 8, 0, 1)])).toHaveLength(1);
  });

  it("leaves the warm-up, prefetches and software's requests out", () => {
    expect(check([looks("/api/release", 7, 0, 1, { warm: true })])).toEqual([]);
    expect(check([looks("/api/release", 7, 0, 1, { method: "GET", prefetch: true })])).toEqual([]);
    expect(check([looks("/api/release", 7, 0, 1, { automated: true })])).toEqual([]);
    // A person's fast look after a script's slow one clears nothing, and raises nothing either.
    expect(check([looks("/api/release", 7, 0, 1, { automated: true }), looks("/api/release", 7, 1, 0)])).toEqual([]);
  });

  it("is off unless asked, so the targets gate never holds a delivery on one request", () => {
    const day = [looks("/api/release", 7, 2, 1)];
    expect(judge({ version: "v", day, life: day, before: null })).toEqual([]);
  });

  it("reads a pooled window's slow look across installs", () => {
    const earlier = [{ version: "u", readings: [{ ...looks("/api/release", 5, 1, 1), version: "u" }] }];
    const [w] = speedWindows([looks("/api/release", 7, 2, 0)], earlier);
    // The newer install's fast looks came after the slow one: nothing stands.
    expect(singleSlow(w, 2_000)).toBeNull();
    const [x] = speedWindows([], earlier);
    expect(singleSlow(x, 2_000)).toMatchObject({ looks: 2 });
  });
});
