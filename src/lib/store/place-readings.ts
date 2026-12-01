import { prepareQuietly, type PgDb } from "./connection";
import type { PlaceTally, RouteReading } from "../domain/delivery-chains";

interface Row {
  product_id: string;
  target: string;
  url: string;
  hour: string;
  version: string;
  status: string;
  requests: number;
  errors: number;
  histogram: number[] | string;
  bytes: number | string;
  bytes_max: number;
}

interface ProbeRow {
  target: string;
  url: string;
  status: string;
  ms: number;
  at: string | Date;
  failures: number;
  failing_since: string | Date | null;
}

/** One probed URL's outcome in a minute, as `notePlaceProbes` keeps it. */
export interface PlaceProbeNote {
  target: string;
  url: string;
  status: string;
  ms: number;
  failed: boolean;
}

/** One probed URL's last outcome, and its run of consecutive failed minutes (AFK-2877). */
export interface PlaceProbeRow {
  target: string;
  url: string;
  status: string;
  ms: number;
  at: string;
  failures: number;
  failingSince: string | null;
}

/** An `integer[]`, read as `array_to_string(histogram, ',')` so both drivers hand it back as text (AFK-8980). */
const ints = (v: number[] | string): number[] =>
  Array.isArray(v) ? v.map(Number) : v.replace(/[{}]/g, "").split(",").filter(Boolean).map(Number);

/**
 * A probed URL's hour as a route reading (AFK-1745's shape), so the route
 * check's `judge` reads a place as it reads this board: each URL a GET route,
 * every probe timed, none counted for statements, and never a warm-up.
 */
const toReading = (r: Row): RouteReading => ({
  version: r.version,
  method: "GET",
  route: r.url,
  hour: new Date(r.hour).toISOString(),
  warm: false,
  requests: Number(r.requests),
  errors: Number(r.errors),
  timed: Number(r.requests),
  histogram: ints(r.histogram),
  noted: 0,
  counted: 0,
  statements: 0,
  statementsMax: 0,
  bytes: Number(r.bytes),
  bytesMax: Number(r.bytes_max),
});

/**
 * Each delivery target's probed URLs, timed by the hour (AFK-1753): what the
 * probe clock (`probes.ts`) adds once a minute and the measured `targets`
 * gate reads over a soak or a watch. Writes are quiet, as route readings'
 * are: they come every minute and no screen reads them as they arrive.
 */
export function makePlaceReadings(db: PgDb) {
  const add = prepareQuietly(
    db,
    `INSERT INTO place_readings (product_id, target, url, hour, version, status, requests, errors, histogram, bytes, bytes_max)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::integer[], ?, ?)
     ON CONFLICT (product_id, target, url, hour, version, status) DO UPDATE SET
       requests = place_readings.requests + excluded.requests,
       errors = place_readings.errors + excluded.errors,
       histogram = ARRAY(
         SELECT COALESCE(a, 0) + COALESCE(b, 0)
           FROM unnest(place_readings.histogram, excluded.histogram) WITH ORDINALITY AS t(a, b, i)
          ORDER BY i
       ),
       bytes = place_readings.bytes + excluded.bytes,
       bytes_max = GREATEST(place_readings.bytes_max, excluded.bytes_max)`,
  );
  const between = db.prepare(
    `SELECT product_id, target, url, hour, version, status, requests, errors, array_to_string(histogram, ',') AS histogram, bytes, bytes_max
       FROM place_readings WHERE product_id = ? AND target = ? AND hour >= ? AND hour < ? ORDER BY hour, url, version, status`,
  );
  const any = db.prepare("SELECT 1 FROM place_readings WHERE product_id = ? AND target = ? LIMIT 1");
  const since = db.prepare(
    `SELECT target, url, version, status, SUM(requests)::int AS requests, SUM(errors)::int AS errors, MAX(hour) AS hour
       FROM place_readings WHERE product_id = ? AND hour >= ?
      GROUP BY target, url, version, status ORDER BY target, url, version, status`,
  );
  const prune = prepareQuietly(db, "DELETE FROM place_readings WHERE hour < ?");
  // A late answer, kept under an earlier minute than the row already holds, changes nothing.
  const noteProbe = prepareQuietly(
    db,
    `INSERT INTO place_probes (product_id, target, url, status, ms, at, failures, failing_since)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (product_id, target, url) DO UPDATE SET
       status = excluded.status, ms = excluded.ms, at = excluded.at,
       failures = CASE WHEN excluded.failures > 0 THEN place_probes.failures + 1 ELSE 0 END,
       failing_since = CASE WHEN excluded.failures > 0 THEN COALESCE(place_probes.failing_since, excluded.at) ELSE NULL END
     WHERE place_probes.at < excluded.at`,
  );
  const probesOf = db.prepare("SELECT * FROM place_probes WHERE product_id = ? ORDER BY target, url");
  const pruneProbes = prepareQuietly(db, "DELETE FROM place_probes WHERE at < ?");

  return {
    /** Add a minute's probes into their hours' rows. */
    async addPlaceTallies(tallies: PlaceTally[]): Promise<void> {
      if (tallies.length === 0) return;
      await db.transaction(async () => {
        for (const t of tallies) {
          await add.run(t.productId, t.target, t.url, t.hour, t.version, t.status, t.requests, t.errors, `{${t.histogram.join(",")}}`, t.bytes, t.bytesMax);
        }
      })();
    },

    /**
     * A target's readings over a window, as route readings: every hour that
     * overlaps it, so the hour a delivery finished in is read whole. Null
     * where this board has never kept a reading of that target, which the
     * gate says apart from a window that holds none.
     */
    async placeReadingsBetween(productId: string, target: string, fromIso: string, toIso: string): Promise<RouteReading[] | null> {
      const from = new Date(fromIso);
      from.setUTCMinutes(0, 0, 0);
      const rows = (await between.all(productId, target, from.toISOString(), toIso)) as Row[];
      if (rows.length === 0 && !(await any.get(productId, target))) return null;
      return rows.map(toReading);
    },

    /**
     * A product's probes since the hour `sinceIso` falls in (AFK-4639), as
     * `list_deliveries` shows them: each target's probe, version and status,
     * with how many probes answered so and how many of those failed.
     */
    async placeProbesSince(productId: string, sinceIso: string): Promise<PlaceProbeCount[]> {
      const from = new Date(sinceIso);
      from.setUTCMinutes(0, 0, 0);
      const rows = (await since.all(productId, from.toISOString())) as { target: string; url: string; version: string; status: string; requests: number; errors: number; hour: string | Date }[];
      return rows.map((r) => ({ target: r.target, probe: r.url, version: r.version, status: r.status, requests: Number(r.requests), errors: Number(r.errors), lastHour: new Date(r.hour).toISOString() }));
    },

    /**
     * A minute's outcomes as each probed URL's last one (AFK-2877): a
     * failure lengthens the URL's run of failed minutes, and anything else
     * ends it. Kept in the store, so a restart loses neither.
     */
    async notePlaceProbes(productId: string, outcomes: PlaceProbeNote[], atIso: string): Promise<void> {
      if (outcomes.length === 0) return;
      await db.transaction(async () => {
        for (const o of outcomes) {
          await noteProbe.run(productId, o.target, o.url, o.status, o.ms, atIso, o.failed ? 1 : 0, o.failed ? atIso : null);
        }
      })();
    },

    /** Each probed URL's last outcome and run, of one product. */
    async listPlaceProbes(productId: string): Promise<PlaceProbeRow[]> {
      return ((await probesOf.all(productId)) as ProbeRow[]).map((r) => ({
        target: r.target,
        url: r.url,
        status: r.status,
        ms: Number(r.ms),
        at: new Date(r.at).toISOString(),
        failures: Number(r.failures),
        failingSince: r.failing_since ? new Date(r.failing_since).toISOString() : null,
      }));
    },

    /** Drop hours before `beforeIso`, and last outcomes of URLs no probe has read since. */
    async prunePlaceReadings(beforeIso: string): Promise<void> {
      await prune.run(beforeIso);
      await pruneProbes.run(beforeIso);
    },
  };
}

export type PlaceReadings = ReturnType<typeof makePlaceReadings>;

/** One target's probe answering one status, counted over a window (AFK-4639). */
export interface PlaceProbeCount {
  target: string;
  /** The URL a bare GET reads, or the key of a probe in another form. */
  probe: string;
  version: string;
  status: string;
  requests: number;
  errors: number;
  /** The latest hour it answered so in. */
  lastHour: string;
}
