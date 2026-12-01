import { describe, expect, it } from "vitest";
import type { DoorReading, RouteHold, RouteReading } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { checkRoutes, type RouteCheckWorld } from "./route-check-sweep";
import { heldReader } from "./route-holds";
import { BUCKETS, bucketOf, MIN_OTHERS } from "./route-timings";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";

/** `n` requests of one route, each taking `ms`, in one hour of one install. */
function reading(version: string, route: string, hour: string, ms: number, n = 40): RouteReading {
  const histogram = new Array<number>(BUCKETS).fill(0);
  histogram[bucketOf(ms)] = n;
  return { version, method: "GET", route, hour, warm: false, requests: n, errors: 0, timed: n, histogram, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0 };
}

/** Other routes at their usual times in one install's hour, enough for the slower rule to read its load (`MIN_OTHERS`). */
function crowd(version: string, hour: string, load = 1): RouteReading[] {
  return Array.from({ length: MIN_OTHERS }, (_, i) => reading(version, `/api/crowd/${i}`, hour, (40 + 10 * i) * load, 30));
}

/**
 * The check over the store's flags, across an Install now (AFK-2415): install
 * A's server started at 08:00, B's at 12:00. `install()` replaces A's server
 * with B's; the owner is away, paused or live as `owner.now` says.
 */
function installsWorld() {
  const store = openStore(TEST_DB);
  const id = Math.random().toString(36).slice(2);
  const [A, B] = [`a-${id}`, `b-${id}`];
  const installs = [
    { version: A, started: "2026-10-22T08:00:00.000Z", first: "2026-10-22T08:00:00.000Z", last: "2026-10-22T11:00:00.000Z" },
    { version: B, started: "2026-10-22T12:00:00.000Z", first: "2026-10-22T12:00:00.000Z", last: "2026-10-22T14:00:00.000Z" },
  ];
  const running = { version: A };
  const readings: RouteReading[] = [];
  const door: DoorReading[] = [];
  const woke: string[] = [];
  const owner = { now: "away" as "away" | "paused" };
  /** `<install> <commit>` for each install that carries a landed commit (AFK-10766). */
  const carried = new Set<string>();
  const w: RouteCheckWorld = {
    version: () => running.version,
    started: () => installs.find((i) => i.version === running.version)!.started,
    // As the store reads them: only installs that have served something yet.
    routeInstalls: async () => installs.filter((i) => i.version === A || running.version === B),
    routeReadingsOf: async (versions) => readings.filter((r) => versions.includes(r.version)),
    routeReadingsBetween: async (from, to) => readings.filter((r) => r.hour >= from && r.hour < to),
    doorReadingsSince: async (fromIso) => door.filter((r) => r.hour >= fromIso),
    openRouteFlags: async () => (await store.openRouteFlags()).filter((f) => f.version === A || f.version === B),
    noteRouteFlag: store.noteRouteFlag,
    routeHolds: store.routeHolds,
    liftRouteHold: store.liftRouteHold,
    carries: async (running, landed) => carried.has(`${running} ${landed}`),
    carryRouteFlag: store.carryRouteFlag,
    clearRouteFlags: store.clearRouteFlags,
    claimRouteFlags: store.claimRouteFlags,
    unclaimRouteFlags: store.unclaimRouteFlags,
    pruneRouteReadings: async () => {},
    afkProduct: async () => ({ id: "afk", rolesOn: ["ops_manager"] }) as unknown as Product,
    qualityTargets: async () => ({ ok: false, why: "none" }),
    tell: async (_p, _job, say, untell) => {
      const said = await say();
      if (!said) return "dropped";
      if (owner.now === "paused") {
        await untell();
        return "refused";
      }
      woke.push(said.message);
      return "woke";
    },
  };
  const flagsOf = async (version: string) => (await store.openRouteFlags()).filter((f) => f.version === version);
  return {
    w,
    store,
    A,
    B,
    readings,
    door,
    woke,
    owner,
    carried,
    flagsOf,
    install: () => void (running.version = B),
    /** One of B's routes read at `ms` now, in place of what it read. */
    reads: (route: string, ms: number, n = 40) => {
      for (let i = readings.length - 1; i >= 0; i--) if (readings[i].version === B && readings[i].route === route) readings.splice(i, 1);
      readings.push(reading(B, route, "2026-10-22T12:00:00.000Z", ms, n));
    },
  };
}

const at = (hhmm: string) => new Date(`2026-10-22T${hhmm}:00.000Z`);

describe("a route already told, across an Install now (AFK-2415)", () => {
  it("carries a row told under A and standing when B started onto B's rise, stamp and all, and tells nobody", async () => {
    const t = installsWorld();
    t.readings.push(reading(t.A, "/api/releases", "2026-10-22T09:00:00.000Z", 1800));
    expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 1, reached: 1 });
    const [told] = await t.flagsOf(t.A);
    expect(told).toMatchObject({ kind: "target", quality: "Q1", since: "2026-10-22T09:30:00.000Z", wokenRole: "ops_manager" });

    // B's first check, in its warm-up: B has nothing to judge, so A's row
    // clears, and A's looks pooled under B carry it on (AFK-3247).
    t.install();
    expect(await checkRoutes(t.w, at("12:05"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.flagsOf(t.A)).toEqual([]);
    expect(await t.flagsOf(t.B)).toEqual([expect.objectContaining({ since: told.since, wokenAt: told.wokenAt, reading: expect.objectContaining({ pooled: { looks: 40, before: 1 } }) })]);

    // The route rises over Q1 under B, as it stood under A.
    t.reads("/api/releases", 1800);
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.flagsOf(t.B)).toEqual([
      expect.objectContaining({ version: t.B, kind: "target", quality: "Q1", since: told.since, seenAt: "2026-10-22T12:50:00.000Z", wokenRole: "ops_manager", wokenAt: told.wokenAt }),
    ]);
    expect(await checkRoutes(t.w, at("12:55"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(1);
  });

  it("tells a route within Q1 under A and over it under B, once", async () => {
    const t = installsWorld();
    t.readings.push(reading(t.A, "/api/status", "2026-10-22T09:00:00.000Z", 100));
    expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 0, reached: 0 });
    t.install();
    t.reads("/api/status", 1800);
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 1, reached: 1 });
    expect(await checkRoutes(t.w, at("12:55"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(1);
    expect(t.woke[0]).toContain("GET /api/status (Q1): over its target");
    expect(await t.flagsOf(t.B)).toContainEqual(expect.objectContaining({ kind: "target", since: "2026-10-22T12:50:00.000Z", wokenRole: "ops_manager" }));
  });

  it("tells under B a route over Q1 under A that was never told there, its owner paused", async () => {
    const t = installsWorld();
    t.readings.push(reading(t.A, "/api/releases", "2026-10-22T09:00:00.000Z", 1800));
    t.owner.now = "paused";
    expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 1, reached: 0 });
    t.install();
    t.owner.now = "away";
    t.reads("/api/releases", 1800);
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 1, reached: 1 });
    expect(t.woke).toEqual([expect.stringContaining("GET /api/releases (Q1): over its target")]);
  });

  it("tells under B a route whose row under A cleared before B started", async () => {
    const t = installsWorld();
    t.readings.push(reading(t.A, "/api/releases", "2026-10-22T09:00:00.000Z", 1800));
    expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 1, reached: 1 });
    t.readings.splice(0, 1, reading(t.A, "/api/releases", "2026-10-22T09:00:00.000Z", 100));
    expect(await checkRoutes(t.w, at("11:30"))).toEqual({ standing: 0, reached: 0 });
    t.install();
    t.reads("/api/releases", 1800);
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 1, reached: 1 });
    expect(t.woke).toHaveLength(2);
  });

  it("tells a slower row under B whatever A's target row was, and still carries the target row", async () => {
    const t = installsWorld();
    // The slower rule reads 50 requests or more under each install.
    t.readings.push(reading(t.A, "/api/releases", "2026-10-22T09:00:00.000Z", 1800, 60), ...crowd(t.A, "2026-10-22T09:00:00.000Z"));
    expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 1, reached: 1 });
    t.install();
    t.reads("/api/releases", 6000, 60);
    t.readings.push(...crowd(t.B, "2026-10-22T12:00:00.000Z"));
    // Judged slower only once the hour is over (AFK-3536).
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 1, reached: 0 });
    expect(await checkRoutes(t.w, at("13:05"))).toEqual({ standing: 2, reached: 1 });
    expect(t.woke).toHaveLength(2);
    expect(t.woke[1]).toContain(`GET /api/releases (Q1): slower than under ${t.A}`);
    expect(t.woke[1]).not.toContain("over its target");
    expect(await t.flagsOf(t.B)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "target", since: "2026-10-22T09:30:00.000Z" }),
        expect.objectContaining({ kind: "slower", since: "2026-10-22T13:05:00.000Z", wokenRole: "ops_manager" }),
      ]),
    );
  });

  it("tells once when the carried row clears and is back over an hour later within B (AFK-2138)", async () => {
    const t = installsWorld();
    t.readings.push(reading(t.A, "/api/releases", "2026-10-22T09:00:00.000Z", 1800));
    await checkRoutes(t.w, at("09:30"));
    t.install();
    t.reads("/api/releases", 1800);
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 1, reached: 0 });

    t.reads("/api/releases", 100);
    expect(await checkRoutes(t.w, at("13:00"))).toEqual({ standing: 0, reached: 0 });

    // Back 70 minutes after it cleared: a new spell, told once, and not carried again.
    t.reads("/api/releases", 1800);
    expect(await checkRoutes(t.w, at("14:10"))).toEqual({ standing: 1, reached: 1 });
    expect(await checkRoutes(t.w, at("14:15"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(2);
    expect(t.woke[1]).toContain("GET /api/releases (Q1): over its target");
    expect(await t.flagsOf(t.B)).toEqual([expect.objectContaining({ since: "2026-10-22T14:10:00.000Z", wokenRole: "ops_manager" })]);
  });
});

/** `fast` requests at 100 ms and `slow` at 1,800 ms, in one hour of one install, with the slow count AFK-2213 keeps. */
function mixed(version: string, route: string, hour: string, fast: number, slow: number): RouteReading {
  const histogram = new Array<number>(BUCKETS).fill(0);
  histogram[bucketOf(100)] += fast;
  histogram[bucketOf(1800)] += slow;
  const n = fast + slow;
  return { version, method: "GET", route, hour, warm: false, requests: n, errors: 0, timed: n, histogram, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0, slow };
}

/**
 * The check over the store's flags across any number of installs on 22 Oct
 * (AFK-3247): install i's server started at 06:00 + 3 h × i. `run(i)` makes
 * install i the running one. `stored` lists installs as the store does, only
 * those with readings kept, so the running one is missing until its first
 * flush (AFK-7383); `owner.now` pauses the owner, refusing the wake.
 */
function quietWorld(count: number, { stored = false } = {}) {
  const store = openStore(TEST_DB);
  const id = Math.random().toString(36).slice(2);
  const versions = Array.from({ length: count }, (_, i) => `x${i}-${id}`);
  const hourAt = (h: number) => new Date(Date.UTC(2026, 9, 22, h)).toISOString();
  const installs = versions.map((version, i) => ({ version, started: hourAt(6 + 3 * i), first: hourAt(6 + 3 * i), last: hourAt(8 + 3 * i) }));
  const running = { index: 0 };
  const readings: RouteReading[] = [];
  const woke: string[] = [];
  const owner = { now: "away" as "away" | "paused" };
  const mine = (f: { version: string }) => versions.includes(f.version);
  const w: RouteCheckWorld = {
    version: () => versions[running.index],
    started: () => installs[running.index].started,
    routeInstalls: async () => installs.slice(0, running.index + 1).filter((i) => !stored || readings.some((r) => r.version === i.version)),
    routeReadingsOf: async (vs) => readings.filter((r) => vs.includes(r.version)),
    routeReadingsBetween: async (from, to) => readings.filter((r) => r.hour >= from && r.hour < to),
    doorReadingsSince: async () => [],
    openRouteFlags: async () => (await store.openRouteFlags()).filter(mine),
    noteRouteFlag: store.noteRouteFlag,
    routeHolds: async () => [],
    liftRouteHold: async () => false,
    carries: async () => false,
    carryRouteFlag: store.carryRouteFlag,
    clearRouteFlags: store.clearRouteFlags,
    claimRouteFlags: store.claimRouteFlags,
    unclaimRouteFlags: store.unclaimRouteFlags,
    pruneRouteReadings: async () => {},
    afkProduct: async () => ({ id: "afk", rolesOn: ["tech_lead"] }) as unknown as Product,
    qualityTargets: async () => ({ ok: false, why: "none" }),
    tell: async (_p, _job, say, untell) => {
      const said = await say();
      if (!said) return "dropped";
      if (owner.now === "paused") {
        await untell();
        return "refused";
      }
      woke.push(said.message);
      return "woke";
    },
  };
  const open = async () => (await store.openRouteFlags()).filter(mine);
  return { w, v: versions, readings, woke, owner, open, run: (i: number) => void (running.index = i), hourAt };
}

describe("a route nobody has opened since it was judged (AFK-3536)", () => {
  const slowerOf = async (t: ReturnType<typeof installsWorld>) => (await t.flagsOf(t.B)).filter((f) => f.kind === "slower");

  it("raises nothing and tells nobody while only other routes' looks come in, and still raises its next slow hour", async () => {
    const t = installsWorld();
    for (const h of ["09", "10"]) t.readings.push(reading(t.A, "/api/releases", `2026-10-22T${h}:00:00.000Z`, 1000, 60), ...crowd(t.A, `2026-10-22T${h}:00:00.000Z`));
    await checkRoutes(t.w, at("11:05"));
    t.install();
    // Just under its line at the board's load: half again 1,000 ms times the load.
    t.reads("/api/releases", 1600, 60);
    t.readings.push(...crowd(t.B, "2026-10-22T12:00:00.000Z", 1.1));
    await checkRoutes(t.w, at("13:05"));
    expect(await slowerOf(t)).toEqual([]);
    const told = t.woke.length;
    // Later hours of half the other routes alone, at a load unlike their
    // own: fitted with them, the route's levels move and its 12:00 hour
    // reads quieter, which would put it over its line.
    for (const h of ["13", "14", "15"]) {
      t.readings.push(...crowd(t.B, `2026-10-22T${h}:00:00.000Z`, 3).slice(0, 5));
      await checkRoutes(t.w, at(`${Number(h) + 1}:05`));
      expect(await slowerOf(t)).toEqual([]);
    }
    expect(t.woke).toHaveLength(told);
    // A slow hour of its own is a new look, and raises it once.
    t.readings.push(reading(t.B, "/api/releases", "2026-10-22T16:00:00.000Z", 3000, 60), ...crowd(t.B, "2026-10-22T16:00:00.000Z"));
    await checkRoutes(t.w, at("17:05"));
    expect(await slowerOf(t)).toEqual([expect.objectContaining({ route: "/api/releases" })]);
    expect(t.woke.slice(told).join("\n")).toContain(`GET /api/releases (Q1): slower than under ${t.A}`);
  });
});

describe("a route too quiet for 20 looks under one install (AFK-3247)", () => {
  const R = "/api/overview";

  it("raises one Q1 row on 15 slow looks under each of three installs, told once as a p95", async () => {
    const t = quietWorld(3);
    t.readings.push(mixed(t.v[0], R, t.hourAt(7), 0, 15));
    // 15 looks are too few for a p95: one slow request's row (AFK-4640), told.
    expect(await checkRoutes(t.w, at("08:30"))).toEqual({ standing: 1, reached: 1 });

    t.run(1);
    t.readings.push(mixed(t.v[1], R, t.hourAt(10), 0, 15));
    // Pooled to 30, the same row reads a p95, keeping its spell.
    expect(await checkRoutes(t.w, at("10:30"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke[0]).toContain(`GET ${R} (Q1): over its target on one person's request`);

    t.run(2);
    expect(await checkRoutes(t.w, at("12:05"))).toEqual({ standing: 1, reached: 0 });
    t.readings.push(mixed(t.v[2], R, t.hourAt(13), 0, 15));
    expect(await checkRoutes(t.w, at("13:30"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(1);
    expect(await t.open()).toEqual([expect.objectContaining({ version: t.v[2], since: "2026-10-22T08:30:00.000Z", reading: expect.objectContaining({ pooled: { looks: 30, before: 1 } }) })]);
  });

  it("judges a route with 20 looks under the running install on those alone, as before", async () => {
    const t = quietWorld(2);
    t.readings.push(mixed(t.v[0], R, t.hourAt(7), 0, 15));
    t.run(1);
    t.readings.push(mixed(t.v[1], R, t.hourAt(10), 20, 0));
    expect(await checkRoutes(t.w, at("10:30"))).toEqual({ standing: 0, reached: 0 });
    t.readings.push(mixed(t.v[1], R, t.hourAt(11), 0, 20));
    expect(await checkRoutes(t.w, at("11:30"))).toEqual({ standing: 1, reached: 1 });
    expect(await t.open()).toEqual([expect.objectContaining({ version: t.v[1], reading: expect.not.objectContaining({ pooled: expect.anything() }) })]);
  });

  it("clears a route an install fixed once the installs since the fix hold 20 looks within target, and raises nothing under the next", async () => {
    const t = quietWorld(3);
    t.readings.push(mixed(t.v[0], R, t.hourAt(7), 0, 30));
    expect(await checkRoutes(t.w, at("08:30"))).toEqual({ standing: 1, reached: 1 });
    t.run(1);
    t.readings.push(mixed(t.v[1], R, t.hourAt(9), 10, 0));
    // 10 fast looks under the fix: read with the 30 slow ones before it.
    expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 1, reached: 0 });
    t.readings.push(mixed(t.v[1], R, t.hourAt(10), 10, 0));
    expect(await checkRoutes(t.w, at("10:30"))).toEqual({ standing: 0, reached: 0 });
    // The next install reads the fix's 20 looks, never the slow ones before it.
    t.run(2);
    expect(await checkRoutes(t.w, at("12:05"))).toEqual({ standing: 0, reached: 0 });
    t.readings.push(mixed(t.v[2], R, t.hourAt(12), 5, 0));
    expect(await checkRoutes(t.w, at("12:30"))).toEqual({ standing: 0, reached: 0 });
    expect(t.woke).toHaveLength(1);
  });

  it("raises 10 slow looks under a new install beside the last install's 20 fast ones, though an older install's 300 are in the window", async () => {
    const t = quietWorld(3);
    t.readings.push(mixed(t.v[0], R, t.hourAt(7), 300, 0));
    t.run(1);
    t.readings.push(mixed(t.v[1], R, t.hourAt(10), 20, 0));
    t.run(2);
    t.readings.push(mixed(t.v[2], R, t.hourAt(12), 0, 10));
    expect(await checkRoutes(t.w, at("12:30"))).toEqual({ standing: 1, reached: 1 });
    expect(await t.open()).toEqual([expect.objectContaining({ version: t.v[2], reading: expect.objectContaining({ pooled: { looks: 30, before: 1 } }) })]);
  });

  /** Two slow looks at 09:00 on 22 Oct among 10 fast at 08:00 and 10 at 09:00: told at 09:30, cleared by 20 fast at 10:00. */
  async function edge(t: ReturnType<typeof quietWorld>) {
    t.readings.push(mixed(t.v[0], R, t.hourAt(8), 10, 0), mixed(t.v[0], R, t.hourAt(9), 10, 2));
    expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 1, reached: 1 });
    const [told] = await t.open();
    t.readings.push(mixed(t.v[0], R, t.hourAt(10), 20, 0));
    expect(await checkRoutes(t.w, at("10:30"))).toEqual({ standing: 0, reached: 0 });
    return told;
  }
  const nextDay = (hhmm: string) => new Date(`2026-10-23T${hhmm}:00.000Z`);

  it("keeps the spell of a row back only because the window dropped fast looks, and tells nobody (rule 2.17)", async () => {
    const t = quietWorld(1);
    const told = await edge(t);
    // 23 Oct 09:05: the window drops 22 Oct's 08:00 hour, and the p95 falls on the two again.
    expect(await checkRoutes(t.w, nextDay("09:05"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.open()).toEqual([expect.objectContaining({ since: "2026-10-22T09:30:00.000Z", wokenAt: told.wokenAt })]);
    expect(t.woke).toHaveLength(1);
  });

  it("tells a row again where a slow look came after it last stood", async () => {
    const t = quietWorld(1);
    await edge(t);
    t.readings.push(mixed(t.v[0], R, "2026-10-23T08:00:00.000Z", 1, 1));
    expect(await checkRoutes(t.w, nextDay("08:30"))).toEqual({ standing: 1, reached: 1 });
    expect(await t.open()).toEqual([expect.objectContaining({ since: "2026-10-23T08:30:00.000Z" })]);
    expect(t.woke).toHaveLength(2);
  });

  it("carries a row back on the same slow looks two installs after it cleared, and tells nobody", async () => {
    const t = quietWorld(3);
    const told = await edge(t);
    t.run(1);
    expect(await checkRoutes(t.w, at("12:05"))).toEqual({ standing: 0, reached: 0 });
    t.run(2);
    // 23 Oct 09:05, under the third install: its pool reaches back to the first's two slow looks.
    expect(await checkRoutes(t.w, nextDay("09:05"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.open()).toEqual([expect.objectContaining({ version: t.v[2], since: "2026-10-22T09:30:00.000Z", wokenAt: told.wokenAt })]);
    expect(t.woke).toHaveLength(1);
  });
});

describe("an install's first check, before its first flush (AFK-7383)", () => {
  const post = (version: string, route: string, hour: string, slow: number): RouteReading => {
    const r = mixed(version, route, hour, 0, 0);
    r.method = "POST";
    r.histogram[bucketOf(45_000)] += slow;
    return { ...r, requests: slow, timed: slow, slow };
  };

  it("carries the told Q1 and Q2 rows standing at the boot, tells what was never told or slow again since, and nothing at the next check", async () => {
    const t = quietWorld(2, { stored: true });
    const [Q1, Q2, quiet, again] = ["/api/activity", "/api/release", "/api/clients", "/api/models"];
    // Under the first install: a Q1 and a Q2 p95 over target, and one slow look at a quiet route, told at 07:30.
    t.readings.push(mixed(t.v[0], Q1, t.hourAt(7), 0, 30), post(t.v[0], Q2, t.hourAt(7), 30), mixed(t.v[0], again, t.hourAt(7), 0, 1));
    expect(await checkRoutes(t.w, at("07:30"))).toEqual({ standing: 3, reached: 3 });
    // The quiet route's next look is fast, and clears it.
    t.readings.push(mixed(t.v[0], again, t.hourAt(8), 1, 0));
    expect(await checkRoutes(t.w, at("08:05"))).toEqual({ standing: 2, reached: 0 });
    // Another route stands over Q1 untold while its owner is paused.
    t.owner.now = "paused";
    t.readings.push(mixed(t.v[0], quiet, t.hourAt(8), 0, 30));
    expect(await checkRoutes(t.w, at("08:30"))).toEqual({ standing: 3, reached: 0 });
    t.owner.now = "away";
    const told = await t.open();
    // A slow look after the clear, which no check under the first install read.
    t.readings.push(mixed(t.v[0], again, t.hourAt(8), 0, 1));

    // The second install's server starts at 09:00; at 09:00:06 it has flushed nothing.
    t.run(1);
    expect(await checkRoutes(t.w, new Date("2026-10-22T09:00:06.000Z"))).toEqual({ standing: 4, reached: 2 });
    expect(t.woke).toHaveLength(2);
    expect(t.woke[1]).toContain(`GET ${quiet} (Q1)`);
    expect(t.woke[1]).toContain(`GET ${again} (Q1)`);
    expect(t.woke[1]).not.toContain(Q1);
    expect(t.woke[1]).not.toContain(Q2);
    const was = (route: string) => told.find((f) => f.route === route)!;
    const carried = expect.arrayContaining([
      expect.objectContaining({ version: t.v[1], route: Q1, quality: "Q1", since: was(Q1).since, wokenAt: was(Q1).wokenAt }),
      expect.objectContaining({ version: t.v[1], route: Q2, quality: "Q2", since: was(Q2).since, wokenAt: was(Q2).wokenAt }),
      expect.objectContaining({ version: t.v[1], route: quiet, since: "2026-10-22T09:00:06.000Z" }),
      expect.objectContaining({ version: t.v[1], route: again, since: "2026-10-22T09:00:06.000Z" }),
    ]);
    expect(await t.open()).toEqual(carried);

    // Its first flush lists it; the next check tells nothing, and each since stays.
    t.readings.push(mixed(t.v[1], "/api/status", t.hourAt(9), 5, 0));
    expect(await checkRoutes(t.w, at("09:05"))).toEqual({ standing: 4, reached: 0 });
    expect(t.woke).toHaveLength(2);
    expect(await t.open()).toEqual(carried);
  });
});

describe("one person's slow request to a route too quiet for a p95 (AFK-4640)", () => {
  const R = "/api/release";
  const post = (version: string, hour: string, fast: number, slow: number): RouteReading => {
    const r = mixed(version, R, hour, 0, 0);
    r.method = "POST";
    r.histogram[bucketOf(120)] += fast;
    r.histogram[bucketOf(45_000)] += slow;
    return { ...r, requests: fast + slow, timed: fast + slow, slow };
  };

  it("raises Q2's row on one slow POST among three looks, told once in its spell", async () => {
    const t = quietWorld(1);
    t.readings.push(post(t.v[0], t.hourAt(7), 2, 1));
    expect(await checkRoutes(t.w, at("07:30"))).toEqual({ standing: 1, reached: 1 });
    expect(t.woke[0]).toMatch(/POST \/api\/release \(Q2\): over its target on one person's request, about [\d,]+ ms against 2,000 ms, judged alone since the day held too few looks for a p95 \(3, under this install\)\./);
    expect(await checkRoutes(t.w, at("07:35"))).toEqual({ standing: 1, reached: 0 });
    expect(await checkRoutes(t.w, at("07:40"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(1);
    expect(await t.open()).toEqual([expect.objectContaining({ quality: "Q2", since: "2026-10-22T07:30:00.000Z", reading: expect.objectContaining({ single: expect.objectContaining({ looks: 3 }) }) })]);
  });

  it("tells a newer slow request after the tell as a new finding, while the row still stands", async () => {
    const t = quietWorld(1);
    t.readings.push(post(t.v[0], t.hourAt(7), 2, 1));
    expect(await checkRoutes(t.w, at("07:30"))).toEqual({ standing: 1, reached: 1 });
    t.readings.push(post(t.v[0], t.hourAt(8), 0, 1));
    expect(await checkRoutes(t.w, at("08:10"))).toEqual({ standing: 1, reached: 1 });
    // Another in the same hour is newer again.
    t.readings.push(post(t.v[0], t.hourAt(8), 0, 1));
    expect(await checkRoutes(t.w, at("08:20"))).toEqual({ standing: 1, reached: 1 });
    expect(await checkRoutes(t.w, at("08:25"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(3);
    expect(await t.open()).toEqual([expect.objectContaining({ since: "2026-10-22T08:20:00.000Z" })]);
  });

  it("clears on the next person's request under target, and tells a slow one after it within the hour's hold", async () => {
    const t = quietWorld(1);
    t.readings.push(post(t.v[0], t.hourAt(7), 0, 1));
    expect(await checkRoutes(t.w, at("07:30"))).toEqual({ standing: 1, reached: 1 });
    t.readings.push(post(t.v[0], t.hourAt(8), 1, 0));
    expect(await checkRoutes(t.w, at("08:05"))).toEqual({ standing: 0, reached: 0 });
    // 25 minutes after the clear, within the hour that holds a p95 row's spell.
    t.readings.push(post(t.v[0], t.hourAt(8), 0, 1));
    expect(await checkRoutes(t.w, at("08:30"))).toEqual({ standing: 1, reached: 1 });
    expect(t.woke).toHaveLength(2);
  });

  it("leaves software's slow request and a prefetch out, and a person's fast one beside them raises nothing", async () => {
    const t = quietWorld(1);
    t.readings.push({ ...post(t.v[0], t.hourAt(7), 0, 1), automated: true }, { ...post(t.v[0], t.hourAt(7), 0, 1), prefetch: true });
    t.readings.push(post(t.v[0], t.hourAt(7), 1, 0));
    expect(await checkRoutes(t.w, at("07:30"))).toEqual({ standing: 0, reached: 0 });
  });

  it("carries a told row onto the next install on the same slow request, and tells a newer one there", async () => {
    const t = quietWorld(2);
    t.readings.push(post(t.v[0], t.hourAt(7), 1, 1));
    expect(await checkRoutes(t.w, at("07:30"))).toEqual({ standing: 1, reached: 1 });
    t.run(1);
    expect(await checkRoutes(t.w, at("09:05"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.open()).toEqual([expect.objectContaining({ version: t.v[1], since: "2026-10-22T07:30:00.000Z" })]);
    t.readings.push(post(t.v[1], t.hourAt(9), 0, 1));
    expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 1, reached: 1 });
    expect(t.woke).toHaveLength(2);
  });
});

/** `n` of people's requests the front door answered `status`, in one hour (AFK-4641). */
function doorHour(route: string, hour: string, status: number, n: number, method = "GET"): DoorReading {
  const histogram = new Array<number>(BUCKETS).fill(0);
  histogram[bucketOf(status === 504 ? 15_000 : 80)] = n;
  return { hour, method, route, status, automated: false, requests: n, histogram };
}

describe("the front door's 5xx in Q5 (AFK-4641)", () => {
  it("raises a route's Q5 on 5xx the door gave people that afk's server never saw, under the running install alone", async () => {
    const t = installsWorld();
    t.install();
    // The server answered every request it got with a 2xx.
    t.reads("/api/releases", 100);
    // The door gave 504s under A, before B's server started: A's, not B's.
    t.door.push(doorHour("/api/releases", "2026-10-22T10:00:00.000Z", 504, 30));
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 0, reached: 0 });
    // And under B, beside the 40 it passed through.
    t.door.push(doorHour("/api/releases", "2026-10-22T12:00:00.000Z", 200, 40), doorHour("/api/releases", "2026-10-22T12:00:00.000Z", 504, 2));
    expect(await checkRoutes(t.w, at("12:55"))).toEqual({ standing: 1, reached: 1 });
    expect(await t.flagsOf(t.B)).toEqual([
      expect.objectContaining({
        kind: "target",
        quality: "Q5",
        reading: expect.objectContaining({ requests: 42, errors: 2, door: { errors: 2, server: 0 } }),
      }),
    ]);
    expect(t.woke[0]).toContain("The front door counted 2 5xx on people's requests, afk's server 0.");
  });

  it("never counts software's 5xx at the door", async () => {
    const t = installsWorld();
    t.install();
    t.reads("/api/releases", 100);
    t.door.push({ ...doorHour("/api/releases", "2026-10-22T12:00:00.000Z", 504, 10), automated: true });
    expect(await checkRoutes(t.w, at("12:55"))).toEqual({ standing: 0, reached: 0 });
  });
});

/**
 * A route an open todo holds (AFK-7384): `held` makes one of A's routes over
 * Q1, tells it, and records an open todo as holding its fix, with the
 * route's figures then. Each test's route is its own, since holds are the
 * board's, keyed by route.
 */
async function held() {
  const t = installsWorld();
  const route = `/api/held-${Math.random().toString(36).slice(2)}`;
  const product = await t.store.createProduct(`afk ${route}`);
  const todo = await t.store.createTodo(product.id, `Make ${route} fast`, BY_HUMAN);
  t.readings.push(reading(t.A, route, "2026-10-22T09:00:00.000Z", 1800, 60));
  expect(await checkRoutes(t.w, at("09:30"))).toEqual({ standing: 1, reached: 1 });
  const [row] = await t.flagsOf(t.A);
  const figures = heldReader({ installs: [], mine: 0, since: "2026-10-21T09:00:00.000Z", window: t.readings, earlier: [] }, t.A).figures("GET", route)!;
  await t.store.decideRouteFlag({ method: "GET", route, kind: "target", quality: "Q1", todoId: todo.id, reading: row.reading, figures, decidedBy: "tech-lead", decidedAt: "2026-10-22T09:35:00.000Z" });
  /** A's route read at `ms` now, in place of what it read. */
  const reads = (ms: number) => void t.readings.splice(0, t.readings.length, reading(t.A, route, "2026-10-22T09:00:00.000Z", ms, 60));
  return { ...t, route, product, todo, reads };
}

/** A landing of the held todo on `repo`, landed: its commit (AFK-10766). */
async function landed(t: Awaited<ReturnType<typeof held>>, repo: string): Promise<string> {
  const sha = `f1${Math.random().toString(16).slice(2).padEnd(38, "0")}`.slice(0, 40);
  const l = await t.store.createLanding({ productId: t.product.id, repoName: repo, sessionId: null, ref: t.todo.ref, branch: "fix", headSha: "a".repeat(40) });
  await t.store.updateLanding(l.id, { state: "landed", landedSha: sha });
  return sha;
}

describe("a route an open todo holds (AFK-7384)", () => {
  it("carries a held route's new spell untold, stamped for its owner", async () => {
    const t = await held();
    t.reads(100);
    expect(await checkRoutes(t.w, at("09:40"))).toEqual({ standing: 0, reached: 0 });
    // Back past the hour's hold: a new spell, which would tell unheld.
    t.reads(1800);
    expect(await checkRoutes(t.w, at("10:50"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.flagsOf(t.A)).toEqual([expect.objectContaining({ since: "2026-10-22T10:50:00.000Z", wokenRole: "ops_manager", wokenAt: "2026-10-22T10:50:00.000Z" })]);
    expect(await checkRoutes(t.w, at("10:55"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(1);
  });

  it("tells a held route's new spell that reads worse by the slower rule than when the hold was decided, saying so", async () => {
    const t = await held();
    t.reads(100);
    await checkRoutes(t.w, at("09:40"));
    // The hold was decided on the 09:00 hour; the 10:00 hour, at a like
    // load, reads three times as long.
    t.reads(1800);
    t.readings.push(...crowd(t.A, "2026-10-22T09:00:00.000Z"), reading(t.A, t.route, "2026-10-22T10:00:00.000Z", 6000, 60), ...crowd(t.A, "2026-10-22T10:00:00.000Z"));
    // Read worse once that hour is over (AFK-3536): the spell's first check.
    expect(await checkRoutes(t.w, at("11:05"))).toEqual({ standing: 1, reached: 1 });
    expect(t.woke).toHaveLength(2);
    expect(t.woke[1]).toContain(`GET ${t.route} (Q1): over its target`);
    expect(t.woke[1]).toContain(`\n  ${t.todo.ref} holds this route's fix, and the route reads worse than when that was decided: p95 2,032 ms → 6,779 ms.`);
  });

  it("tells a row still standing once its holding todo closed, once, saying so", async () => {
    const t = await held();
    expect(await checkRoutes(t.w, at("09:45"))).toEqual({ standing: 1, reached: 0 });
    const closed = (await t.store.setTodoState(BY_PLATFORM, t.todo.id, "closed", "wont_do"))!;
    expect(await checkRoutes(t.w, at("09:50"))).toEqual({ standing: 1, reached: 1 });
    expect(await checkRoutes(t.w, at("09:55"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(2);
    expect(t.woke[1]).toContain(`GET ${t.route} (Q1): over its target`);
    expect(t.woke[1]).toContain(`\n  ${t.todo.ref} held this route's fix and closed at ${closed.closedAt}, and the route still reads p95 `);
    expect((await t.store.routeHolds()).find((h) => h.route === t.route)).toMatchObject({ open: false, liftedAt: "2026-10-22T09:50:00.000Z" });
  });

  it("keeps a row held once its todo lands and closes, until an install carrying the landing serves the route, then tells it once, saying so (AFK-10766)", async () => {
    const t = await held();
    expect(await checkRoutes(t.w, at("09:45"))).toEqual({ standing: 1, reached: 0 });
    const sha = await landed(t, "afk");
    await t.store.setTodoState(BY_PLATFORM, t.todo.id, "closed", "done");
    expect((await t.store.routeHolds()).find((h) => h.route === t.route)).toMatchObject({ open: false, landed: sha, liftedAt: null });
    // Closed, but A runs no fix: the row stays stamped, and nobody is told.
    expect(await checkRoutes(t.w, at("09:50"))).toEqual({ standing: 1, reached: 0 });
    t.install();
    t.readings.push(reading(t.B, t.route, "2026-10-22T12:00:00.000Z", 1800, 40));
    // B serves the route, but doesn't carry the landing.
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 1, reached: 0 });
    t.carried.add(`${t.B} ${sha}`);
    expect(await checkRoutes(t.w, at("12:55"))).toEqual({ standing: 1, reached: 1 });
    expect(await checkRoutes(t.w, at("13:00"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(2);
    expect(t.woke[1]).toContain(`GET ${t.route} (Q1): over its target`);
    expect(t.woke[1]).toContain(`\n  ${t.todo.ref} landed this route's fix as ${sha.slice(0, 8)}, and under an install that carries it the route still reads p95 `);
    expect((await t.store.routeHolds()).find((h) => h.route === t.route)).toMatchObject({ liftedAt: "2026-10-22T12:55:00.000Z" });
  });

  it("tells a landed hold's new spell that reads worse before any install carries the landing, saying so (AFK-10766)", async () => {
    const t = await held();
    t.reads(100);
    await checkRoutes(t.w, at("09:40"));
    const sha = await landed(t, "afk");
    await t.store.setTodoState(BY_PLATFORM, t.todo.id, "closed", "done");
    // As the open hold's test above: the 10:00 hour, at a like load, reads three times as long.
    t.reads(1800);
    t.readings.push(...crowd(t.A, "2026-10-22T09:00:00.000Z"), reading(t.A, t.route, "2026-10-22T10:00:00.000Z", 6000, 60), ...crowd(t.A, "2026-10-22T10:00:00.000Z"));
    expect(await checkRoutes(t.w, at("11:05"))).toEqual({ standing: 1, reached: 1 });
    expect(t.woke[1]).toContain(`\n  ${t.todo.ref} landed this route's fix as ${sha.slice(0, 8)}, which no install serving the route carries yet, and the route reads worse than when that was decided: p95 2,032 ms → 6,779 ms.`);
    expect((await t.store.routeHolds()).find((h) => h.route === t.route)).toMatchObject({ liftedAt: null });
  });

  it("lifts a landed hold with nobody told where the install carrying it reads the route within target (AFK-10766)", async () => {
    const t = await held();
    expect(await checkRoutes(t.w, at("09:45"))).toEqual({ standing: 1, reached: 0 });
    const sha = await landed(t, "afk");
    await t.store.setTodoState(BY_PLATFORM, t.todo.id, "closed", "done");
    t.install();
    t.carried.add(`${t.B} ${sha}`);
    // B carries the fix but has served none of the route's looks yet: held.
    expect(await checkRoutes(t.w, at("12:05"))).toEqual(expect.objectContaining({ reached: 0 }));
    expect((await t.store.routeHolds()).find((h) => h.route === t.route)).toMatchObject({ liftedAt: null });
    t.readings.push(reading(t.B, t.route, "2026-10-22T12:00:00.000Z", 100, 40));
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 0, reached: 0 });
    expect((await t.store.routeHolds()).find((h) => h.route === t.route)).toMatchObject({ liftedAt: "2026-10-22T12:50:00.000Z" });
    expect(t.woke).toHaveLength(1);
  });

  it("lifts at close, as a todo closed won't do does, a hold whose todo landed only on another repo (AFK-10766)", async () => {
    const t = await held();
    expect(await checkRoutes(t.w, at("09:45"))).toEqual({ standing: 1, reached: 0 });
    await landed(t, "afk-deploy");
    await t.store.setTodoState(BY_PLATFORM, t.todo.id, "closed", "done");
    expect((await t.store.routeHolds()).find((h) => h.route === t.route)).toMatchObject({ landed: null });
    expect(await checkRoutes(t.w, at("09:50"))).toEqual({ standing: 1, reached: 1 });
    expect(t.woke[1]).toContain(`\n  ${t.todo.ref} held this route's fix and closed at `);
  });

  it("holds across an install's first check, where the row under A cleared before B started", async () => {
    const t = await held();
    t.reads(100);
    expect(await checkRoutes(t.w, at("11:30"))).toEqual({ standing: 0, reached: 0 });
    t.install();
    // 30 looks: past Q1's 20 for a p95, short of the slower rule's 50, so only the held target row stands.
    t.readings.push(reading(t.B, t.route, "2026-10-22T12:00:00.000Z", 1800, 30));
    // Unheld, this tells under B, as "tells under B a route whose row under A cleared before B started" shows.
    expect(await checkRoutes(t.w, at("12:50"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.flagsOf(t.B)).toEqual([expect.objectContaining({ since: "2026-10-22T12:50:00.000Z", wokenRole: "ops_manager" })]);
    expect(t.woke).toHaveLength(1);
  });

  it("judges a held single row's newer slow request again, and keeps it quiet where the slower rule can't read it worse", async () => {
    const t = quietWorld(1);
    const R = `/api/held-single-${Math.random().toString(36).slice(2)}`;
    const post = (hour: string, fast: number, slow: number): RouteReading => {
      const r = mixed(t.v[0], R, hour, 0, 0);
      r.method = "POST";
      r.histogram[bucketOf(120)] += fast;
      r.histogram[bucketOf(45_000)] += slow;
      return { ...r, requests: fast + slow, timed: fast + slow, slow };
    };
    t.readings.push(post(t.hourAt(7), 2, 1));
    expect(await checkRoutes(t.w, at("07:30"))).toEqual({ standing: 1, reached: 1 });
    const [row] = await t.open();
    const hold: RouteHold = { method: "POST", route: R, kind: "target", quality: "Q2", todoId: "t", todo: "TODO-9", open: true, closedAt: null, reading: row.reading, figures: { requests: 3, errors: 0, timed: 3, p50: 120, p95: 45_000 }, decidedBy: null, decidedAt: "2026-10-22T07:35:00.000Z", landed: null, liftedAt: null };
    const w: RouteCheckWorld = { ...t.w, routeHolds: async () => [hold] };
    // A newer slow request, which unheld starts a new spell and tells (the AFK-4640 test above): held, it is stamped, and nobody is told.
    t.readings.push(post(t.hourAt(8), 0, 1));
    expect(await checkRoutes(w, at("08:10"))).toEqual({ standing: 1, reached: 0 });
    expect(await t.open()).toEqual([expect.objectContaining({ since: "2026-10-22T08:10:00.000Z", wokenAt: "2026-10-22T08:10:00.000Z" })]);
    expect(t.woke).toHaveLength(1);
  });

  it("holds across a restart: the check reads the hold from the store each time", async () => {
    const t = await held();
    t.reads(100);
    await checkRoutes(t.w, at("09:40"));
    // A new server on the same store: a world of its own, nothing of the last one's in memory.
    const restarted: RouteCheckWorld = { ...t.w };
    t.reads(1800);
    expect(await checkRoutes(restarted, at("10:50"))).toEqual({ standing: 1, reached: 0 });
    expect(t.woke).toHaveLength(1);
  });
});
