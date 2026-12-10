import type { CodeHealthBegan, CodeHealthLanded, MainCounts, MainHotspot, MainReading } from "../domain/code-health";
import type { PgDb } from "./connection";

/**
 * The daily readings of each repo at main whole (AFK-11278,
 * `../code-health/main-sweep.ts`): a row written `running` as a reading
 * starts and settled once it ends, read or failed. Nothing a landing, a
 * check run or Speed reads touches them. Beside them, the reads Metrics'
 * Code health section makes of the code-health records (AFK-11279).
 */

interface Row {
  id: string;
  product_id: string;
  repo: string;
  started_at: string | Date;
  ended_at: string | Date | null;
  state: string;
  sha: string | null;
  why: string | null;
  failures: number;
  files_read: number | null;
  files_unread: number | null;
  functions_read: number | null;
  functions_past: number | null;
  files_past: number | null;
  changed_with_findings: number | null;
  files_with_findings: number | null;
  hotspots: string | null;
  peak_bytes: string | number | null;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();
const count = (v: number | null) => v ?? 0;
const bytes = (v: string | number | null) => (v === null ? null : Number(v));
const hotspotsOf = (v: string | null): MainHotspot[] => (v ? (JSON.parse(v) as MainHotspot[]) : []);

function countsOf(r: Row): MainCounts {
  return {
    filesRead: count(r.files_read),
    filesUnread: count(r.files_unread),
    functionsRead: count(r.functions_read),
    functionsPast: count(r.functions_past),
    filesPast: count(r.files_past),
    changedWithFindings: count(r.changed_with_findings),
    filesWithFindings: r.files_with_findings,
    hotspots: hotspotsOf(r.hotspots),
    peakBytes: bytes(r.peak_bytes),
  };
}

function toReading(r: Row): MainReading {
  const base = { id: r.id, productId: r.product_id, repo: r.repo, startedAt: iso(r.started_at), endedAt: r.ended_at ? iso(r.ended_at) : null, sha: r.sha, failures: Number(r.failures) };
  if (r.state === "running") return { ...base, state: "running" };
  if (r.state === "failed") return { ...base, state: "failed", why: r.why ?? "" };
  return { ...base, state: "read", counts: countsOf(r) };
}

const NEWEST = "ORDER BY started_at DESC, seq DESC";

/**
 * How long before a range Metrics' Code health section seeks a landing that
 * landed inside it, by when it was asked (AFK-11279): a week, past any
 * queue's wait, since a landing waits its turn behind a few hours of others
 * at most and one held longer ends held rather than landed.
 */
export const LANDED_SLACK_DAYS = 7;

/** The reading a landing's run counts new or changed functions under (`READING_NAMES.newOrChanged`): where it began. */
const COUNTED_READING = "functions new or changed";

export function makeCodeHealthReadings(db: PgDb) {
  /** The repo's newest settled reading before `id`, which a failure counts on from. */
  async function settledBefore(id: string): Promise<{ state: string; failures: number } | undefined> {
    return (await db
      .prepare(
        `SELECT r.state, r.failures FROM code_health_readings r, code_health_readings me
         WHERE me.id = ? AND r.product_id = me.product_id AND r.repo = me.repo AND r.id <> me.id AND r.state <> 'running'
           AND (r.started_at, r.seq) < (me.started_at, me.seq)
         ORDER BY r.started_at DESC, r.seq DESC LIMIT 1`,
      )
      .get(id)) as { state: string; failures: number } | undefined;
  }

  return {
    /** Mark a reading of the repo running from `at`. */
    async startMainReading(r: { id: string; productId: string; repo: string; at: string }): Promise<void> {
      await db.prepare(`INSERT INTO code_health_readings (id, product_id, repo, started_at, state) VALUES (?, ?, ?, ?, 'running')`).run(r.id, r.productId, r.repo, r.at);
    },

    /** Settle a running reading as read, with what it counted; one already settled, as a stale mark is, stays as it was. */
    async keepMainReading(id: string, at: string, sha: string, c: MainCounts): Promise<void> {
      await db
        .prepare(
          `UPDATE code_health_readings SET state = 'read', ended_at = ?, sha = ?, failures = 0, files_read = ?, files_unread = ?, functions_read = ?,
             functions_past = ?, files_past = ?, changed_with_findings = ?, files_with_findings = ?, hotspots = ?, peak_bytes = ?
           WHERE id = ? AND state = 'running'`,
        )
        .run(at, sha, c.filesRead, c.filesUnread, c.functionsRead, c.functionsPast, c.filesPast, c.changedWithFindings, c.filesWithFindings, JSON.stringify(c.hotspots), c.peakBytes, id);
    },

    /** Settle a running reading as failed, with why, counting it onto the repo's failures in a row. */
    async failMainReading(id: string, at: string, why: string, sha: string | null = null): Promise<void> {
      const before = await settledBefore(id);
      const failures = before?.state === "failed" ? Number(before.failures) + 1 : 1;
      await db.prepare(`UPDATE code_health_readings SET state = 'failed', ended_at = ?, why = ?, sha = ?, failures = ? WHERE id = ? AND state = 'running'`).run(at, why, sha, failures, id);
    },

    /** Each repo's newest reading, of every product. */
    async latestMainReadings(): Promise<MainReading[]> {
      const rows = (await db.prepare(`SELECT DISTINCT ON (product_id, repo) * FROM code_health_readings ORDER BY product_id, repo, started_at DESC, seq DESC`).all()) as Row[];
      return rows.map(toReading);
    },

    /**
     * Every repo's settled readings started in `[from, to)`, oldest first
     * (AFK-11279): what Metrics' Code health section reads a week's figure
     * at main and its hotspots from, beside each repo's reading standing at
     * the range's start (`mainReadingsStandingAt`). Sought by each repo's index, so a range
     * reads only its own rows.
     */
    async mainReadingsBetween(from: string, to: string): Promise<MainReading[]> {
      const rows = (await db
        .prepare(
          `SELECT r.id, r.product_id, r.repo, r.started_at, r.ended_at, r.state, r.sha, r.why, r.failures, r.files_read, r.files_unread, r.functions_read,
                  r.functions_past, r.files_past, r.changed_with_findings, r.files_with_findings, r.hotspots, NULL AS peak_bytes
             FROM product_repos pr
             JOIN code_health_readings r ON r.product_id = pr.product_id AND r.repo = pr.name AND r.started_at >= ?::timestamptz AND r.started_at < ?::timestamptz
            WHERE r.state <> 'running'
            ORDER BY r.started_at, r.seq`,
        )
        .all(from, to)) as Row[];
      return rows.map(toReading);
    },

    /**
     * Each repo's newest settled reading started before `at` (AFK-13691): the
     * reading that still stands for a repo at the start of Metrics' six weeks,
     * since the daily sweep reads a main again only once it has moved. One
     * seek a repo, by its index, however long its readings run.
     */
    async mainReadingsStandingAt(at: string): Promise<MainReading[]> {
      const rows = (await db
        .prepare(
          `SELECT r.id, r.product_id, r.repo, r.started_at, r.ended_at, r.state, r.sha, r.why, r.failures, r.files_read, r.files_unread, r.functions_read,
                  r.functions_past, r.files_past, r.changed_with_findings, r.files_with_findings, r.hotspots, NULL AS peak_bytes
             FROM product_repos pr
             CROSS JOIN LATERAL (
               SELECT * FROM code_health_readings r
                WHERE r.product_id = pr.product_id AND r.repo = pr.name AND r.started_at < ?::timestamptz AND r.state <> 'running'
                ORDER BY r.started_at DESC, r.seq DESC
                LIMIT 1
             ) r
            ORDER BY r.started_at, r.seq`,
        )
        .all(at)) as Row[];
      return rows.map(toReading);
    },

    /**
     * The `code-health` runs of the landings that landed in `[from, to)`
     * (AFK-11279), each with its counts by reading name, or none where the
     * reading kept none: what Metrics' Code health section sums a week from.
     * A landing whose train ran the check more than once counts once
     * (AFK-11460), from its newest passed run that kept readings, or its
     * newest passed run unread where none kept any, so an unread rerun never
     * hides a counted run.
     * A landing is sought by its repo's index from `LANDED_SLACK_DAYS`
     * before `from`, the longest a landing waits between its ask and its end
     * that this counts, so a range reads only its own landings.
     */
    async codeHealthLandedBetween(from: string, to: string): Promise<CodeHealthLanded[]> {
      const rows = (await db
        .prepare(
          `SELECT l.product_id, l.ended_at,
                  (SELECT jsonb_object_agg(e->>'name', e->'value') FROM jsonb_array_elements(c.readings) e) AS counts
             FROM product_repos pr
             JOIN landings l ON l.product_id = pr.product_id AND l.repo_name = pr.name
                            AND l.created_at >= ?::timestamptz - make_interval(days => ?) AND l.created_at < ?::timestamptz
             JOIN LATERAL (
               SELECT r.readings FROM check_runs r
                WHERE r.landing_id = l.id AND r.name = 'code-health' AND r.state = 'passed' AND r.readings_seq IS NOT NULL
                ORDER BY r.readings IS NULL, r.ended_at DESC, r.readings_seq DESC
                LIMIT 1
             ) c ON true
            WHERE l.state = 'landed' AND l.ended_at >= ?::timestamptz AND l.ended_at < ?::timestamptz
            ORDER BY l.ended_at`,
        )
        .all(from, LANDED_SLACK_DAYS, to, from, to)) as { product_id: string; ended_at: string | Date; counts: string | Record<string, number> | null }[];
      return rows.map((r) => ({
        productId: r.product_id,
        at: (r.ended_at instanceof Date ? r.ended_at : new Date(r.ended_at)).toISOString(),
        counts: typeof r.counts === "string" ? (JSON.parse(r.counts) as Record<string, number>) : r.counts,
      }));
    },

    /**
     * When each product's three code-health records began (AFK-11279): its
     * first landed landing whose `code-health` run counted new or changed
     * functions, its first recorded Verify ask, and its first settled
     * reading of main. Each is one seek a repo, or a product, by the index
     * its record keeps, so it reads the same few rows however long the
     * records run.
     */
    async codeHealthBegan(): Promise<CodeHealthBegan[]> {
      const rows = (await db
        .prepare(
          `SELECT p.id AS product_id,
                  (SELECT min(f.at) FROM product_repos pr CROSS JOIN LATERAL (
                     SELECT l.ended_at AS at FROM check_runs c JOIN landings l ON l.id = c.landing_id
                      WHERE c.product_id = pr.product_id AND c.repo_name = pr.name AND c.name = 'code-health' AND c.readings_seq IS NOT NULL
                        AND l.state = 'landed' AND c.readings @> ?::jsonb
                      ORDER BY c.ended_at, c.readings_seq LIMIT 1) f
                    WHERE pr.product_id = p.id) AS counts,
                  (SELECT min(v.asked_at) FROM verify_asks v WHERE v.product_id = p.id) AS asks,
                  (SELECT min(m.started_at) FROM product_repos pr CROSS JOIN LATERAL (
                     SELECT r.started_at FROM code_health_readings r
                      WHERE r.product_id = pr.product_id AND r.repo = pr.name AND r.state <> 'running'
                      ORDER BY r.started_at, r.seq LIMIT 1) m
                    WHERE pr.product_id = p.id) AS readings
             FROM products p`,
        )
        .all(JSON.stringify([{ name: COUNTED_READING }]))) as { product_id: string; counts: string | Date | null; asks: string | Date | null; readings: string | Date | null }[];
      const at = (v: string | Date | null) => (v === null ? null : iso(v));
      return rows.map((r) => ({ productId: r.product_id, counts: at(r.counts), asks: at(r.asks), readings: at(r.readings) }));
    },

    /** A product's readings started since `since`, newest first. */
    async mainReadings(productId: string, since: string): Promise<MainReading[]> {
      const rows = (await db.prepare(`SELECT * FROM code_health_readings WHERE product_id = ? AND started_at >= ? ${NEWEST}`).all(productId, since)) as Row[];
      return rows.map(toReading);
    },
  };
}
