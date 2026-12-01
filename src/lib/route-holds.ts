import type { RouteHold, RouteHoldFigures, RouteReading } from "./domain/delivery-chains";
import { DAY_MS, judgeSlowerAtLikeHours, speedWindows } from "./route-judge";
import { byPeople, hourOf } from "./route-timings";

/**
 * A route held by an open todo (AFK-7384): what the route check and
 * `decide_route_flag` read of it. A hold records the route's figures over
 * the check's window when it was decided; a new spell of the row tells
 * only where it reads worse than that by the check's own slower rule.
 */

/** The key a hold and a row share: no install, so a hold outlives each. */
export const holdKey = (f: Pick<RouteHold, "method" | "route" | "kind" | "quality">) => `${f.method} ${f.route} ${f.kind} ${f.quality}`;

/**
 * Whether a hold still holds its route (AFK-10766): while its todo is open,
 * and after it closed done with a landing, until the check lifts it once an
 * install carrying that landing has served the route. Where there is no hold, nothing holds.
 */
export const holding = <H extends Pick<RouteHold, "open" | "landed" | "liftedAt">>(h: H | undefined): h is H =>
  h !== undefined && (h.open || (h.landed !== null && h.liftedAt === null));

/** An install with readings kept, as the store lists them: when its server started, and the hours of its first and last. */
export interface CheckInstall {
  version: string;
  started?: string | null;
  first: string;
  last: string;
}

/** The window the route check judges by, and the installs it reads it over. */
export interface CheckWindow {
  /** In the order their servers started, the running one among them. */
  installs: CheckInstall[];
  /** The running install's place in `installs`. */
  mine: number;
  /** The start of the day judged, an hour. */
  since: string;
  /** People's rows of every install over the day. */
  window: RouteReading[];
  /** The window's rows of the installs before the running one, newest first, each with some. */
  earlier: { version: string; readings: RouteReading[] }[];
  /**
   * When the first install that marked a person's refetches started
   * (AFK-6307), from its kept rows; null where none is kept. Every install
   * started since runs code that tallies them apart.
   */
  markedFrom?: string | null;
}

/** When an install's server started, or its first hour where it kept no start. */
export const startOf = (i: CheckInstall): string => i.started ?? i.first;

/**
 * Whether the slower rule leaves a person's refetches out on both sides
 * (AFK-6307): only where the side read as the install before started at or
 * after the first install that marked them, so its code tallied them apart
 * as this one's does, whether or not it saw any. Before that, its refetches
 * sit among people's looks, so this side keeps its own in too.
 */
export const refetchesApart = (beforeFrom: string | null, markedFrom: string | null): boolean =>
  beforeFrom !== null && markedFrom !== null && beforeFrom >= markedFrom;

/**
 * The route check's window (AFK-3247, AFK-7383), decided here alone, so a
 * hold's figures are read over the window the check judges by. Until its
 * first flush, a minute after its server started, the running install has no
 * readings kept, so the store lists it nowhere: it is the newest, begun when
 * this server was, so its first check finds the install before it.
 */
export async function checkWindow(q: {
  version: string;
  started: () => string;
  routeInstalls: () => Promise<CheckInstall[]>;
  routeReadingsBetween: (fromIso: string, toIso: string) => Promise<RouteReading[]>;
  /** The first install kept with a refetch row (AFK-6307); absent, none is read as marked. */
  firstRefetchInstall?: () => Promise<{ version: string; started: string } | null>;
  now: Date;
}): Promise<CheckWindow> {
  const kept = await q.routeInstalls();
  const installs = kept.some((i) => i.version === q.version) ? kept : [...kept, { version: q.version, started: q.started(), first: q.started(), last: q.started() }];
  const mine = installs.findIndex((i) => i.version === q.version);
  const since = hourOf(q.now.getTime() - DAY_MS);
  const window = byPeople(await q.routeReadingsBetween(since, new Date(q.now.getTime() + 3_600_000).toISOString()));
  const earlier = installs
    .slice(0, mine)
    .reverse()
    .map((i) => ({ version: i.version, readings: window.filter((r) => r.version === i.version) }))
    .filter((e) => e.readings.length > 0);
  const first = q.firstRefetchInstall ? await q.firstRefetchInstall() : null;
  const listed = first ? installs.find((i) => i.version === first.version) : undefined;
  const markedFrom = first ? (listed ? startOf(listed) : first.started) : null;
  return { installs, mine, since, window, earlier, markedFrom };
}

const figuresOf = (s: RouteHoldFigures): RouteHoldFigures => ({ requests: s.requests, errors: s.errors, timed: s.timed, p50: s.p50, p95: s.p95 });

/** Rows of every install read as one install's, for the slower rule to set against another's. */
export const readingsAs = (version: string, rs: RouteReading[]): RouteReading[] => rs.map((r) => ({ ...r, version }));

/**
 * What one check, or one decision, reads of held routes over its window.
 * Each piece is worked out once, at the first call that needs it, however
 * many holds it judges: every route's speed window (`speedWindows`), and
 * the window's rows read as one install's. Beside those, a held route
 * costs one like-hours rule (`judgeSlowerAtLikeHours`) for that route
 * alone, as the check's own `judge` costs one over its two installs.
 */
export function heldReader(w: CheckWindow, version: string, hourNow?: string) {
  let windows: Map<string, RouteHoldFigures> | null = null;
  let nowRows: RouteReading[] | null = null;
  return {
    /**
     * A route's figures over the check's window: the running install's day,
     * and the installs' before it where it held too few looks, as Q1 and Q2
     * read it. Null where the window holds none of its looks.
     */
    figures(method: string, route: string): RouteHoldFigures | null {
      windows ??= new Map(
        speedWindows(
          w.window.filter((r) => r.version === version),
          w.earlier,
        ).map((s) => [`${s.method} ${s.route}`, figuresOf(s.summary)]),
      );
      return windows.get(`${method} ${route}`) ?? null;
    },
    /**
     * Whether a held route reads worse now than when its hold was decided:
     * the check's own slower rule at like hours (AFK-3536), with the day
     * before the decision (`heldRows`, every install's rows read as one) as
     * the install before, and the check's window since the decision's hour,
     * read the same way, as this one, so a hold tells again on what the route does at like hours, never
     * on the mix of hours in either. The rule judges no route with too few
     * timed looks at like hours on either side, so a route too quiet for it
     * stays held until its todo closes.
     */
    async worse(hold: RouteHold, heldRows: () => Promise<RouteReading[]>): Promise<boolean> {
      const held = readingsAs("held", await heldRows());
      // Each rule's fits hold the thread about as long as the check's own
      // `judge` does, so the thread is let go before each: however many
      // holds are read at once, it is held for one at a time (rule 2.20).
      await new Promise((resolve) => setImmediate(resolve));
      nowRows ??= readingsAs("now", w.window);
      // The hour the hold was decided in is the decision's, so the window's
      // looks set against it are only those after it.
      const decided = hourOf(Date.parse(hold.decidedAt));
      const since = nowRows.filter((r) => r.hour > decided);
      // The held side is the day before the decision, every install's rows.
      const heldFrom = new Date(Date.parse(hold.decidedAt) - DAY_MS).toISOString();
      return judgeSlowerAtLikeHours({ version: "now", beforeVersion: "held", readings: [...since, ...held], hourNow, only: hold, refetchesApart: refetchesApart(heldFrom, w.markedFrom ?? null) }).length > 0;
    },
  };
}
