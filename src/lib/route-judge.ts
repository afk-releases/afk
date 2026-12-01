import type { DoorReading, RouteFlag, RouteReading, RouteTally } from "./domain/delivery-chains";
import type { QualityTargets } from "./quality-targets";

/**
 * Whether a route's readings are within target (AFK-1745, AFK-1752): which
 * readings count, how a histogram reads off a percentile, how readings sum,
 * and `judge`, the verdict the route check and the targets gate
 * (`delivery/targets-gate.ts`) both read. Moved here out of
 * `route-timings.ts` (AFK-2214), which keeps the recording and Overview's
 * reads, so `.afk/guardrails.yaml` holds the verdict a delivery waits on
 * without holding them. `route-timings.ts` re-exports all of it.
 */

/**
 * The readings anybody waited on, past the warm-up: no prefetch and none of
 * software's (AFK-2470). What AFK-1752's gate judges. The route check and
 * the read judge the warm-up too (`byPeople` in `route-timings.ts`,
 * AFK-4642), and leave prefetches and software's requests out as this does.
 * A person's refetches stay (AFK-6307), for Q5 to count their 5xx: `judge`
 * reads its speeds past them (`speedWindows`, `judgeSlowerAtLikeHours`).
 */
export function judged<R extends Pick<RouteTally, "warm" | "prefetch" | "automated">>(readings: R[]): R[] {
  return readings.filter((r) => !r.warm && !r.prefetch && !r.automated);
}


/* ---------------------------------------------------------------------------
 * The histogram.
 * ------------------------------------------------------------------------- */

/** Buckets in a histogram: bucket i holds durations up to 2^(i/4) ms, the last everything longer. */
export const BUCKETS = 80;

export function bucketOf(ms: number): number {
  if (!(ms > 1)) return 0;
  return Math.min(BUCKETS - 1, Math.ceil(4 * Math.log2(ms)));
}

/** A bucket's upper bound in ms: each bucket is 19% wider than the one below. */
export function bucketMs(i: number): number {
  return Math.round(2 ** (i / 4));
}

/**
 * The duration under which `p` of the histogram's requests finished, or null
 * where it holds none: read off linearly within the bucket it falls in, as
 * Prometheus's `histogram_quantile` does, rather than at its upper bound,
 * which would put a 900 ms route over a 1 s target.
 */
export function percentile(histogram: number[], p: number): number | null {
  const total = histogram.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = p * total;
  let seen = 0;
  for (let i = 0; i < histogram.length; i++) {
    const n = histogram[i];
    if (n > 0 && seen + n >= rank) {
      const lower = i === 0 ? 0 : 2 ** ((i - 1) / 4);
      const upper = 2 ** (i / 4);
      return Math.round(lower + (upper - lower) * Math.max(0, (rank - seen) / n));
    }
    seen += n;
  }
  return bucketMs(histogram.length - 1);
}

/* ---------------------------------------------------------------------------
 * Reading them.
 * ------------------------------------------------------------------------- */

/** One route's readings over some hours, summed and read off. */
export interface RouteSummary {
  method: string;
  route: string;
  requests: number;
  errors: number;
  timed: number;
  p50: number | null;
  p95: number | null;
  /**
   * Mean and most statements of the noted requests (AFK-2133): every timed
   * one, and every answer held open by design that ended (AFK-10953), an
   * event stream never; null where none was noted.
   */
  statements: { mean: number; max: number } | null;
  /** Mean and most bytes of the requests `readRoute` rendered; null where it rendered none. */
  bytes: { mean: number; max: number } | null;
  /**
   * The timed requests slower than their target, and what their time went
   * on, in mean ms a slow request (AFK-2213): `wait`, a statement of their
   * own in flight while as many earlier ones were as the pool has
   * connections (inferred to be waiting for one); `turn` behind another
   * transaction; `statements` of their own otherwise in flight; and
   * `other`, none of those: the thread, the render and the response. Null
   * where no row was written with it (before the migration that added it).
   *
   * Their time by stage too (AFK-7934), in mean ms a slow request: `proxy`,
   * `render` (to the answer's first byte) and `answer` (from there to its
   * last) sum to it; `keys`, the wait on the issuer's keys, is inside
   * `proxy`, and `kept`, the wait on kept readings, mostly inside `render`,
   * as the split above is; `held`, the thread held while they ran, by
   * anything, their own work included, overlaps all of them. All zero on
   * rows written before the migration that added them.
   */
  slow: {
    requests: number;
    wait: number;
    turn: number;
    statements: number;
    other: number;
    proxy: number;
    keys: number;
    kept: number;
    render: number;
    answer: number;
    held: number;
  } | null;
  /**
   * Mean and most processes the noted requests forked (AFK-2271), noted as
   * for `statements`, and how many were forked behind them in all, by work
   * they began and didn't answer with (a kept read's flight). Null where no row was written with
   * them (before the migration that added them).
   */
  processes: { mean: number; max: number; behind: number } | null;
  histogram: number[];
}

export function summarise(readings: RouteReading[]): RouteSummary[] {
  const by = new Map<string, RouteReading[]>();
  for (const r of readings) {
    const key = `${r.method} ${r.route}`;
    by.set(key, [...(by.get(key) ?? []), r]);
  }
  return [...by.values()].map((rs) => {
    const histogram = new Array<number>(BUCKETS).fill(0);
    for (const r of rs) r.histogram.forEach((n, i) => (histogram[Math.min(i, BUCKETS - 1)] += n));
    const sum = (f: (r: RouteReading) => number) => rs.reduce((a, r) => a + f(r), 0);
    const counted = sum((r) => r.counted);
    // A row from before migration 112 kept the statements of its counted requests only.
    const noted = sum((r) => r.noted ?? r.counted);
    return {
      method: rs[0].method,
      route: rs[0].route,
      requests: sum((r) => r.requests),
      errors: sum((r) => r.errors),
      timed: sum((r) => r.timed),
      p50: percentile(histogram, 0.5),
      p95: percentile(histogram, 0.95),
      statements: noted ? { mean: Math.round((sum((r) => r.statements) / noted) * 10) / 10, max: Math.max(...rs.map((r) => r.statementsMax)) } : null,
      bytes: counted ? { mean: Math.round(sum((r) => r.bytes) / counted), max: Math.max(...rs.map((r) => r.bytesMax)) } : null,
      slow: slowOf(rs),
      processes: processesOf(rs),
      histogram,
    };
  });
}

/** The processes forked over some rows, or null where none kept them. */
function processesOf(rs: RouteReading[]): RouteSummary["processes"] {
  const kept = rs.filter((r) => r.processes !== null && r.processes !== undefined);
  if (kept.length === 0) return null;
  const noted = kept.reduce((a, r) => a + (r.noted ?? 0), 0);
  const forked = kept.reduce((a, r) => a + (r.processes ?? 0), 0);
  return {
    mean: noted ? Math.round((forked / noted) * 10) / 10 : 0,
    max: Math.max(...kept.map((r) => r.processesMax ?? 0)),
    behind: kept.reduce((a, r) => a + (r.processesBehind ?? 0), 0),
  };
}

/** The slow requests' split over some rows, or null where none kept one. */
function slowOf(rs: RouteReading[]): RouteSummary["slow"] {
  const kept = rs.filter((r) => r.slow !== null && r.slow !== undefined);
  if (kept.length === 0) return null;
  const n = kept.reduce((a, r) => a + (r.slow ?? 0), 0);
  const mean = (f: (r: RouteReading) => number | null | undefined) => (n ? Math.round(kept.reduce((a, r) => a + (f(r) ?? 0), 0) / n) : 0);
  return {
    requests: n,
    wait: mean((r) => r.slowWait),
    turn: mean((r) => r.slowTurn),
    statements: mean((r) => r.slowQuery),
    other: mean((r) => r.slowOther),
    proxy: mean((r) => r.slowProxy),
    keys: mean((r) => r.slowKeys),
    kept: mean((r) => r.slowKept),
    render: mean((r) => r.slowRender),
    answer: mean((r) => r.slowAnswer),
    held: mean((r) => r.slowHeld),
  };
}

/* ---------------------------------------------------------------------------
 * Judging them against the register.
 * ------------------------------------------------------------------------- */

/**
 * The register's targets as AFK-1745 first held them (AFK-1752): what the
 * route check judges by only where afk's Quality register has no accepted
 * `targets:` line (`readQualityTargets`), as on a tier or a fresh board,
 * which reads the same numbers as afk's signed register.
 *
 * - **Q1, page speed:** a GET, page or API, answers within 1 s at p95. The
 *   register reads first paint, which the server cannot see; its own time is
 *   the part of it the server has.
 * - **Q2, responsiveness:** any other method answers within 2 s at p95.
 * - **Q5, errors:** under 0.1% of a route's requests in a day fail with a 5xx.
 */
export const TARGETS: QualityTargets = { Q1: 1_000, Q2: 2_000, Q5: 0.001 };

/**
 * Fewest timed requests in the day before a p95 is judged against its
 * target: below it a p95 is one slow request, and the route check judges
 * each of people's requests on its own instead (`singleSlow`, AFK-4640).
 */
export const MIN_FOR_TARGET = 20;
/** Fewest timed requests at like hours under each install before one is judged slower than the other. */
export const MIN_FOR_SLOWER = 50;
/** Slower is p95 up by this share of the last install's… */
export const SLOWER_SHARE = 0.5;
/** …and by at least this many ms, so a 10 ms route reading 16 ms is not a row. */
export const SLOWER_MS = 200;
/** Its median must be up by `SLOWER_SHARE` past the board's too, and by at least this many ms. */
export const SLOWER_P50_MS = 100;
/** Fewest timed requests in a route's hour before that hour reads the board's load. */
export const MIN_FOR_HOUR = 20;
/** Fewest other routes an hour's load is read from before a route's looks in it are judged slower (AFK-3536). */
export const MIN_OTHERS = 10;
/** Like looks read statements a look within this factor of each other's, each counted with one more… */
export const LIKE_STATEMENTS = 2;
/** …and bytes a look within this one, where the route renders through `readRoute`. */
export const LIKE_BYTES = 1.5;
/** How like two hours' loads must read, as a factor of each other, for the route's looks in them to be compared. */
export const LIKE_LOAD = 2;
/** Rounds of median polish fitting each route's level and each hour's load. */
const POLISH_ROUNDS = 4;

/**
 * The window Q1, Q2 and Q5 are judged over: the day just gone, under this
 * install, or under every install for a route this one served too few looks
 * of to make a p95 (`speedWindows`, AFK-3247).
 */
export const DAY_MS = 24 * 3_600_000;

export type RouteCondition = Pick<RouteFlag, "version" | "method" | "route" | "kind" | "quality" | "reading">;

/** What the slower rule reads of a route over some hours: its counts and percentiles. */
export type RouteFigures = Pick<RouteSummary, "method" | "route" | "requests" | "errors" | "timed" | "p50" | "p95">;

/** One install's hour of readings, route by route. */
export interface HourFigures {
  version: string;
  hour: string;
  routes: RouteSummary[];
}

/** Readings summed into each install's hours. */
export function hourly(readings: RouteReading[]): HourFigures[] {
  const by = new Map<string, RouteReading[]>();
  for (const r of readings) {
    const key = `${r.version} ${r.hour}`;
    const group = by.get(key);
    if (group) group.push(r);
    else by.set(key, [r]);
  }
  return [...by.values()].map((rs) => ({ version: rs[0].version, hour: rs[0].hour, routes: summarise(rs) }));
}

const routeKey = (s: Pick<RouteFigures, "method" | "route">) => `${s.method} ${s.route}`;

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Each install's hour's load (AFK-2122): log p (p95 or p50) over route ×
 * install's hour, fitted by median polish into each route's own level and
 * each hour's load. Only hours a route served `MIN_FOR_HOUR` timed requests
 * in are fitted, and only routes seen in two such hours, since one hour says
 * nothing about load. `loadWithout` reads an hour's load as the median of
 * the other routes' fitted readings in it, leaving the judged route out,
 * and null where fewer than `others` other routes read it.
 */
function hourLoads(cols: HourFigures[], p: "p50" | "p95") {
  const colOf = (h: Pick<HourFigures, "version" | "hour">) => `${h.version} ${h.hour}`;
  const cells: { row: string; col: string; y: number }[] = [];
  for (const h of cols) {
    for (const s of h.routes) {
      const v = s[p];
      if (s.timed >= MIN_FOR_HOUR && v !== null) cells.push({ row: routeKey(s), col: colOf(h), y: Math.log(Math.max(1, v)) });
    }
  }
  const seen = new Map<string, number>();
  for (const c of cells) seen.set(c.row, (seen.get(c.row) ?? 0) + 1);
  const fit = cells.filter((c) => (seen.get(c.row) ?? 0) >= 2);
  const rowEff = new Map<string, number>();
  const colEff = new Map<string, number>();
  const resid = fit.map((c) => c.y);
  const sweep = (key: (c: (typeof fit)[number]) => string, eff: Map<string, number>) => {
    const groups = new Map<string, number[]>();
    fit.forEach((c, i) => {
      const group = groups.get(key(c));
      if (group) group.push(i);
      else groups.set(key(c), [i]);
    });
    for (const [k, is] of groups) {
      const m = median(is.map((i) => resid[i]));
      eff.set(k, (eff.get(k) ?? 0) + m);
      for (const i of is) resid[i] -= m;
    }
  };
  for (let round = 0; round < POLISH_ROUNDS; round++) {
    sweep((c) => c.row, rowEff);
    sweep((c) => c.col, colEff);
  }
  // Each hour's load without one route: the median of the others' fitted
  // hour readings (their log p less their own level).
  const byCol = new Map<string, { row: string; load: number }[]>();
  for (const c of fit) {
    const cell = { row: c.row, load: c.y - (rowEff.get(c.row) ?? 0) };
    const group = byCol.get(c.col);
    if (group) group.push(cell);
    else byCol.set(c.col, [cell]);
  }
  const loadWithout = (h: Pick<HourFigures, "version" | "hour">, row: string, others = 2): number | null => {
    const them = (byCol.get(colOf(h)) ?? []).filter((o) => o.row !== row);
    return them.length >= others ? median(them.map((o) => o.load)) : null;
  };
  return { loadWithout };
}

/**
 * The routes slower under this install than under the last at like hours
 * (AFK-3536): what the route check raises. A route's looks are compared
 * hour by hour rather than over each install's whole life, since a life's
 * mix of hours moves a route's percentiles with no change to its code: a
 * memoised route's quiet hours answer from the memo, and its busy ones work
 * the read out afresh, so a life of quiet nights reads faster than one busy
 * morning (29 Oct 2026), and a night of polls that each find the memo
 * dropped reads slower than an evening of hits (3 Nov). A route whose cost
 * follows its subject moves the same way with the mix of subjects people
 * opened (16 Nov).
 *
 * So `readings`, both installs' rows, are read hour by hour, and an hour of
 * this install's counts only where it has a like hour under the last, and
 * the other way round. Like hours: the route served `MIN_FOR_HOUR` timed
 * looks in each, past the warm-up, whose cold minutes are a load of their
 * own and stay with Q1 and Q2; at a like cost a look, its statements within
 * `LIKE_STATEMENTS` and its bytes within `LIKE_BYTES` of each other's; and
 * at a like load, the board's p50 load in each (`hourLoads`, read from at
 * least `MIN_OTHERS` other routes) within `LIKE_LOAD` of each other's. The
 * route's looks in the like hours of each install are pooled. A route with
 * fewer than `MIN_FOR_SLOWER` timed looks in like hours under either
 * install is not judged: nor is a look unlike every hour under the last
 * install, which Q1 and Q2 still judge, as they judge the warm-up.
 *
 * Pooled, a route is slower where its p95 is up by half and 200 ms on the
 * last install's times the board's p95 slowdown between those hours, and
 * its p50 by half and 100 ms on the last install's times the board's p50
 * slowdown (AFK-2122), each the load its like hours met under this install
 * less under the last, averaged by its looks in each, floored at 1. An
 * install's change moves the work a route does, and so its median; load
 * moves every route's tail, and a light route's most, since it waits
 * behind the heavy requests its page fetches beside it.
 *
 * The check passes only hours already over (`judge`'s `hourNow`), and the
 * board's load is fitted over the hours up to the newest one holding a look
 * of the route, so a route nobody has opened since reads as it did, whatever
 * other routes' later hours do to the fit.
 *
 * A person's refetches (AFK-6307) are left out on both sides only where
 * `refetchesApart` says the install before's code marked them too: an
 * install before that tallied them among people's looks is set against this
 * one's looks with its refetches in, like against like.
 */
export function judgeSlowerAtLikeHours(q: {
  version: string;
  beforeVersion: string;
  readings: RouteReading[];
  /** Whether the install before started at or after the first install that marked refetches, so both sides leave them out. */
  refetchesApart?: boolean;
  /** The hour under way, left out; absent, every hour is read. */
  hourNow?: string;
  /** The one route to judge, where only one is wanted (`heldReader`); absent, every route. */
  only?: Pick<RouteFigures, "method" | "route">;
  /**
   * The fits kept from earlier checks of the same two installs, by newest
   * hour (`SlowerFits`): only hours over are read, and an hour over never
   * changes, so neither does a fit up to it. Absent, each is worked out here.
   */
  kept?: SlowerFits;
}): RouteCondition[] {
  const rows = q.readings.filter((r) => !r.warm && !(q.refetchesApart && r.refetch) && (r.version === q.version || r.version === q.beforeVersion) && (!q.hourNow || r.hour < q.hourNow));
  const hours = hourly(rows).sort((a, b) => (a.version === b.version ? a.hour.localeCompare(b.hour) : a.version === q.beforeVersion ? -1 : 1));
  // The fit over the hours up to each route's newest, worked out once for
  // each such hour, since most routes share the newest.
  const fits: SlowerFits = q.kept ?? new Map();
  const used = new Set<string>();
  const fitTo = (newest: HourFigures) => {
    const key = `${q.version} ${q.beforeVersion} ${newest.hour}`;
    used.add(key);
    let fit = fits.get(key);
    if (!fit) {
      const upTo = hours.slice(0, hours.indexOf(newest) + 1);
      fits.set(key, (fit = { p50: hourLoads(upTo, "p50"), p95: hourLoads(upTo, "p95") }));
    }
    return fit;
  };
  const life = new Map(summarise(q.readings.filter((r) => r.version === q.version && (!q.only || routeKey(r) === routeKey(q.only)))).map((s) => [routeKey(s), s]));
  const out: RouteCondition[] = [];
  for (const [row, whole] of life) {
    const seen = hours.filter((h) => h.routes.some((s) => routeKey(s) === row && s.requests > 0));
    if (seen.length === 0 || seen[seen.length - 1].version !== q.version) continue;
    const { p50: loads50, p95: loads95 } = fitTo(seen[seen.length - 1]);
    type Cell = { h: HourFigures; s: RouteSummary; load: number };
    const cells: Cell[] = [];
    for (const h of seen) {
      const s = h.routes.find((r) => routeKey(r) === row)!;
      const load = loads50.loadWithout(h, row, MIN_OTHERS);
      if (s.timed >= MIN_FOR_HOUR && load !== null) cells.push({ h, s, load });
    }
    const now = cells.filter((c) => c.h.version === q.version);
    const was = cells.filter((c) => c.h.version === q.beforeVersion);
    const like = (a: Cell, b: Cell) => near(a.s.statements?.mean, b.s.statements?.mean, LIKE_STATEMENTS, 1) && near(a.s.bytes?.mean, b.s.bytes?.mean, LIKE_BYTES, 0) && Math.abs(a.load - b.load) <= Math.log(LIKE_LOAD);
    const nowLike = now.filter((a) => was.some((b) => like(a, b)));
    const wasLike = was.filter((b) => now.some((a) => like(a, b)));
    const s = pooled(nowLike);
    const b = pooled(wasLike);
    if (s.timed < MIN_FOR_SLOWER || b.timed < MIN_FOR_SLOWER || s.p95 === null || b.p95 === null || s.p50 === null || b.p50 === null) continue;
    const slowdown = (loads: ReturnType<typeof hourLoads>) => {
      const met = (cs: Cell[]) => {
        let sum = 0;
        let weight = 0;
        for (const c of cs) {
          const load = loads.loadWithout(c.h, row);
          if (load === null) continue;
          sum += load * c.s.timed;
          weight += c.s.timed;
        }
        return weight ? sum / weight : null;
      };
      const [n, w] = [met(nowLike), met(wasLike)];
      return n === null || w === null ? 1 : Math.exp(n - w);
    };
    if (!past(s.p95, b.p95, slowdown(loads95), SLOWER_MS) || !past(s.p50, b.p50, slowdown(loads50), SLOWER_P50_MS)) continue;
    out.push({
      version: q.version,
      method: whole.method,
      route: whole.route,
      kind: "slower",
      quality: speedQuality(whole.method),
      reading: { p95: s.p95, beforeP95: b.p95, beforeVersion: q.beforeVersion, requests: whole.requests, errors: whole.errors, target: null },
    });
  }
  // A newest hour no route reads now never is again, since a route's newest
  // only moves on: its fit goes, so the kept ones stay one a newest hour in use.
  if (q.kept && !q.only) for (const k of q.kept.keys()) if (!used.has(k)) q.kept.delete(k);
  return out;
}

/** The board's loads fitted over two installs' hours up to one of them, by `<version> <before version> <hour>`. */
export type SlowerFits = Map<string, { p50: ReturnType<typeof hourLoads>; p95: ReturnType<typeof hourLoads> }>;

/** Whether two means read alike: within `factor` of each other, each with `plus` added; alike where either went unkept. */
const near = (a: number | undefined, b: number | undefined, factor: number, plus: number) =>
  a === undefined || b === undefined || Math.max(a + plus, b + plus) <= factor * Math.max(Number.EPSILON, Math.min(a + plus, b + plus));

/** Some hours' looks of one route, pooled: how many were timed, and their p50 and p95. */
function pooled(cells: { s: RouteSummary }[]): { timed: number; p50: number | null; p95: number | null } {
  const histogram = new Array<number>(BUCKETS).fill(0);
  for (const c of cells) c.s.histogram.forEach((n, i) => (histogram[i] += n));
  return { timed: cells.reduce((a, c) => a + c.s.timed, 0), p50: percentile(histogram, 0.5), p95: percentile(histogram, 0.95) };
}

/** Whether `now` is past `before` times the board's slowdown, floored at 1, by `SLOWER_SHARE` and at least `ms`. */
function past(now: number, before: number, board: number, ms: number): boolean {
  const expected = before * Math.max(1, board);
  return now >= expected * (1 + SLOWER_SHARE) && now - expected >= ms;
}

/** The register's row a method's speed reads against. */
const speedQuality = (method: string): "Q1" | "Q2" => (method === "GET" ? "Q1" : "Q2");

/** A route's speed as Q1 or Q2 reads it over the day (AFK-3247): over which readings, and whether they reached back past this install. */
export interface SpeedWindow {
  method: string;
  route: string;
  /** The readings its p95 is read over: this install's day, and the installs' before it where this one held too few looks. */
  readings: RouteReading[];
  summary: RouteSummary;
  /**
   * Where this install held fewer than `MIN_FOR_TARGET` timed looks: the
   * timed looks pooled, and how many installs before this one they reach
   * back over. Null where this install's own day was read. Its `looks` is
   * under `MIN_FOR_TARGET` where every install in the window together held
   * too few, and then its p95 is not judged.
   */
  pooled: { looks: number; before: number } | null;
}

/**
 * Each route's speed window over the day (AFK-3247). A route this install
 * served `MIN_FOR_TARGET` timed looks of in the day is read on those alone,
 * as an install's own speed. One it served fewer of is read on its looks
 * and the installs' before it (`earlier`, the day's readings of each, newest
 * first), each taken whole, until the pool holds `MIN_FOR_TARGET`, or every
 * install in the window is in it: so a page opened a few times between
 * installs is still judged, on what people met most lately, and a route an
 * install fixed reads only the fix once the installs since it hold enough
 * looks. Without `earlier`, every route is read on `day` alone. A person's
 * refetches (AFK-6307) are no look anybody waited on, so no window holds
 * them.
 */
export function speedWindows(day: RouteReading[], earlier?: { version: string; readings: RouteReading[] }[]): SpeedWindow[] {
  const by = (rs: RouteReading[]) => {
    const m = new Map<string, RouteReading[]>();
    for (const r of rs) {
      const k = routeKey(r);
      const group = m.get(k);
      if (group) group.push(r);
      else m.set(k, [r]);
    }
    return m;
  };
  const waited = (rs: RouteReading[]) => rs.filter((r) => !r.refetch);
  const own = by(waited(day));
  const before = (earlier ?? []).map((e) => by(waited(e.readings)));
  const keys = new Set([...own.keys(), ...before.flatMap((m) => [...m.keys()])]);
  const timed = (rs: RouteReading[]) => rs.reduce((n, r) => n + r.timed, 0);
  const out: SpeedWindow[] = [];
  for (const k of keys) {
    const rs = [...(own.get(k) ?? [])];
    let reached = 0;
    if (earlier && timed(rs) < MIN_FOR_TARGET) {
      for (const m of before) {
        if (timed(rs) >= MIN_FOR_TARGET) break;
        rs.push(...(m.get(k) ?? []));
        reached++;
      }
    }
    if (rs.length === 0) continue;
    const [summary] = summarise(rs);
    out.push({ method: summary.method, route: summary.route, readings: rs, summary, pooled: earlier && reached > 0 ? { looks: summary.timed, before: reached } : null });
  }
  return out;
}

/** People's requests and 5xx at the front door (AFK-4641), route by route: software's are left out, as `judged` leaves them out of the server's. */
export function doorFigures(rows: DoorReading[]): Map<string, { requests: number; errors: number }> {
  const out = new Map<string, { requests: number; errors: number }>();
  for (const r of rows) {
    if (r.automated) continue;
    const k = routeKey(r);
    const f = out.get(k) ?? { requests: 0, errors: 0 };
    f.requests += r.requests;
    if (r.status >= 500) f.errors += r.requests;
    out.set(k, f);
  }
  return out;
}

/**
 * The latest hour of `readings` holding a slow look, and how many it held
 * (AFK-3247), every install's summed: a target row back after its hold with
 * the mark it last stood with has had no slow look since, so it is the same
 * finding (rule 2.17). Null where none was slow, or where a row was kept
 * without its slow count (before AFK-2213), since then nothing can tell.
 */
export function slowMarkOf(readings: RouteReading[]): { hour: string; slow: number } | null {
  if (readings.some((r) => r.timed > 0 && (r.slow === null || r.slow === undefined))) return null;
  let mark: { hour: string; slow: number } | null = null;
  for (const r of readings) {
    const n = r.slow ?? 0;
    if (n === 0) continue;
    if (!mark || r.hour > mark.hour) mark = { hour: r.hour, slow: n };
    else if (r.hour === mark.hour) mark = { hour: mark.hour, slow: mark.slow + n };
  }
  return mark;
}

/**
 * A quiet route's single slow request (AFK-4640): where its window holds
 * fewer than `MIN_FOR_TARGET` timed looks, one of people's requests over
 * its target stands as a row of its own, since no p95 can. It stands while
 * the newest hour of the window holding any look held a slow one, and
 * clears once a later hour holds only looks within target. Readings are
 * kept by the hour, so a fast look in the slow look's own hour leaves it
 * standing: nothing says which came last. Over target is read off the
 * exact `slow` count (AFK-2213); the histogram only words how long the
 * slowest look took, as the middle of the part of its bucket past
 * `target`, so "about", and never on the target's wrong side. Null where
 * nothing is slow, or where a row was kept without its slow count.
 */
export function singleSlow(w: Pick<SpeedWindow, "readings" | "summary">, target: number): { ms: number; looks: number } | null {
  if (w.summary.timed === 0 || w.summary.timed >= MIN_FOR_TARGET) return null;
  const mark = slowMarkOf(w.readings);
  if (!mark) return null;
  const newest = w.readings.reduce<string | null>((h, r) => (r.timed > 0 && (!h || r.hour > h) ? r.hour : h), null);
  if (newest !== mark.hour) return null;
  const top = w.summary.histogram.findLastIndex((n) => n > 0);
  const upper = 2 ** (top / 4);
  // The slowest look was over target, so only the part of its bucket past the target holds it.
  const lower = Math.min(upper, Math.max(target, top <= 0 ? 0 : 2 ** ((top - 1) / 4)));
  return { ms: Math.ceil((lower + upper) / 2), looks: w.summary.timed };
}

/**
 * What stands now under `version`: each route over its target in the day
 * just gone (`day`, this install's readings since `now - DAY_MS`, its p95
 * read on the installs' before it too, `earlier`, where `day` holds too few
 * looks, `speedWindows`), and each route slower under this install
 * (`life`) than under the last (`before`) at like hours
 * (`judgeSlowerAtLikeHours`), over the hours before `hourNow`. Q5 reads
 * `day` alone, a person's refetches among them (AFK-6307): nothing carries
 * an error row from one install to the next.
 *
 * Q5 reads the front door's figures too (`door`, AFK-4641), its hours in the
 * same window: per route, the larger of the server's and the door's people's
 * requests, and of their 5xx, since every 5xx the server gives a person
 * through the door is in the door's log as well. A route the door alone saw
 * is judged on the door's.
 *
 * With `single`, the route check's alone (AFK-4640), a route whose window
 * holds 1 to 19 looks raises its Q1 or Q2 row on one slow request
 * (`singleSlow`), its reading marked `single`. The targets gate leaves it
 * off, so one slow request never holds a delivery.
 */
export function judge(q: {
  version: string;
  day: RouteReading[];
  life: RouteReading[];
  before: { version: string; readings: RouteReading[] } | null;
  /** The register's signed targets; AFK-1745's where it signs none. */
  targets?: QualityTargets;
  /** The day's readings of each install before this one, newest first (AFK-3247); absent, a route's p95 reads `day` alone. */
  earlier?: { version: string; readings: RouteReading[] }[];
  /** The front door's hours in the day's window, where its log reaches afk. */
  door?: DoorReading[];
  /** Whether a route too quiet for a p95 is judged on its single slow request (AFK-4640). */
  single?: boolean;
  /** The hour under way, which the slower rule leaves out until it is over (AFK-3536); absent, every hour is read. */
  hourNow?: string;
  /** The slower rule's fits kept across checks, given only with `hourNow`. */
  kept?: SlowerFits;
  /** Whether the install before marked refetches too, so the slower rule leaves them out on both sides (AFK-6307). */
  refetchesApart?: boolean;
}): RouteCondition[] {
  const targets = q.targets ?? TARGETS;
  const out: RouteCondition[] = [];
  for (const w of speedWindows(q.day, q.earlier)) {
    const s = w.summary;
    const quality = speedQuality(s.method);
    const target = targets[quality];
    const single = q.single ? singleSlow(w, target) : null;
    if (single) {
      out.push({
        version: q.version,
        method: s.method,
        route: s.route,
        kind: "target",
        quality,
        reading: {
          p95: s.p95,
          beforeP95: null,
          beforeVersion: null,
          requests: s.requests,
          errors: s.errors,
          target,
          ...(w.pooled ? { pooled: w.pooled } : {}),
          slowMark: slowMarkOf(w.readings),
          single,
        },
      });
    } else if (s.timed >= MIN_FOR_TARGET && s.p95 !== null && s.p95 > target) {
      out.push({
        version: q.version,
        method: s.method,
        route: s.route,
        kind: "target",
        quality,
        reading: {
          p95: s.p95,
          beforeP95: null,
          beforeVersion: null,
          requests: s.requests,
          errors: s.errors,
          target,
          ...(w.pooled ? { pooled: w.pooled } : {}),
          slowMark: slowMarkOf(w.readings),
        },
      });
    }
  }
  const door = doorFigures(q.door ?? []);
  const errorsOf = (s: Pick<RouteFigures, "method" | "route" | "requests" | "errors" | "p95">) => {
    const d = door.get(routeKey(s));
    const requests = Math.max(s.requests, d?.requests ?? 0);
    const errors = Math.max(s.errors, d?.errors ?? 0);
    if (errors > 0 && errors / requests > targets.Q5) {
      out.push({
        version: q.version,
        method: s.method,
        route: s.route,
        kind: "target",
        quality: "Q5",
        reading: {
          p95: s.p95,
          beforeP95: null,
          beforeVersion: null,
          requests,
          errors,
          target: targets.Q5,
          ...(d && d.errors > 0 ? { door: { errors: d.errors, server: s.errors } } : {}),
        },
      });
    }
  };
  const seen = new Set<string>();
  for (const s of summarise(q.day)) {
    seen.add(routeKey(s));
    errorsOf(s);
  }
  for (const k of door.keys()) {
    if (seen.has(k)) continue;
    const at = k.indexOf(" ");
    errorsOf({ method: k.slice(0, at), route: k.slice(at + 1), requests: 0, errors: 0, p95: null });
  }
  if (q.before) {
    out.push(...judgeSlowerAtLikeHours({ version: q.version, beforeVersion: q.before.version, readings: [...q.life, ...q.before.readings], hourNow: q.hourNow, kept: q.hourNow ? q.kept : undefined, refetchesApart: q.refetchesApart }));
  }
  return out;
}

