import { prepareQuietly, type PgDb } from "./connection";
import type { DoorCause, DoorReading, RouteFlag, RouteFlagKind, RouteHold, RouteReading, RouteTally } from "../domain/delivery-chains";
import { findingStatements, spellSetSql } from "./findings";

interface ReadingRow {
  version: string;
  method: string;
  route: string;
  hour: string;
  warm: boolean;
  prefetch: boolean;
  automated: boolean;
  refetch: boolean;
  started: string | null;
  requests: number;
  errors: number;
  timed: number;
  histogram: number[] | string;
  noted: number | null;
  counted: number;
  statements: number | string;
  statements_max: number;
  bytes: number | string;
  bytes_max: number;
  slow?: number | null;
  slow_wait?: number | string | null;
  slow_turn?: number | string | null;
  slow_query?: number | string | null;
  slow_other?: number | string | null;
  slow_proxy?: number | string | null;
  slow_keys?: number | string | null;
  slow_kept?: number | string | null;
  slow_render?: number | string | null;
  slow_answer?: number | string | null;
  slow_held?: number | string | null;
  processes?: number | null;
  processes_max?: number | null;
  processes_behind?: number | null;
  store_wait?: number | string | null;
  store_turn?: number | string | null;
  store_query?: number | string | null;
}

interface FlagRow {
  version: string;
  method: string;
  route: string;
  kind: RouteFlagKind;
  quality: string;
  reading: RouteFlag["reading"] | string;
  since: string;
  seen_at: string;
  cleared_at: string | null;
  woken_role: string | null;
  woken_at: string | null;
}

/**
 * Whether a route row's reading holds the slow mark `reading` holds
 * (AFK-3247): the latest slow look of its window, which a row has only where
 * one was slow and every row of it kept its slow count.
 */
const SAME_MARK = (row: string, reading: string) =>
  `(${row}.reading->'slowMark' IS NOT NULL AND jsonb_typeof(${row}.reading->'slowMark') = 'object' AND ${row}.reading->'slowMark' = ${reading}->'slowMark')`;

/**
 * Whether `reading` is a single slow request's (AFK-4640), and `row`, told,
 * last stood with another slow mark: a newer slow request, a new finding
 * however soon after the tell or the clear.
 */
const NEWER_SINGLE = (row: string, reading: string) =>
  `(jsonb_typeof(${reading}->'single') = 'object' AND ${row}.woken_at IS NOT NULL AND NOT ${SAME_MARK(row, reading)})`;

/** An `integer[]`, read as `array_to_string(histogram, ',')` so both drivers hand it back as text (AFK-8980). */
const ints = (v: number[] | string): number[] =>
  Array.isArray(v) ? v.map(Number) : v.replace(/[{}]/g, "").split(",").filter(Boolean).map(Number);

const toReading = (r: ReadingRow): RouteReading => ({
  version: r.version,
  method: r.method,
  route: r.route,
  hour: new Date(r.hour).toISOString(),
  warm: Boolean(r.warm),
  prefetch: Boolean(r.prefetch),
  automated: Boolean(r.automated),
  refetch: Boolean(r.refetch),
  started: r.started ? new Date(r.started).toISOString() : null,
  requests: Number(r.requests),
  errors: Number(r.errors),
  timed: Number(r.timed),
  histogram: ints(r.histogram),
  noted: r.noted === null || r.noted === undefined ? null : Number(r.noted),
  counted: Number(r.counted),
  statements: Number(r.statements),
  statementsMax: Number(r.statements_max),
  bytes: Number(r.bytes),
  bytesMax: Number(r.bytes_max),
  slow: orNull(r.slow),
  slowWait: orNull(r.slow_wait),
  slowTurn: orNull(r.slow_turn),
  slowQuery: orNull(r.slow_query),
  slowOther: orNull(r.slow_other),
  slowProxy: orNull(r.slow_proxy),
  slowKeys: orNull(r.slow_keys),
  slowKept: orNull(r.slow_kept),
  slowRender: orNull(r.slow_render),
  slowAnswer: orNull(r.slow_answer),
  slowHeld: orNull(r.slow_held),
  processes: orNull(r.processes),
  processesMax: orNull(r.processes_max),
  processesBehind: orNull(r.processes_behind),
  storeWait: orNull(r.store_wait),
  storeTurn: orNull(r.store_turn),
  storeQuery: orNull(r.store_query),
});

const orNull = (v: number | string | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));

/** A tally's values in the order the upsert names its columns, a figure it lacks as 0. */
function tallyArgs(t: RouteTally): (string | number | boolean | null)[] {
  return [
    t.version,
    t.method,
    t.route,
    t.hour,
    t.warm,
    t.started ?? null,
    t.requests,
    t.errors,
    t.timed,
    `{${t.histogram.join(",")}}`,
    t.noted ?? 0,
    t.counted,
    t.statements,
    t.statementsMax,
    t.bytes,
    t.bytesMax,
    t.slow ?? 0,
    Math.round(t.slowWait ?? 0),
    Math.round(t.slowTurn ?? 0),
    Math.round(t.slowQuery ?? 0),
    Math.round(t.slowOther ?? 0),
    Math.round(t.slowProxy ?? 0),
    Math.round(t.slowKeys ?? 0),
    Math.round(t.slowKept ?? 0),
    Math.round(t.slowRender ?? 0),
    Math.round(t.slowAnswer ?? 0),
    Math.round(t.slowHeld ?? 0),
    t.processes ?? 0,
    t.processesMax ?? 0,
    t.processesBehind ?? 0,
    Math.round(t.storeWait ?? 0),
    Math.round(t.storeTurn ?? 0),
    Math.round(t.storeQuery ?? 0),
  ];
}

interface HoldRow {
  method: string;
  route: string;
  kind: RouteFlagKind;
  quality: string;
  todo_id: string;
  reading: RouteHold["reading"] | string;
  figures: RouteHold["figures"] | string;
  decided_by: string | null;
  decided_at: string;
  lifted_at: string | null;
  ref: string | null;
  state: string | null;
  closed_at: string | null;
  landed: string | null;
}

const toHold = (r: HoldRow): RouteHold => ({
  method: r.method,
  route: r.route,
  kind: r.kind,
  quality: r.quality,
  todoId: r.todo_id,
  todo: r.ref ?? r.todo_id,
  open: r.state === "open",
  closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
  reading: typeof r.reading === "string" ? JSON.parse(r.reading) : r.reading,
  figures: typeof r.figures === "string" ? JSON.parse(r.figures) : r.figures,
  decidedBy: r.decided_by,
  decidedAt: new Date(r.decided_at).toISOString(),
  landed: r.landed,
  liftedAt: r.lifted_at ? new Date(r.lifted_at).toISOString() : null,
});

const toFlag = (r: FlagRow): RouteFlag => ({
  version: r.version,
  method: r.method,
  route: r.route,
  kind: r.kind,
  quality: r.quality,
  reading: typeof r.reading === "string" ? JSON.parse(r.reading) : r.reading,
  since: new Date(r.since).toISOString(),
  seenAt: new Date(r.seen_at).toISOString(),
  clearedAt: r.cleared_at ? new Date(r.cleared_at).toISOString() : null,
  wokenRole: r.woken_role,
  wokenAt: r.woken_at ? new Date(r.woken_at).toISOString() : null,
});

/**
 * Each route's timings by install (AFK-1745): what `route-timings.ts`
 * tallies in memory and adds here once a minute, an hour's row at a time,
 * and the conditions its check found in them.
 *
 * The tallies' writes are quiet (`prepareQuietly`): they come every minute
 * and no screen reads them as they arrive. A flag's are not, so Overview's
 * *Worth a look* shows it at the next read.
 */
export function makeRouteReadings(db: PgDb) {
  // A replica's tally adds into the row another already wrote: counts add,
  // maxima take the larger, and the histograms add bucket by bucket.
  // Prefetches go to a table of their own, of the same shape (AFK-2211),
  // and software's requests to another, its prefetches among them (AFK-2470),
  // and a person's tab's refetches to a third (AFK-6307).
  const addTo = (table: "route_readings" | "route_prefetches" | "route_automated" | "route_refetches") =>
    prepareQuietly(
      db,
      `INSERT INTO ${table} (version, method, route, hour, warm, started, requests, errors, timed, histogram, noted, counted, statements, statements_max, bytes, bytes_max, slow, slow_wait, slow_turn, slow_query, slow_other, slow_proxy, slow_keys, slow_kept, slow_render, slow_answer, slow_held, processes, processes_max, processes_behind, store_wait, store_turn, store_query)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::integer[], ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (version, method, route, hour, warm) DO UPDATE SET
         started = LEAST(${table}.started, excluded.started),
         requests = ${table}.requests + excluded.requests,
         errors = ${table}.errors + excluded.errors,
         timed = ${table}.timed + excluded.timed,
         histogram = ARRAY(
           SELECT COALESCE(a, 0) + COALESCE(b, 0)
             FROM unnest(${table}.histogram, excluded.histogram) WITH ORDINALITY AS t(a, b, i)
            ORDER BY i
         ),
         noted = ${table}.noted + excluded.noted,
         counted = ${table}.counted + excluded.counted,
         statements = ${table}.statements + excluded.statements,
         statements_max = GREATEST(${table}.statements_max, excluded.statements_max),
         bytes = ${table}.bytes + excluded.bytes,
         bytes_max = GREATEST(${table}.bytes_max, excluded.bytes_max),
         slow = COALESCE(${table}.slow, 0) + excluded.slow,
         slow_wait = COALESCE(${table}.slow_wait, 0) + excluded.slow_wait,
         slow_turn = COALESCE(${table}.slow_turn, 0) + excluded.slow_turn,
         slow_query = COALESCE(${table}.slow_query, 0) + excluded.slow_query,
         slow_other = COALESCE(${table}.slow_other, 0) + excluded.slow_other,
         slow_proxy = ${table}.slow_proxy + excluded.slow_proxy,
         slow_keys = ${table}.slow_keys + excluded.slow_keys,
         slow_kept = ${table}.slow_kept + excluded.slow_kept,
         slow_render = ${table}.slow_render + excluded.slow_render,
         slow_answer = ${table}.slow_answer + excluded.slow_answer,
         slow_held = ${table}.slow_held + excluded.slow_held,
         processes = COALESCE(${table}.processes, 0) + excluded.processes,
         processes_max = GREATEST(${table}.processes_max, excluded.processes_max),
         processes_behind = COALESCE(${table}.processes_behind, 0) + excluded.processes_behind,
         store_wait = ${table}.store_wait + excluded.store_wait,
         store_turn = ${table}.store_turn + excluded.store_turn,
         store_query = ${table}.store_query + excluded.store_query`,
    );
  const add = addTo("route_readings");
  const addPrefetch = addTo("route_prefetches");
  const addAutomated = addTo("route_automated");
  const addRefetch = addTo("route_refetches");
  // Page loads, prefetches, software's requests and refetches together,
  // each row marked which it is: the window's arguments are passed once for
  // each table. A software row's prefetch is not told apart: nothing judges it.
  const COLUMNS = "version, method, route, hour, warm, started, requests, errors, timed, array_to_string(histogram, ',') AS histogram, noted, counted, statements, statements_max, bytes, bytes_max, slow, slow_wait, slow_turn, slow_query, slow_other, slow_proxy, slow_keys, slow_kept, slow_render, slow_answer, slow_held, processes, processes_max, processes_behind, store_wait, store_turn, store_query";
  const both = (where: string) =>
    `SELECT ${COLUMNS}, false AS prefetch, false AS automated, false AS refetch FROM route_readings WHERE ${where}
     UNION ALL
     SELECT ${COLUMNS}, true AS prefetch, false AS automated, false AS refetch FROM route_prefetches WHERE ${where}
     UNION ALL
     SELECT ${COLUMNS}, false AS prefetch, true AS automated, false AS refetch FROM route_automated WHERE ${where}
     UNION ALL
     SELECT ${COLUMNS}, false AS prefetch, false AS automated, true AS refetch FROM route_refetches WHERE ${where}
     ORDER BY hour, version, method, route, warm, prefetch, automated, refetch`;
  const between = db.prepare(both("hour >= ? AND hour < ?"));
  const ofVersions = db.prepare(both("version IN (SELECT value FROM json_array_elements_text(?::json) AS value)"));
  // In the order their servers started (AFK-2122): two installs begun in
  // one hour tie on it. Rows from before migration 110 have no start, and
  // fall back to their first hour.
  const installs = db.prepare(
    "SELECT version, MIN(started) AS started, MIN(hour) AS first, MAX(hour) AS last FROM route_readings GROUP BY version ORDER BY COALESCE(MIN(started), MIN(hour)), version",
  );
  // A person's look at one route after a moment (AFK-11122): an hour begun after it, or a server started after it.
  const lookSince = (byMethod: boolean) =>
    db.prepare(
      `SELECT version, hour FROM route_readings
        WHERE route = ?${byMethod ? " AND method = ?" : ""} AND requests > 0 AND (hour >= ? OR started >= ?)
        ORDER BY hour, version LIMIT 1`,
    );
  const looked = lookSince(false);
  const lookedBy = lookSince(true);
  const prune = prepareQuietly(db, "DELETE FROM route_readings WHERE hour < ?");
  const prunePrefetches = prepareQuietly(db, "DELETE FROM route_prefetches WHERE hour < ?");
  const pruneAutomated = prepareQuietly(db, "DELETE FROM route_automated WHERE hour < ?");
  const pruneRefetches = prepareQuietly(db, "DELETE FROM route_refetches WHERE hour < ?");
  // The first install whose server marked a refetch (AFK-6307): from its
  // start on, every install's code tallies refetches apart.
  const firstRefetching = db.prepare(
    "SELECT version, MIN(started) AS started, MIN(hour) AS first FROM route_refetches GROUP BY version ORDER BY COALESCE(MIN(started), MIN(hour)), version LIMIT 1",
  );
  const found = findingStatements(db, "route");
  // The front door's access log (AFK-4641): counts add and the histograms
  // add bucket by bucket, as a replica's tally does above.
  const addDoor = prepareQuietly(
    db,
    `INSERT INTO door_readings (hour, method, route, status, automated, requests, histogram)
     VALUES (?, ?, ?, ?, ?, ?, ?::integer[])
     ON CONFLICT (hour, method, route, status, automated) DO UPDATE SET
       requests = door_readings.requests + excluded.requests,
       histogram = ARRAY(
         SELECT COALESCE(a, 0) + COALESCE(b, 0)
           FROM unnest(door_readings.histogram, excluded.histogram) WITH ORDINALITY AS t(a, b, i)
          ORDER BY i
       )`,
  );
  const doorSince = db.prepare("SELECT hour, method, route, status, automated, requests, array_to_string(histogram, ',') AS histogram FROM door_readings WHERE hour >= ? ORDER BY hour, method, route, status, automated");
  const pruneDoor = prepareQuietly(db, "DELETE FROM door_readings WHERE hour < ?");
  // Why the door failed what it failed (AFK-5335): counts add.
  const addCause = prepareQuietly(
    db,
    `INSERT INTO door_causes (hour, method, route, status, automated, cause, requests)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (hour, method, route, status, automated, cause) DO UPDATE SET requests = door_causes.requests + excluded.requests`,
  );
  const causesSince = db.prepare(
    "SELECT hour, method, route, status, automated, cause, requests FROM door_causes WHERE hour >= ? ORDER BY hour, method, route, status, automated, cause",
  );
  const pruneCauses = prepareQuietly(db, "DELETE FROM door_causes WHERE hour < ?");

  // A condition back after it stayed cleared past its hold, an hour
  // (`READINGS.route`, AFK-2138), is a new spell: it takes a new `since`, and
  // its stamp comes off so the next check tells its owner once. Back sooner,
  // it carries on its old spell, so a row hovering at its target tells
  // nobody again. So does one back however late with the slow mark it last
  // stood with (AFK-3247): only the day's window moved, dropping fast looks,
  // and no slow look came since. A single slow request's row told with
  // another mark is new whenever it comes (AFK-4640): a newer slow request.
  const upsertFlag = db.prepare(
    `INSERT INTO route_flags (version, method, route, kind, quality, reading, since, seen_at)
     VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, ?)
     ON CONFLICT (version, method, route, kind, quality) DO UPDATE SET
       reading = excluded.reading, seen_at = excluded.seen_at, cleared_at = NULL,
       ${spellSetSql("route", SAME_MARK("route_flags", "excluded.reading"), NEWER_SINGLE("route_flags", "excluded.reading"))}`,
  );
  // The same for a route an open todo holds (AFK-7384), its new spell not
  // worse than when the hold was decided: it goes in stamped for its owner,
  // in the statement that writes the spell, so it never stands untold.
  const upsertHeldFlag = db.prepare(
    `INSERT INTO route_flags (version, method, route, kind, quality, reading, since, seen_at, woken_role, woken_at)
     VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?)
     ON CONFLICT (version, method, route, kind, quality) DO UPDATE SET
       reading = excluded.reading, seen_at = excluded.seen_at, cleared_at = NULL,
       ${spellSetSql("route", SAME_MARK("route_flags", "excluded.reading"), NEWER_SINGLE("route_flags", "excluded.reading"), true)}`,
  );
  const decideHold = db.prepare(
    `INSERT INTO route_holds (method, route, kind, quality, todo_id, reading, figures, decided_by, decided_at)
     VALUES (?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?)
     ON CONFLICT (method, route, kind, quality) DO UPDATE SET
       todo_id = excluded.todo_id, reading = excluded.reading, figures = excluded.figures,
       decided_by = excluded.decided_by, decided_at = excluded.decided_at, lifted_at = NULL`,
  );
  // A todo closed done carries the newest commit it landed on afk's repo
  // (AFK-10766), read from `idx_landings_branch` by product, repo and ref: the
  // routes held are afk's own server's, so only that repo's landing fixes one.
  const holds = db.prepare(
    `SELECT h.*, t.ref, t.state, t.closed_at,
            CASE WHEN t.state = 'closed' AND t.outcome = 'done' THEN
              (SELECT l.landed_sha FROM landings l
                WHERE l.product_id = t.product_id AND l.ref = t.ref AND l.repo_name = 'afk' AND l.state = 'landed' AND l.landed_sha IS NOT NULL
                ORDER BY l.ended_at DESC NULLS LAST LIMIT 1)
            END AS landed
       FROM route_holds h LEFT JOIN todos t ON t.id = h.todo_id ORDER BY h.decided_at, h.route, h.method`,
  );
  const liftHold = db.prepare(
    "UPDATE route_holds SET lifted_at = ? WHERE method = ? AND route = ? AND kind = ? AND quality = ? AND todo_id = ? AND lifted_at IS NULL RETURNING method",
  );
  const unstampHeld = db.prepare("UPDATE route_flags SET woken_role = NULL, woken_at = NULL WHERE method = ? AND route = ? AND kind = ? AND quality = ? AND cleared_at IS NULL");
  const pruneHolds = db.prepare("DELETE FROM route_holds WHERE lifted_at < ?");
  // A target row new under this install carries the spell of the newest row
  // for its method, route and quality under an earlier install, where that
  // row was told and either is the install before's and still stood when
  // this install's server started (AFK-2415), or last stood with the slow
  // mark the new row has (AFK-3247): one statement, so the row goes in
  // stamped and never stands untold. A single slow request's row carries on
  // that mark alone (AFK-4640), since a newer slow request is a new finding.
  // A row of its own under this install, in any state, keeps it as it is.
  const carry = db.prepare(
    `INSERT INTO route_flags (version, method, route, kind, quality, reading, since, seen_at, woken_role, woken_at)
     SELECT n.version, b.method, b.route, b.kind, b.quality, n.reading, b.since, n.seen_at, b.woken_role, b.woken_at
       FROM (SELECT ?::text AS version, ?::jsonb AS reading, ?::timestamptz AS seen_at, ?::text AS from_version, ?::timestamptz AS stood_at) n,
            LATERAL (SELECT * FROM route_flags l
                      WHERE l.version <> n.version AND l.method = ? AND l.route = ? AND l.kind = 'target' AND l.quality = ?
                      ORDER BY l.seen_at DESC LIMIT 1) b
      WHERE b.woken_at IS NOT NULL
        AND ((jsonb_typeof(n.reading->'single') IS DISTINCT FROM 'object' AND b.version = n.from_version AND (b.cleared_at IS NULL OR b.cleared_at >= n.stood_at)) OR ${SAME_MARK("b", "n.reading")})
     ON CONFLICT (version, method, route, kind, quality) DO NOTHING
     RETURNING version`,
  );
  const openFlags = db.prepare("SELECT * FROM route_flags WHERE cleared_at IS NULL ORDER BY since, route, method");
  const keysOf = (fs: Pick<RouteFlag, "version" | "method" | "route" | "kind" | "quality">[]) =>
    fs.map(({ version, method, route, kind, quality }) => ({ version, method, route, kind, quality }));

  return {
    /** Add a minute's tallies into their hours' rows: page loads' in `route_readings`, prefetches' in `route_prefetches`, software's in `route_automated`, refetches' in `route_refetches`. */
    async addRouteTallies(tallies: RouteTally[]): Promise<void> {
      if (tallies.length === 0) return;
      await db.transaction(async () => {
        for (const t of tallies) {
          await (t.automated ? addAutomated : t.prefetch ? addPrefetch : t.refetch ? addRefetch : add).run(...tallyArgs(t));
        }
      })();
    },

    /** Every hour's row from `fromIso` up to `toIso`, every install, prefetches' marked `prefetch`, software's `automated` and refetches' `refetch`. */
    async routeReadingsBetween(fromIso: string, toIso: string): Promise<RouteReading[]> {
      return ((await between.all(fromIso, toIso, fromIso, toIso, fromIso, toIso, fromIso, toIso)) as ReadingRow[]).map(toReading);
    },

    /** Every hour's row of these installs, as long as they are kept, prefetches' marked `prefetch`, software's `automated` and refetches' `refetch`. */
    async routeReadingsOf(versions: string[]): Promise<RouteReading[]> {
      if (versions.length === 0) return [];
      const v = JSON.stringify(versions);
      return ((await ofVersions.all(v, v, v, v)) as ReadingRow[]).map(toReading);
    },

    /** The first install kept with a refetch row (AFK-6307), with when its server started, or its first hour where it kept no start; null where none is kept. */
    async firstRefetchInstall(): Promise<{ version: string; started: string } | null> {
      const r = (await firstRefetching.get()) as { version: string; started: string | null; first: string } | undefined;
      return r ? { version: r.version, started: new Date(r.started ?? r.first).toISOString() } : null;
    },

    /** Add a minute's tallies of the front door's access log into their hours' rows (AFK-4641). */
    async addDoorTallies(tallies: DoorReading[]): Promise<void> {
      if (tallies.length === 0) return;
      await db.transaction(async () => {
        for (const t of tallies) await addDoor.run(t.hour, t.method, t.route, t.status, t.automated, t.requests, `{${t.histogram.join(",")}}`);
      })();
    },

    /** Add a minute's causes of the front door's failed answers into their hours' rows (AFK-5335). */
    async addDoorCauses(causes: DoorCause[]): Promise<void> {
      if (causes.length === 0) return;
      await db.transaction(async () => {
        for (const c of causes) await addCause.run(c.hour, c.method, c.route, c.status, c.automated, c.cause, c.requests);
      })();
    },

    /** Every hour's causes of the front door's failed answers from `fromIso` on. */
    async doorCausesSince(fromIso: string): Promise<DoorCause[]> {
      const rows = (await causesSince.all(fromIso)) as { hour: string; method: string; route: string; status: number; automated: boolean; cause: string; requests: number }[];
      return rows.map((r) => ({
        hour: new Date(r.hour).toISOString(),
        method: r.method,
        route: r.route,
        status: Number(r.status),
        automated: Boolean(r.automated),
        cause: r.cause,
        requests: Number(r.requests),
      }));
    },

    /** Every hour's row of the front door's access log from `fromIso` on. */
    async doorReadingsSince(fromIso: string): Promise<DoorReading[]> {
      const rows = (await doorSince.all(fromIso)) as { hour: string; method: string; route: string; status: number; automated: boolean; requests: number; histogram: number[] | string }[];
      return rows.map((r) => ({
        hour: new Date(r.hour).toISOString(),
        method: r.method,
        route: r.route,
        status: Number(r.status),
        automated: Boolean(r.automated),
        requests: Number(r.requests),
        histogram: ints(r.histogram),
      }));
    },

    /**
     * The first hour a person looked at `route` (by `method`, where given)
     * after `sinceIso`, and the install that served it, or null (AFK-11122):
     * an hour begun at or after it, or one an install started at or after it
     * served, so a look in the hour before is never read as after.
     */
    async firstRouteLookSince(route: string, method: string | null, sinceIso: string): Promise<{ version: string; hour: string } | null> {
      const r = (await (method ? lookedBy.get(route, method, sinceIso, sinceIso) : looked.get(route, sinceIso, sinceIso))) as { version: string; hour: string | Date } | undefined;
      return r ? { version: r.version, hour: new Date(r.hour).toISOString() } : null;
    },

    /** Each install with readings kept, in the order its server started: when, where kept, and the hours of its first and last. */
    async routeInstalls(): Promise<RouteInstall[]> {
      return ((await installs.all()) as { version: string; started: string | null; first: string; last: string }[]).map((r) => ({
        version: r.version,
        started: r.started ? new Date(r.started).toISOString() : null,
        first: new Date(r.first).toISOString(),
        last: new Date(r.last).toISOString(),
      }));
    },

    /** Drop hours before `beforeIso`, the front door's too, and flags cleared and holds lifted before it. */
    async pruneRouteReadings(beforeIso: string): Promise<void> {
      await prune.run(beforeIso);
      await prunePrefetches.run(beforeIso);
      await pruneAutomated.run(beforeIso);
      await pruneRefetches.run(beforeIso);
      await pruneDoor.run(beforeIso);
      await pruneCauses.run(beforeIso);
      await found.prune(beforeIso);
      await pruneHolds.run(beforeIso);
    },

    /**
     * A condition the check found standing: new, or seen again with its
     * reading now. One back an hour or more after it cleared starts a new
     * spell, untold; one back sooner keeps its spell and its stamp.
     */
    async noteRouteFlag(f: Pick<RouteFlag, "version" | "method" | "route" | "kind" | "quality" | "reading">, at: string, held?: string): Promise<void> {
      if (held) await upsertHeldFlag.run(f.version, f.method, f.route, f.kind, f.quality, JSON.stringify(f.reading), at, at, held, at);
      else await upsertFlag.run(f.version, f.method, f.route, f.kind, f.quality, JSON.stringify(f.reading), at, at);
    },

    /**
     * Record the open todo that holds a route row's fix (AFK-7384), with the
     * row's reading and the route's figures now, in place of any hold on the
     * same method, route, kind and quality before it.
     */
    async decideRouteFlag(h: Pick<RouteHold, "method" | "route" | "kind" | "quality" | "todoId" | "reading" | "figures" | "decidedBy" | "decidedAt">): Promise<void> {
      await decideHold.run(h.method, h.route, h.kind, h.quality, h.todoId, JSON.stringify(h.reading), JSON.stringify(h.figures), h.decidedBy, h.decidedAt);
    },

    /** Every route hold, with its todo's ref and whether it is still open. */
    async routeHolds(): Promise<RouteHold[]> {
      return ((await holds.all()) as HoldRow[]).map(toHold);
    },

    /**
     * Lift a hold whose todo closed (AFK-7384): stamped lifted at `at`, and
     * every row still standing for its route has its stamp taken off, so the
     * check tells it again. Whether it was lifted here; one lifted already,
     * or decided again for another todo since it was read, is left alone.
     */
    async liftRouteHold(h: Pick<RouteHold, "method" | "route" | "kind" | "quality" | "todoId">, at: string): Promise<boolean> {
      return await db.transaction(async () => {
        const lifted = (await liftHold.all(at, h.method, h.route, h.kind, h.quality, h.todoId)) as unknown[];
        if (lifted.length === 0) return false;
        await unstampHeld.run(h.method, h.route, h.kind, h.quality);
        return true;
      })();
    },

    /**
     * A target condition new under its install, carried on the spell of the
     * newest row of the same method, route and quality under an earlier
     * install: inserted with that row's `since` and stamp where that row was
     * told and either is `from`'s, the install before, and had not cleared
     * before `stoodAt`, the start of this install's server (AFK-2415), or
     * last stood with the condition's slow mark (AFK-3247). Whether it was
     * carried; `noteRouteFlag` then sees it as standing.
     */
    async carryRouteFlag(f: Pick<RouteFlag, "version" | "method" | "route" | "quality" | "reading">, from: string | null, stoodAt: string, at: string): Promise<boolean> {
      const rows = (await carry.all(f.version, JSON.stringify(f.reading), at, from, stoodAt, f.method, f.route, f.quality)) as unknown[];
      return rows.length > 0;
    },

    /** The conditions standing now. */
    async openRouteFlags(): Promise<RouteFlag[]> {
      return ((await openFlags.all()) as FlagRow[]).map(toFlag);
    },

    /** Conditions the check no longer finds. */
    async clearRouteFlags(fs: Pick<RouteFlag, "version" | "method" | "route" | "kind" | "quality">[], at: string): Promise<void> {
      await found.clear(keysOf(fs), at);
    },

    /**
     * Claim conditions for the owner about to hear of them (AFK-2106): each
     * still standing and never yet told is stamped with `role` and `at`, so
     * it reaches its owner once. Returns the conditions claimed, oldest
     * first; one cleared or claimed since it was read is left out.
     */
    async claimRouteFlags(fs: Pick<RouteFlag, "version" | "method" | "route" | "kind" | "quality">[], role: string, at: string): Promise<RouteFlag[]> {
      const rows = ((await found.claim(keysOf(fs), role, at)) as FlagRow[]).map(toFlag);
      return rows.sort((a, b) => a.since.localeCompare(b.since) || a.route.localeCompare(b.route) || a.method.localeCompare(b.method));
    },

    /** Undo `claimRouteFlags` for words that never arrived: each stamp taken off where it is still that claim's. */
    async unclaimRouteFlags(fs: Pick<RouteFlag, "version" | "method" | "route" | "kind" | "quality">[], role: string, at: string): Promise<void> {
      await found.unclaim(keysOf(fs), role, at);
    },
  };
}

export type RouteReadings = ReturnType<typeof makeRouteReadings>;

/** An install with readings kept: when its server first started, where kept, and the hours of its first and last. */
export interface RouteInstall {
  version: string;
  started: string | null;
  first: string;
  last: string;
}
