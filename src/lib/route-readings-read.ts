import { listProducts } from "./store/bound/products";
import { openRouteFlags, routeInstalls, routeReadingsBetween } from "./store/bound/route-readings";
import { stallReadingsBetween } from "./store/bound/stall-readings";
import type { RouteFlag, RouteReading, StallTally } from "./domain/delivery-chains";
import { readQualityTargets } from "./quality-targets";
import type { QualityTargets } from "./quality-target-types";
import { afkOf, byPeople, DAY_MS, hourOf, runningVersion, summarise, TARGETS, type RouteSummary } from "./route-timings";

/** A route's summary as a read hands it out: its histogram left behind. */
export type RouteFigures = Omit<RouteSummary, "histogram">;

export interface RouteReadingsRead {
  /** The install this server runs. */
  running: string;
  from: string;
  to: string;
  /** What the check judges by: afk's accepted Quality register's `targets:` line, or AFK-1745's where it signs none. */
  targets: QualityTargets;
  /** Where `targets` came from: the register's line, or why it was AFK-1745's. */
  targetsFrom: string;
  /** Each install with readings kept, oldest first, by the hours of its first and last. */
  installs: { version: string; first: string; last: string }[];
  /** Each route over the window as people met it, its servers' warm-ups included (AFK-4642), prefetches, software's requests and people's refetches left out, every install together, slowest p95 first: the looks Q1 and Q2 judge. */
  routes: RouteFigures[];
  /** The same, install by install, so one can be compared with the last. */
  byInstall: { version: string; routes: RouteFigures[] }[];
  /** What people were answered in a server's warm-up (`WARM_UP_MS`), install by install: in `routes` and `byInstall` too, and on its own here to read a slow start by. */
  warmUp: { version: string; routes: RouteFigures[] }[];
  /** Next's link prefetches (AFK-2211), warm-up and all, install by install: nobody waited on them, so nothing judges them, but what they cost stays readable. */
  prefetches: { version: string; routes: RouteFigures[] }[];
  /** Software's requests (AFK-2470), from a script or a session's browser, prefetches and warm-up included, install by install: no person waited on them, so nothing judges them. */
  automated: { version: string; routes: RouteFigures[] }[];
  /** A person's tab fetching again an answer it already draws (AFK-6307), at a nudge, a poll or a kept answer's remount, warm-up included, install by install: no Q1 or Q2 target reads them, and Q5 counts their 5xx beside `routes`' own. */
  refetches: { version: string; routes: RouteFigures[] }[];
  /** What the check holds standing now. */
  standing: RouteFlag[];
  /**
   * The server's stalls over the window (AFK-2295), install by install and
   * process by process, warm-up and all: how many windows were held past
   * `AFK_STALL_MS`, the longest, the time held, what V8's collections took
   * of it (AFK-6912), and each hour's row. Not
   * narrowed by `route` or `method`, since a stall holds every route alike.
   */
  stalls: StallFigures[];
}

/** One process's stalls under one install over a window, in ms. */
export interface StallFigures {
  version: string;
  role: string;
  stalls: number;
  longestMs: number;
  heldMs: number;
  /** What collections took inside those stalls, from the hours that read it; null where none did. */
  gcMs: number | null;
  hours: Omit<StallTally, "version" | "role">[];
}

/** Stall rows, summed by install and process, in the order their hours first came. */
export function stallFigures(rows: StallTally[]): StallFigures[] {
  const by = new Map<string, StallFigures>();
  for (const r of rows) {
    const key = `${r.version}\u0000${r.role}`;
    let f = by.get(key);
    if (!f) by.set(key, (f = { version: r.version, role: r.role, stalls: 0, longestMs: 0, heldMs: 0, gcMs: null, hours: [] }));
    f.stalls += r.stalls;
    f.longestMs = Math.max(f.longestMs, r.longestMs);
    f.heldMs += r.heldMs;
    if (r.gcMs != null) f.gcMs = (f.gcMs ?? 0) + r.gcMs;
    const { version: _v, role: _r, ...hour } = r;
    f.hours.push(hour);
  }
  return [...by.values()];
}

const figures = (s: RouteSummary): RouteFigures => {
  const { histogram: _histogram, ...rest } = s;
  return rest;
};

const slowestFirst = (a: RouteFigures, b: RouteFigures) => (b.p95 ?? -1) - (a.p95 ?? -1) || a.route.localeCompare(b.route);

/**
 * A window's rows as the read hands them back. `routes` and `byInstall` are
 * what people met, the warm-up included (`byPeople`, AFK-4642), as the check
 * judges them; the warm-up comes apart as well, as `warmUp` (AFK-1805). Next's
 * link prefetches are left out, handed back apart as `prefetches`
 * (AFK-2211), and so are software's requests, as `automated` (AFK-2470),
 * and a person's refetches, as `refetches` (AFK-6307), so each route's p95
 * is the one Q1 or Q2 judges.
 */
export function routeFigures(all: RouteReading[]): Pick<RouteReadingsRead, "routes" | "byInstall" | "warmUp" | "prefetches" | "automated" | "refetches"> {
  const people = byPeople(all).filter((r) => !r.refetch);
  const byVersion = (rs: RouteReading[]) =>
    [...new Set(rs.map((r) => r.version))].map((version) => ({
      version,
      routes: summarise(rs.filter((r) => r.version === version)).map(figures).sort(slowestFirst),
    }));
  return {
    routes: summarise(people).map(figures).sort(slowestFirst),
    byInstall: byVersion(people),
    warmUp: byVersion(people.filter((r) => r.warm)),
    prefetches: byVersion(all.filter((r) => r.prefetch)),
    automated: byVersion(all.filter((r) => r.automated)),
    refetches: byVersion(all.filter((r) => r.refetch)),
  };
}

/**
 * Route timings over a window (AFK-1745): what `/api/status/routes` and
 * `read_route_readings` hand back, and what AFK-1752's gate reads of a place
 * over its soak. The window is whole hours: `from` falls back to the start
 * of its hour, and a day before now where none is given. The figures are
 * `routeFigures`'. The server's stalls come beside them as `stalls`
 * (AFK-2295).
 */
export async function readRouteReadings(
  q: { from?: string | null; to?: string | null; route?: string | null; method?: string | null },
  now = new Date(),
): Promise<RouteReadingsRead> {
  const to = q.to ? new Date(q.to).toISOString() : now.toISOString();
  const from = hourOf(new Date(q.from ?? now.getTime() - DAY_MS).getTime());
  const method = q.method?.toUpperCase() ?? null;
  const all = (await routeReadingsBetween(from, to)).filter(
    (r) => (!q.route || r.route === q.route) && (!method || r.method === method),
  );
  const afk = afkOf(await listProducts("active"));
  const signed = afk ? await readQualityTargets(afk.id) : { ok: false as const, why: "there is no afk product" };
  return {
    running: runningVersion(),
    from,
    to,
    targets: signed.ok ? signed.targets : TARGETS,
    targetsFrom: signed.ok ? `afk's Quality register: ${signed.line}` : `AFK-1745's, since ${signed.why}`,
    installs: await routeInstalls(),
    ...routeFigures(all),
    standing: (await openRouteFlags()).filter((f) => (!q.route || f.route === q.route) && (!method || f.method === method)),
    stalls: stallFigures(await stallReadingsBetween(from, to)),
  };
}
