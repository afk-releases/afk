import type { PgDb } from "./connection";
import { IMAGE_GONE_ERROR } from "../domain/security-reviews";
import type { VulnerabilityCardFinding, VulnerabilityFinding, VulnerabilityReading, VulnerabilityTriage, VulnerabilityScan, VulnerabilityScanSummary } from "../domain/security-reviews";

/** Open findings the worst first: by severity, then the newest. */
const WORST_FIRST = "CASE severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3 ELSE 4 END, first_seen_at DESC, id";

export function toFinding(r: FindingRow): VulnerabilityFinding {
  return {
    id: Number(r.id),
    productId: r.product_id,
    source: r.source,
    advisory: r.advisory,
    package: r.package,
    installedVersion: r.installed_version,
    fixedVersion: r.fixed_version,
    severity: r.severity,
    target: r.target,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    resolvedAt: r.resolved_at,
    wokenAt: r.woken_at,
    triage: r.triage,
    triageNote: r.triage_note,
    triagedAt: r.triaged_at,
  };
}

export function toScan(r: ScanRow): VulnerabilityScan {
  return {
    productId: r.product_id,
    source: r.source,
    scannedAt: r.scanned_at,
    runAt: r.run_at,
    ok: r.ok === true || r.ok === 1,
    error: r.error,
    findings: Number(r.findings),
  };
}

/** A finding's natural key within its product and source. */
export const findingKey = (f: Pick<VulnerabilityReading, "advisory" | "package" | "installedVersion">) =>
  `${f.advisory}\u0000${f.package}\u0000${f.installedVersion}`;

/**
 * The security lead's vulnerability monitor (AFK-992): what each daily scan
 * found (`vulnerability_findings`) and how each source's last scan went
 * (`vulnerability_scans`). See migration 133 for the shape.
 *
 * Dumb CRUD, as `alert-poll.ts` is: which severities wake the role and when a
 * CRITICAL reaches the Inbox without it are `vuln-monitor-sweep.ts`'s and
 * `domain.ts`'s, read off what this stores.
 */

type FindingRow = {
  id: number;
  product_id: string;
  source: string;
  advisory: string;
  package: string;
  installed_version: string;
  fixed_version: string | null;
  severity: VulnerabilityFinding["severity"];
  target: string | null;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  woken_at: string | null;
  triage: VulnerabilityTriage | null;
  triage_note: string | null;
  triaged_at: string | null;
};

type ScanRow = {
  product_id: string;
  source: string;
  scanned_at: string;
  run_at: string | null;
  ok: number | boolean;
  error: string | null;
  findings: number;
};

export function makeVulnerabilities(db: PgDb) {
  /**
   * One source's scan, as one transaction: each reading upserted, a finding
   * no longer read resolved, and the scan recorded. A failed scan records its
   * error; what it read before failing stands, and it resolves nothing. Returns the findings
   * this scan opened: new ones, and ones read again after they were resolved.
   * `runAt` is the full run this scan is part of; a scan with none, a retry,
   * keeps the source's last run (AFK-6466).
   */
  async function recordVulnerabilityScan(
    productId: string,
    source: string,
    result: { readings?: VulnerabilityReading[]; error?: string },
    at: string = new Date().toISOString(),
    runAt: string | null = null,
  ): Promise<VulnerabilityFinding[]> {
    return db.transaction(async () => {
      await db.prepare(
        `INSERT INTO vulnerability_scans (product_id, source, scanned_at, run_at, ok, error, findings)
         VALUES (@productId, @source, @at, @runAt, @ok, @error, @findings)
         ON CONFLICT (product_id, source) DO UPDATE SET scanned_at = excluded.scanned_at, run_at = COALESCE(excluded.run_at, vulnerability_scans.run_at), ok = excluded.ok, error = excluded.error, findings = excluded.findings`,
      ).run({
        productId,
        source,
        at,
        runAt,
        ok: !result.error,
        error: result.error ?? null,
        findings: result.readings?.length ?? 0,
      });
      const readings = result.readings ?? [];
      if (readings.length === 0 && result.error) return [];
      const existing = new Map(
        ((await db.prepare(`SELECT * FROM vulnerability_findings WHERE product_id = ? AND source = ?`).all(productId, source)) as FindingRow[]).map((r) => [
          findingKey({ advisory: r.advisory, package: r.package, installedVersion: r.installed_version }),
          r,
        ]),
      );
      const opened: VulnerabilityFinding[] = [];
      const seen = new Set<string>();
      for (const reading of readings) {
        const key = findingKey(reading);
        if (seen.has(key)) continue;
        seen.add(key);
        const was = existing.get(key);
        if (!was) {
          const row = (await db
            .prepare(
              `INSERT INTO vulnerability_findings (product_id, source, advisory, package, installed_version, fixed_version, severity, target, first_seen_at, last_seen_at)
               VALUES (@productId, @source, @advisory, @package, @installedVersion, @fixedVersion, @severity, @target, @at, @at)
               RETURNING *`,
            )
            .get({ productId, source, ...reading, fixedVersion: reading.fixedVersion ?? null, target: reading.target ?? null, at })) as FindingRow;
          opened.push(toFinding(row));
          continue;
        }
        const row = (await db
          .prepare(
            `UPDATE vulnerability_findings SET fixed_version = @fixedVersion, severity = @severity, target = @target, last_seen_at = @at,
               resolved_at = NULL, woken_at = CASE WHEN resolved_at IS NULL THEN woken_at ELSE NULL END
             WHERE id = @id RETURNING *`,
          )
          .get({ id: was.id, fixedVersion: reading.fixedVersion ?? null, severity: reading.severity, target: reading.target ?? null, at })) as FindingRow;
        if (was.resolved_at !== null) opened.push(toFinding(row));
      }
      // A scan that failed part way read only part of its source: what it
      // did read stands, and nothing it did not read is taken as fixed.
      if (result.error) return opened;
      for (const [key, r] of existing) {
        if (!seen.has(key) && r.resolved_at === null) {
          await db.prepare(`UPDATE vulnerability_findings SET resolved_at = ? WHERE id = ?`).run(at, r.id);
        }
      }
      return opened;
    })();
  }

  /**
   * Retire every source a full run no longer lists (AFK-1598): its open
   * findings resolved and its scan row dropped, since nothing will scan it
   * again — an image no pod runs any more, a digest a target moved off.
   * A source under one of `held`, the prefixes a failed listing would have
   * named, stays (AFK-4049). Returns the sources retired.
   */
  async function retireVulnerabilitySources(productId: string, listed: string[], held: string[] = [], at: string = new Date().toISOString()): Promise<string[]> {
    return db.transaction(async () => {
      const keep = new Set(listed);
      const known = (await db
        .prepare(
          `SELECT source FROM vulnerability_scans WHERE product_id = ?
           UNION SELECT source FROM vulnerability_findings WHERE product_id = ? AND resolved_at IS NULL`,
        )
        .all(productId, productId)) as { source: string }[];
      const gone = [...new Set(known.map((r) => r.source))].filter((s) => !keep.has(s) && !held.some((h) => s.startsWith(h))).sort();
      for (const source of gone) {
        await db.prepare(`UPDATE vulnerability_findings SET resolved_at = ? WHERE product_id = ? AND source = ? AND resolved_at IS NULL`).run(at, productId, source);
        await db.prepare(`DELETE FROM vulnerability_scans WHERE product_id = ? AND source = ?`).run(productId, source);
      }
      return gone;
    })();
  }

  /** A product's findings, open ones only unless `all`, the worst first. */
  async function listVulnerabilityFindings(productId: string, opts: { all?: boolean; limit?: number } = {}): Promise<VulnerabilityFinding[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM vulnerability_findings WHERE product_id = ? ${opts.all ? "" : "AND resolved_at IS NULL"}
         ORDER BY ${WORST_FIRST}${opts.limit === undefined ? "" : " LIMIT ?"}`,
      )
      .all(productId, ...(opts.limit === undefined ? [] : [opts.limit]))) as FindingRow[];
    return rows.map(toFinding);
  }

  /**
   * What the Security lead's page draws of a product's open findings
   * (AFK-3567): how many are open, and the worst `limit` in
   * `listVulnerabilityFindings`' order, each with only what the card shows.
   */
  async function worstVulnerabilityFindings(productId: string, limit: number): Promise<{ open: number; findings: VulnerabilityCardFinding[] }> {
    const rows = (await db
      .prepare(
        `SELECT id, severity, package, installed_version, advisory, source, triage, COUNT(*) OVER () AS open_count
         FROM vulnerability_findings WHERE product_id = ? AND resolved_at IS NULL
         ORDER BY ${WORST_FIRST} LIMIT ?`,
      )
      .all(productId, limit)) as (Pick<FindingRow, "id" | "severity" | "package" | "installed_version" | "advisory" | "source" | "triage"> & { open_count: number | string })[];
    return {
      open: rows.length ? Number(rows[0].open_count) : 0,
      findings: rows.map((r) => ({
        id: Number(r.id),
        severity: r.severity as VulnerabilityFinding["severity"],
        package: r.package,
        installedVersion: r.installed_version,
        advisory: r.advisory,
        source: r.source,
        triage: (r.triage as VulnerabilityFinding["triage"]) ?? null,
      })),
    };
  }

  /**
   * What the Security lead's page draws of a product's scans (AFK-3567): how
   * many sources, the newest scan, how many failed and how many found their
   * image gone (AFK-14347), each apart, naming at most `named`, the failed
   * first.
   */
  async function vulnerabilityScanSummary(productId: string, named: number): Promise<VulnerabilityScanSummary> {
    const rows = (await db
      .prepare(
        `SELECT source, ok, gone, sources, newest,
           COUNT(*) FILTER (WHERE NOT ok AND NOT gone) OVER () AS failed, COUNT(*) FILTER (WHERE gone) OVER () AS gone_count
         FROM (SELECT source, ok, NOT ok AND COALESCE(strpos(error, ?) > 0, false) AS gone,
                 COUNT(*) OVER () AS sources, MAX(scanned_at) OVER () AS newest
               FROM vulnerability_scans WHERE product_id = ?) s
         ORDER BY ok, gone, source LIMIT ?`,
      )
      .all(IMAGE_GONE_ERROR, productId, named)) as { source: string; ok: boolean | number; gone: boolean | number; sources: number | string; newest: string | Date; failed: number | string; gone_count: number | string }[];
    if (!rows.length) return { sources: 0, newest: null, failed: 0, failedSources: [], gone: 0, goneSources: [] };
    const newest = rows[0].newest;
    const yes = (v: boolean | number) => v === true || v === 1;
    return {
      sources: Number(rows[0].sources),
      newest: newest instanceof Date ? newest.toISOString() : newest,
      failed: Number(rows[0].failed),
      failedSources: rows.filter((r) => !yes(r.ok) && !yes(r.gone)).map((r) => r.source),
      gone: Number(rows[0].gone_count),
      goneSources: rows.filter((r) => yes(r.gone)).map((r) => r.source),
    };
  }

  async function getVulnerabilityFinding(id: number): Promise<VulnerabilityFinding | null> {
    const row = (await db.prepare(`SELECT * FROM vulnerability_findings WHERE id = ?`).get(id)) as FindingRow | undefined;
    return row ? toFinding(row) : null;
  }

  /** Each source's last scan on a product. */
  async function listVulnerabilityScans(productId: string) {
    return ((await db.prepare(`SELECT * FROM vulnerability_scans WHERE product_id = ? ORDER BY source`).all(productId)) as ScanRow[]).map(toScan);
  }

  /** Open, untriaged findings at these severities that have not woken the role yet. */
  async function unwokenVulnerabilities(productId: string, severities: readonly string[]): Promise<VulnerabilityFinding[]> {
    return (await listVulnerabilityFindings(productId)).filter((f) => f.wokenAt === null && f.triage === null && severities.includes(f.severity));
  }

  async function markVulnerabilitiesWoken(ids: number[], at: string = new Date().toISOString()): Promise<void> {
    const stmt = db.prepare(`UPDATE vulnerability_findings SET woken_at = ? WHERE id = ?`);
    for (const id of ids) await stmt.run(at, id);
  }

  /** The security lead's verdict on a finding: raised with the user, filed as a todo, or dismissed. */
  async function triageVulnerability(id: number, triage: VulnerabilityTriage, note: string | null, at: string = new Date().toISOString()): Promise<VulnerabilityFinding | null> {
    const row = (await db
      .prepare(`UPDATE vulnerability_findings SET triage = ?, triage_note = ?, triaged_at = ? WHERE id = ? RETURNING *`)
      .get(triage, note, at, id)) as FindingRow | undefined;
    return row ? toFinding(row) : null;
  }

  /** Every product's open, untriaged CRITICALs first seen at or before `cutoff` — the Inbox's fallback. */
  async function untriagedCriticals(cutoff: string): Promise<VulnerabilityFinding[]> {
    return (
      (await db
        .prepare(
          `SELECT * FROM vulnerability_findings WHERE severity = 'CRITICAL' AND resolved_at IS NULL AND triage IS NULL AND first_seen_at <= ?
           ORDER BY first_seen_at, id`,
        )
        .all(cutoff)) as FindingRow[]
    ).map(toFinding);
  }

  return {
    recordVulnerabilityScan,
    retireVulnerabilitySources,
    listVulnerabilityFindings,
    worstVulnerabilityFindings,
    vulnerabilityScanSummary,
    getVulnerabilityFinding,
    listVulnerabilityScans,
    unwokenVulnerabilities,
    markVulnerabilitiesWoken,
    triageVulnerability,
    untriagedCriticals,
  };
}
