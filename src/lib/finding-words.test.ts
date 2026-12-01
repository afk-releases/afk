// What each told-once reading's row on Overview's Worth a look says
// (AFK-2562, AFK-2685): worded on the server, at the finding's own product
// ("Its", `here`) or above it (its name), and how route conditions fold.

import { describe, expect, it } from "vitest";
import { TARGETS } from "./route-timings";
import type { QualityTargets } from "./quality-target-types";
import {
  a11yRow,
  boardRow,
  foldRoutes,
  landingRow,
  routesRow,
  routeRow,
  stallRow,
  type A11yFound,
  type LandingSpeed,
  type RouteCondition,
  type RouteFold,
} from "./finding-words";

const route = (over: Partial<RouteCondition> = {}): RouteCondition => ({
  key: "route:x",
  since: null,
  method: "GET",
  route: "/api/overview",
  flag: "slower",
  quality: "Q1",
  reading: { p95: 1200, beforeP95: 340, beforeVersion: "a", requests: 812, errors: 3, target: 1000 },
  owner: "ops_manager",
  ...over,
});

const routes = (over: Partial<RouteFold> = {}): RouteFold => ({
  key: "routes:x",
  since: null,
  family: "speed",
  over: 12,
  slower: 8,
  worst: { method: "GET", route: "/api/release", quality: "Q1", p95: 3300, target: 1000, requests: 90, errors: 0 },
  owner: "tech_lead",
  ...over,
});

describe("a route's row (AFK-1745)", () => {
  it("says a slower route's before and after", () => {
    expect(routeRow(route(), "afk", true)).toBe("GET /api/overview got slower since the last install: p95 340 ms → 1.2 s.");
    expect(routeRow(route(), "afk", false)).toBe("afk's GET /api/overview got slower since the last install: p95 340 ms → 1.2 s.");
  });

  it("says which target a route crossed", () => {
    expect(routeRow(route({ flag: "target" }), "afk", true)).toBe("GET /api/overview is over its 1 s target: p95 1.2 s over the last day.");
    expect(routeRow(route({ flag: "target", quality: "Q5", method: "POST" }), "afk", true)).toBe(
      "POST /api/overview failed 3 of its 812 requests with a server error in the last day.",
    );
  });
});

describe("a single slow request's row (AFK-4640)", () => {
  const single = (ms: number, looks: number) =>
    route({ flag: "target", quality: "Q2", method: "POST", route: "/api/release", reading: { p95: ms, beforeP95: null, beforeVersion: null, requests: looks, errors: 0, target: 2000, single: { ms, looks } } });

  it("says how long the one request took against its target, and why it is judged alone", () => {
    expect(routeRow(single(45_255, 3), "afk", true)).toBe(
      "POST /api/release took about 45.3 s on one person's request, over its 2 s target. It had 3 requests in the last day, too few for a p95.",
    );
    expect(routeRow(single(2_400, 1), "afk", false)).toBe(
      "afk's POST /api/release took about 2.4 s on one person's request, over its 2 s target. It was the only request in the last day, too few for a p95.",
    );
  });

  it("names a single slow request as the worst of a fold by its own time", () => {
    const p95Row = route({ key: "route:b", flag: "target", route: "/api/b", reading: { p95: 1_500, beforeP95: null, beforeVersion: null, requests: 400, errors: 0, target: 1000 } });
    const [fold] = foldRoutes([p95Row, single(45_255, 3)], TARGETS) as RouteFold[];
    expect(fold.worst).toMatchObject({ route: "/api/release", single: 45_255 });
    expect(routesRow({ ...fold, owner: "tech_lead" }, "afk", true)).toBe(
      "2 routes are over their target. The worst is POST /api/release, about 45.3 s on one person's request against its 2 s target.",
    );
  });
});

describe("a route's server errors given at the front door (AFK-4641)", () => {
  const q5 = (errors: number, door: { errors: number; server: number } | null) =>
    route({ flag: "target", quality: "Q5", method: "POST", route: "/api/release", reading: { p95: 140, beforeP95: null, beforeVersion: null, requests: 42, errors, target: 0.001, door } });

  it("says how many of a route's failures the door gave past afk's server", () => {
    expect(routeRow(q5(2, { errors: 2, server: 0 }), "afk", true)).toBe(
      "POST /api/release failed 2 of its 42 requests with a server error in the last day, 2 of them at the front door, not afk's server.",
    );
    expect(routeRow(q5(3, { errors: 3, server: 1 }), "afk", false)).toBe(
      "afk's POST /api/release failed 3 of its 42 requests with a server error in the last day, 2 of them at the front door, not afk's server.",
    );
  });

  it("says nothing of the door where it only passed afk's own 5xx through, or never reached afk", () => {
    expect(routeRow(q5(3, { errors: 3, server: 3 }), "afk", true)).toBe("POST /api/release failed 3 of its 42 requests with a server error in the last day.");
    expect(routeRow(q5(3, null), "afk", true)).toBe("POST /api/release failed 3 of its 42 requests with a server error in the last day.");
  });

  it("names the door's share on the worst of a folded row", () => {
    const worst = { method: "POST", route: "/api/release", quality: "Q5", p95: 140, target: 0.001, requests: 42, errors: 2, door: 2 };
    expect(routesRow(routes({ family: "errors", over: 2, slower: 0, worst, owner: "tech_lead" }), "afk", true)).toBe(
      "2 routes failed more than 0.1% of their requests with a server error in the last day. The worst is POST /api/release, 2 of 42, 2 of them at the front door, not afk's server.",
    );
    const folded = foldRoutes(
      [q5(2, { errors: 2, server: 0 }), { ...q5(1, null), route: "/api/x", key: "route:y" }],
      TARGETS,
    );
    expect(folded).toEqual([expect.objectContaining({ family: "errors", worst: expect.objectContaining({ route: "/api/release", door: 2 }) })]);
  });
});

describe("folded routes' row (AFK-1994)", () => {
  it("counts both halves and names the worst", () => {
    expect(routesRow(routes(), "afk", false)).toBe(
      "12 of afk's routes are over their target and 8 got slower since the last install. The worst is GET /api/release, at p95 3.3 s against its 1 s target.",
    );
    expect(routesRow(routes(), "afk", true)).toBe(
      "12 routes are over their target and 8 got slower since the last install. The worst is GET /api/release, at p95 3.3 s against its 1 s target.",
    );
  });

  // A GET's target is named too (AFK-2057): once the register signs Q1, a
  // reader can't assume a GET's is 1 s, and the single row names its own.
  it("gives one half alone, naming the worst's target whatever its method", () => {
    const post = { method: "POST", route: "/api/x", quality: "Q2", p95: 4100, target: 2000, requests: 50, errors: 0 };
    expect(routesRow(routes({ over: 0, slower: 3, worst: post }), "afk", true)).toBe(
      "3 routes got slower since the last install. The worst is POST /api/x, at p95 4.1 s against its 2 s target.",
    );
    expect(routesRow(routes({ over: 1, slower: 0 }), "afk", true)).toBe(
      "1 route is over its target. The worst is GET /api/release, at p95 3.3 s against its 1 s target.",
    );
  });

  it("says server errors as a kind of their own", () => {
    const worst = { method: "GET", route: "/api/x", quality: "Q5", p95: 200, target: 0.001, requests: 400, errors: 12 };
    expect(routesRow(routes({ family: "errors", over: 3, slower: 0, worst, owner: "ops_manager" }), "afk", false)).toBe(
      "3 of afk's routes failed more than 0.1% of their requests with a server error in the last day. The worst is GET /api/x, 12 of 400.",
    );
  });

  it("names the target the register signed, not AFK-1745's (AFK-2057)", () => {
    const post = { method: "POST", route: "/api/x", quality: "Q2", p95: 4100, target: 3000, requests: 50, errors: 0 };
    expect(routesRow(routes({ worst: post }), "afk", true)).toBe(
      "12 routes are over their target and 8 got slower since the last install. The worst is POST /api/x, at p95 4.1 s against its 3 s target.",
    );
    const get = { method: "GET", route: "/api/y", quality: "Q1", p95: 900, target: 800, requests: 50, errors: 0 };
    expect(routesRow(routes({ worst: get }), "afk", true)).toContain("The worst is GET /api/y, at p95 900 ms against its 800 ms target.");
    // 0.0005 and 0.0007 as the register words them, never 0.06999999999999999%.
    for (const [target, said] of [[0.0005, "0.05%"], [0.0007, "0.07%"]] as const) {
      const worst = { method: "GET", route: "/api/x", quality: "Q5", p95: 200, target, requests: 400, errors: 12 };
      expect(routesRow(routes({ family: "errors", over: 3, slower: 0, worst }), "afk", true)).toBe(
        `3 routes failed more than ${said} of their requests with a server error in the last day. The worst is GET /api/x, 12 of 400.`,
      );
    }
  });
});

// A figure beside its threshold reads on its own side of it (AFK-2068).
describe("a p95 on its side of its target", () => {
  const over = (p95: number, target: number, method = "GET") =>
    routeRow(
      route({
        method,
        route: "/api/activity",
        flag: "target",
        quality: method === "GET" ? "Q1" : "Q2",
        reading: { p95, beforeP95: null, beforeVersion: null, requests: 3696, errors: 0, target },
      }),
      "afk",
      true,
    );
  const fold = (p95: number, target: number, n = 3, method = "GET") =>
    routesRow(
      routes({
        over: n,
        slower: n === 0 ? 3 : 0,
        worst: { method, route: "/todos/[ref]", quality: method === "GET" ? "Q1" : "Q2", p95, target, requests: 90, errors: 0 },
      }),
      "afk",
      true,
    );

  it("gives exact milliseconds where rounding would read as the target", () => {
    expect(over(1011, 1000)).toBe("GET /api/activity is over its 1 s target: p95 1,011 ms over the last day.");
    expect(fold(1034, 1000)).toBe("3 routes are over their target. The worst is GET /todos/[ref], at p95 1,034 ms against its 1 s target.");
    // toFixed's rounding, as a reader sees it: 2,050 ms is "2 s" to duration().
    expect(over(2050, 2000, "POST")).toBe("POST /api/activity is over its 2 s target: p95 2,050 ms over the last day.");
  });

  it("keeps duration() for a p95 clear of its target, on either side", () => {
    expect(over(4063, 1000)).toBe("GET /api/activity is over its 1 s target: p95 4.1 s over the last day.");
    // A fold of slower routes alone can name a worst under its target.
    expect(fold(1540, 2000, 0, "POST")).toBe("3 routes got slower since the last install. The worst is POST /todos/[ref], at p95 1.5 s against its 2 s target.");
  });

  it("words a target off a 100 ms step as the register does", () => {
    expect(over(1400, 1250)).toBe("GET /api/activity is over its 1250 ms target: p95 1.4 s over the last day.");
    expect(fold(1400, 1250)).toContain("at p95 1.4 s against its 1250 ms target.");
    // "1.2 s" would sit under a 1230 ms target that a p95 of 1,240 ms is over.
    expect(fold(1240, 1230)).toContain("at p95 1,240 ms against its 1230 ms target.");
  });
});

describe("foldRoutes", () => {
  // The register signs Q1 800 ms, Q2 3 s and Q5 0.05%; each over-target
  // reading carries the target the route check judged it by.
  const signed: QualityTargets = { Q1: 800, Q2: 3_000, Q5: 0.0005 };
  const condition = (method: string, path: string, reading: Partial<RouteCondition["reading"]>, over: Partial<RouteCondition> = {}) =>
    route({
      key: `route:${method}:${path}`,
      method,
      route: path,
      flag: "target",
      quality: method === "GET" ? "Q1" : "Q2",
      reading: { p95: null, beforeP95: null, beforeVersion: null, requests: 400, errors: 0, target: null, ...reading },
      owner: "tech_lead",
      ...over,
    });
  const worstOf = (rows: (RouteCondition | RouteFold)[], family: "speed" | "errors") => {
    const fold = rows.find((r): r is RouteFold => "family" in r && r.family === family);
    return fold?.worst ?? null;
  };

  it("ranks a fold against the register's targets, not AFK-1745's (AFK-2057)", () => {
    // GET at 1.2 s is 1.5× its 800 ms; POST at 3.9 s is 1.3× its 3 s. Against
    // AFK-1745's 1 s and 2 s the POST would be the worst.
    const over = [condition("POST", "/api/a", { p95: 3_900, target: 3_000 }), condition("GET", "/api/b", { p95: 1_200, target: 800 })];
    expect(worstOf(foldRoutes(over, signed), "speed")).toMatchObject({ method: "GET", route: "/api/b", target: 800 });

    // Slower conditions carry no target, so they take the register's for their
    // method: GET at 1 s is 1.25× of 800 ms, POST at 3.5 s 1.17× of 3 s.
    const slower = [
      condition("GET", "/api/c", { p95: 1_000, beforeP95: 300 }, { flag: "slower" }),
      condition("POST", "/api/d", { p95: 3_500, beforeP95: 1_000 }, { flag: "slower" }),
    ];
    expect(worstOf(foldRoutes(slower, signed), "speed")).toMatchObject({ method: "GET", route: "/api/c", target: 800 });
    expect(worstOf(foldRoutes(slower, TARGETS), "speed")).toMatchObject({ method: "POST", route: "/api/d", target: 2_000 });

    const errors = [
      condition("GET", "/api/e", { errors: 2, target: 0.0005 }, { quality: "Q5" }),
      condition("GET", "/api/f", { errors: 6, target: 0.0005 }, { quality: "Q5" }),
    ];
    expect(worstOf(foldRoutes(errors, signed), "errors")).toMatchObject({ route: "/api/f", target: 0.0005 });
  });

  it("keeps one owner's speed and errors apart, and a single condition as it is (AFK-1994)", () => {
    const rows = foldRoutes(
      [
        condition("GET", "/api/a", { p95: 2_000, target: 1_000 }),
        condition("GET", "/api/b", { p95: 900, beforeP95: 300 }, { flag: "slower", since: "2026-10-22T11:00:00.000Z" }),
        condition("GET", "/api/c", { errors: 4, target: 0.001 }, { quality: "Q5" }),
        condition("GET", "/api/d", { p95: 1_500, target: 1_000 }, { owner: "ops_manager" }),
      ],
      TARGETS,
    );
    expect(rows).toEqual([
      expect.objectContaining({ family: "speed", over: 1, slower: 1, since: "2026-10-22T11:00:00.000Z", owner: "tech_lead" }),
      expect.objectContaining({ route: "/api/c", quality: "Q5" }),
      expect.objectContaining({ route: "/api/d", owner: "ops_manager" }),
    ]);
  });
});

describe("the accessibility check's row", () => {
  const found = (over: Partial<A11yFound> = {}): A11yFound => ({ rules: [{ rule: "target-44", places: 3 }], unread: null, unsettled: null, cut: null, failed: null, ...over });

  it("names the rules broken, and the places read before they settled with the first of them (AFK-2195)", () => {
    expect(a11yRow(found(), "afk", true)).toBe("Pages break 1 accessibility rule under this install: target-44 on 3 pages and widths.");
    expect(a11yRow(found({ unsettled: { places: 1, first: "Overview at 390" } }), "afk", true)).toBe(
      "Pages break 1 accessibility rule under this install: target-44 on 3 pages and widths. The accessibility check read 1 page and width before it settled, Overview at 390.",
    );
    expect(a11yRow(found({ rules: [], unsettled: { places: 2, first: "afk's Overview at 390" } }), "afk", false)).toBe(
      "The accessibility check read 2 pages and widths before they settled, first afk's Overview at 390.",
    );
  });

  it("names the places it ran out of time scrolling through, apart (AFK-2511)", () => {
    expect(a11yRow(found({ rules: [], cut: { places: 2, first: "Backlog at 390" } }), "afk", true)).toBe(
      "The accessibility check ran out of time before it had scrolled through 2 pages and widths, first Backlog at 390.",
    );
  });

  it("names the places it couldn't read, apart (AFK-2750)", () => {
    expect(a11yRow(found({ rules: [], failed: { places: 2, first: "Audit at 1280" } }), "afk", true)).toBe("The accessibility check couldn't read 2 pages and widths, first Audit at 1280.");
  });

  it("says why its pages went unread (AFK-2094)", () => {
    expect(a11yRow(found({ rules: [], unread: { outcome: "failed", detail: "axe is not defined", tries: 3 } }), "afk", false)).toBe(
      "afk's pages went unread by the accessibility check under this install: axe is not defined, after 3 tries.",
    );
  });
});

describe("the board-size row (AFK-2105)", () => {
  it("names each count outgrown against REAL's", () => {
    expect(boardRow([{ count: "mentions", real: 400, held: 412 }, { count: "openTodos", real: 900, held: 950 }])).toBe(
      "The board is bigger than the size afk's route budgets measure: 412 mentions of one todo against 400, 950 open todos against 900.",
    );
  });
});

describe("the stall row (AFK-2295)", () => {
  it("gives the longest stall and the holder that held it, with how many more", () => {
    expect(stallRow([{ holder: "board-size reading", longestMs: 6_100, stalls: 2 }, { holder: "none", longestMs: 5_200, stalls: 2 }])).toBe(
      "The board's server held its thread for up to 6.1 s: 4 long stalls held by the tick of board-size reading and 1 more holder.",
    );
    expect(stallRow([{ holder: "none", longestMs: 5_200, stalls: 1 }])).toBe("The board's server held its thread for up to 5.2 s: 1 long stall held by no clock's tick.");
  });
});

describe("landing speed's row (AFK-2359)", () => {
  const speed = (over: Partial<LandingSpeed> = {}): LandingSpeed => ({
    worst: { repo: "app", measure: "check", check: "suites", basis: "week_before", now: 618_000, than: 492_000 },
    namesRepo: false,
    more: 0,
    placeSlowed: false,
    ...over,
  });

  it("names the furthest-over figure in words, with what it was judged against", () => {
    expect(landingRow(speed(), "shop", false)).toBe(
      "shop's landings are slower: the suites check took 10.3 min at the median in the last 7 days, against 8.2 min the 7 days before.",
    );
    expect(landingRow(speed({ worst: { repo: "app", measure: "landing", check: "", basis: "target", now: 1_296_000, than: 900_000 }, namesRepo: true, more: 2 }), "shop", true)).toBe(
      "Landings are slower: from land to landed took 21.6 min on app at the median in the last 7 days, against 15.0 min the target. And 2 more measures over.",
    );
    expect(landingRow(speed({ worst: { repo: "app", measure: "lost", check: "suite", basis: "four_weeks", now: 0.06, than: 0.02 } }), "shop", true)).toBe(
      "Landings are slower: 6% of suite check runs were lost to the line in the last 7 days, against 2% four weeks earlier.",
    );
  });

  it("says a check near its memory limit as that, never as slower (AFK-5645)", () => {
    expect(landingRow(speed({ worst: { repo: "app", measure: "memory", check: "suite", basis: "limit", now: 8.27, than: 9.5 }, more: 1 }), "shop", false)).toBe(
      "A check of shop's is near its memory limit: the suite check peaked at 8.27 GiB in the last 7 days, under a limit of 9.50 GiB, less than a fifth to spare. And 1 more measure over.",
    );
    expect(landingRow(speed({ worst: { repo: "app", measure: "memory", check: "setup", basis: "limit", now: 2.8, than: 3 } }), "shop", true)).toBe(
      "Setup is near its memory limit: it peaked at 2.80 GiB in the last 7 days, under a limit of 3.00 GiB, less than a fifth to spare.",
    );
  });

  it("ends by saying the place slowed, and says only that where nothing of its own is over", () => {
    expect(landingRow(speed({ placeSlowed: true }), "shop", false)).toMatch(/the 7 days before\. The lander's place slowed in the last 7 days, so the fix is afk's\.$/);
    expect(landingRow(speed({ worst: null, placeSlowed: true }), "afk", false)).toBe("The lander's place slowed in the last 7 days, so the fix is afk's.");
  });
});
