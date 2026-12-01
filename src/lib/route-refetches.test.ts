import http from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { RouteReading } from "./domain/delivery-chains";
import { REFETCH_HEADER } from "./refetch-mark";
import { routeFigures } from "./route-readings-read";
import { checkWindow, refetchesApart } from "./route-holds";
import { BUCKETS, bucketOf, byPeople, isRefetch, judge, judged, MIN_OTHERS, routeRunning, startRouteTimings, takeTallies, tally } from "./route-timings";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";

/**
 * A person's tab fetching again an answer it already draws (AFK-6307):
 * marked by the tab, tallied apart, counted toward Q5 and read past by Q1's
 * and Q2's speeds and by the slower rule, which leaves refetches out only
 * where the install before marked them too.
 */

const PERSON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

function hist(...runs: [n: number, ms: number][]): number[] {
  const h = new Array<number>(BUCKETS).fill(0);
  for (const [n, ms] of runs) h[bucketOf(ms)] += n;
  return h;
}

function reading(over: Partial<RouteReading> & { histogram: number[] }): RouteReading {
  const timed = over.histogram.reduce((a, b) => a + b, 0);
  return { version: "v2", method: "GET", route: "/api/sessions/[id]/details", hour: "2026-11-10T10:00:00.000Z", warm: false, requests: timed, errors: 0, timed, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0, ...over };
}

/** Other routes at their usual times in an hour, so the slower rule can read the board's load in it. */
const crowd = (version: string, hour: string) =>
  Array.from({ length: MIN_OTHERS }, (_, i) => reading({ version, hour, route: `/api/crowd/${i}`, histogram: hist([30, 40 + 10 * i], [2, 160 + 40 * i]) }));

describe("a refetch's request", () => {
  it("is read by its mark, and tallied apart from the looks people wait on", () => {
    expect(isRefetch({ [REFETCH_HEADER]: "1" })).toBe(true);
    expect(isRefetch({})).toBe(false);
    takeTallies();
    const r = { method: "GET", route: "/api/sessions/[id]/details", status: 304, timed: true, note: { statements: 25, bytes: null }, at: Date.parse("2026-11-10T10:01:00.000Z"), warm: false };
    tally({ ...r, ms: 1400, refetch: true }, "v2");
    tally({ ...r, ms: 1300, refetch: true, status: 503 }, "v2");
    tally({ ...r, ms: 120, status: 200 }, "v2");
    const tallies = takeTallies();
    // Its statements are kept as any other's, and its 5xx counts.
    expect(tallies.map((t) => [t.refetch, t.requests, t.errors, t.statements])).toEqual([[true, 2, 1, 50], [false, 1, 0, 25]]);
    // People's, so the read and the check keep it, and so does the gate, for Q5.
    expect(byPeople(tallies)).toHaveLength(2);
    expect(judged(tallies)).toHaveLength(2);
    // The health metrics count every request, and time only the looks people wait on.
    expect(routeRunning().find((t) => t.route === "/api/sessions/[id]/details")).toMatchObject({ requests: 3, errors: 1, timed: 1 });
  });

  it("is marked on the board's server by the header alone, a prefetch's and software's marks first", async () => {
    const port = process.env.PORT;
    const server = http.createServer((_req, res) => res.end("{}"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.PORT = String((server.address() as AddressInfo).port);
    try {
      startRouteTimings();
      takeTallies();
      const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sessions/s1/details`;
      const get = async (headers: Record<string, string>) => await (await fetch(at, { headers: { "user-agent": PERSON, ...headers } })).text();
      await get({});
      await get({ [REFETCH_HEADER]: "1" });
      await get({ [REFETCH_HEADER]: "1" });
      await get({ [REFETCH_HEADER]: "1", "next-router-prefetch": "1" });
      await get({ [REFETCH_HEADER]: "1", "user-agent": "curl/8.7.1" });
      await new Promise((r) => setTimeout(r, 20));
      const tallies = takeTallies().filter((t) => t.route === "/api/sessions/[id]/details");
      expect(tallies.map((t) => [t.refetch, t.prefetch, t.automated, t.requests]).sort()).toEqual([
        [false, false, false, 1],
        [false, false, true, 1],
        [false, true, false, 1],
        [true, false, false, 2],
      ]);
    } finally {
      server.close();
      process.env.PORT = port;
    }
  });
});

describe("judging refetches", () => {
  it("raises no Q1 row on refetches, however slow, and counts their 5xx toward Q5", () => {
    const day = [
      reading({ histogram: hist([40, 100]) }),
      reading({ refetch: true, histogram: hist([40, 1800]), errors: 3 }),
    ];
    const out = judge({ version: "v2", day, life: day, before: null });
    expect(out.map((c) => c.quality)).toEqual(["Q5"]);
    expect(out[0].reading).toMatchObject({ requests: 80, errors: 3 });
  });

  it("reads Q1 on a view's first looks, the slow ones among them, with the refetches beside them left out", () => {
    const day = [
      reading({ histogram: hist([30, 100], [10, 1800]) }),
      reading({ refetch: true, histogram: hist([400, 60]) }),
    ];
    expect(judge({ version: "v2", day, life: day, before: null }).map((c) => [c.quality, c.reading.requests])).toEqual([["Q1", 40]]);
  });

  /** Under v1 the pane answered in 300 ms; under v2 people's looks still do, and its refetches, most of its looks, take 900 ms. */
  const installs = () => {
    const before = [reading({ version: "v1", hour: "2026-11-09T10:00:00.000Z", histogram: hist([100, 300]) }), ...crowd("v1", "2026-11-09T10:00:00.000Z")];
    const life = [reading({ histogram: hist([60, 300]) }), reading({ refetch: true, histogram: hist([140, 900]) }), ...crowd("v2", "2026-11-10T10:00:00.000Z")];
    return { before: { version: "v1", readings: before }, life };
  };

  it("leaves refetches out of the slower rule on both sides where the install before marked them too", () => {
    const { before, life } = installs();
    expect(judge({ version: "v2", day: [], life, before, refetchesApart: true })).toEqual([]);
  });

  it("keeps a marking install's refetches in where the install before tallied its own among people's, like against like", () => {
    const { before, life } = installs();
    expect(judge({ version: "v2", day: [], life, before }).map((c) => [c.kind, c.route])).toEqual([["slower", "/api/sessions/[id]/details"]]);
  });
});

describe("whether the slower rule leaves refetches out", () => {
  const v1 = { version: "v1", started: "2026-11-09T08:00:00.000Z", first: "2026-11-09T08:00:00.000Z", last: "2026-11-09T21:00:00.000Z" };
  const v2 = { version: "v2", started: "2026-11-09T21:49:00.000Z", first: "2026-11-09T21:00:00.000Z", last: "2026-11-10T09:00:00.000Z" };
  const v3 = { version: "v3", started: "2026-11-10T10:00:00.000Z", first: "2026-11-10T10:00:00.000Z", last: "2026-11-10T11:00:00.000Z" };
  const window = async (installs: (typeof v1)[], first: { version: string; started: string } | null, version: string) =>
    await checkWindow({
      version,
      started: () => "2026-11-10T12:00:00.000Z",
      routeInstalls: async () => installs,
      routeReadingsBetween: async () => [],
      firstRefetchInstall: async () => first,
      now: new Date("2026-11-10T12:05:00.000Z"),
    });

  it("keeps them in under the first marking install's first check, before any reading of it is kept", async () => {
    const w = await window([v1], null, "v2");
    expect(w.installs.map((i) => i.version)).toEqual(["v1", "v2"]);
    expect(refetchesApart(v1.started, w.markedFrom ?? null)).toBe(false);
  });

  it("keeps them in under the first marking install once it holds refetch rows, since the install before marked none", async () => {
    const w = await window([v1, v2], { version: "v2", started: v2.started }, "v2");
    expect(w.markedFrom).toBe(v2.started);
    expect(refetchesApart(v1.started, w.markedFrom ?? null)).toBe(false);
  });

  it("leaves them out under the next install, from the marking install's start, even where the install before kept no refetch row", async () => {
    const w = await window([v1, v2, v3], { version: "v2", started: v2.started }, "v4");
    expect(refetchesApart(v2.started, w.markedFrom ?? null)).toBe(true);
    // v3 marked too, though it saw no refetch, so v4 against v3 leaves them out as well.
    expect(refetchesApart(v3.started, w.markedFrom ?? null)).toBe(true);
  });

  it("reads none as marked where no refetch row is kept", async () => {
    expect((await window([v1, v2], null, "v3")).markedFrom).toBeNull();
    expect(refetchesApart(v2.started, null)).toBe(false);
  });
});

describe("refetches in the store and the read", () => {
  it("keeps them in route_refetches, hands them back marked, prunes them and names the first install that held one", async () => {
    const store = openStore(TEST_DB);
    const version = `rf-${Math.random().toString(36).slice(2)}`;
    const t = { ...reading({ version, histogram: hist([3, 40]) }), started: "2000-01-01T00:00:00.000Z" };
    await store.addRouteTallies([t, { ...t, refetch: true }]);
    const rows = await store.routeReadingsOf([version]);
    expect(rows.map((r) => [r.refetch, r.prefetch, r.automated, r.requests])).toEqual([[false, false, false, 3], [true, false, false, 3]]);
    expect((await store.routeReadingsBetween(t.hour, "2026-11-10T11:00:00.000Z")).filter((r) => r.version === version && r.refetch)).toHaveLength(1);
    expect(await store.firstRefetchInstall()).toEqual({ version, started: "2000-01-01T00:00:00.000Z" });
    await store.pruneRouteReadings("2026-11-10T11:00:00.000Z");
    expect(await store.routeReadingsOf([version])).toEqual([]);
  });

  it("hands refetches back apart, so each route's p95 is the one Q1 judges", () => {
    const f = routeFigures([reading({ histogram: hist([20, 100]) }), reading({ refetch: true, histogram: hist([200, 1800]) })]);
    expect(f.routes).toEqual([expect.objectContaining({ requests: 20, timed: 20 })]);
    expect(f.routes[0].p95).toBeLessThan(200);
    expect(f.refetches).toEqual([{ version: "v2", routes: [expect.objectContaining({ requests: 200 })] }]);
  });
});

afterAll(() => takeTallies());
