import type { PgDb } from "./connection";
import type { CheckRun } from "../domain/chrome-status";
import { INCIDENT_CLAIM_MS, INCIDENT_PENDING, type CheckRunState } from "../domain/check-runs";
import { toCheckRun, type CheckRunRow } from "./landings";

/**
 * The release gate's runs in `check_runs` (AFK-11878): kind `release`, no
 * landing behind them, keyed by product, repo, check and commit. What the
 * chain's `check` gate reads, and what its runs' ends write.
 */
/** When a claim on an incident made before it has gone stale. */
const staleClaim = () => new Date(Date.now() - INCIDENT_CLAIM_MS).toISOString();

export function makeReleaseRuns(db: PgDb) {
  return {
    /**
     * A check's release runs at these commits (AFK-11878): kind `release`,
     * no landing behind them, newest first by when each started. What the
     * chain's `check` gate reads, through `idx_check_runs_release`. Runs at
     * one commit never start in one millisecond, since one server starts
     * them one at a time behind a key of that commit (`release-check-run.ts`).
     */
    async releaseRunsAt(productId: string, repoName: string, name: string, shas: string[]): Promise<CheckRun[]> {
      if (shas.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT * FROM check_runs
           WHERE product_id = ? AND repo_name = ? AND name = ? AND landing_id IS NULL AND kind = 'release'
             AND sha IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           ORDER BY started_at DESC`,
        )
        .all(productId, repoName, name, JSON.stringify(shas))) as CheckRunRow[];
      return rows.map(toCheckRun);
    },

    /**
     * A check's newest release runs that ended in `state` (AFK-11878), at
     * most `limit`, newest first by their end: what an incident reads for
     * the newest commit that passed, and the red run before this one.
     */
    async releaseRunsOf(productId: string, gate: { repo: string; check: string }, state: CheckRunState, limit: number): Promise<CheckRun[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM check_runs
           WHERE product_id = ? AND repo_name = ? AND name = ? AND landing_id IS NULL AND kind = 'release' AND state = ?
           ORDER BY ended_at DESC LIMIT ?`,
        )
        .all(productId, gate.repo, gate.check, state, limit)) as CheckRunRow[];
      return rows.map(toCheckRun);
    },

    /** A red release run's failing test files, read from its report (AFK-11878). */
    async recordReleaseFailures(id: string, files: readonly string[]): Promise<void> {
      await db.prepare(`UPDATE check_runs SET failed_files = ?::jsonb WHERE id = ?`).run(JSON.stringify(files), id);
    },

    /**
     * Claim the filing of a red release run's incident (AFK-11878): true for
     * the one claim that marks it pending, so the run's own end and the
     * release gate's sweep never both file one. A claim whose filing never
     * finished may be taken again once `INCIDENT_CLAIM_MS` has passed since
     * the run ended.
     */
    async claimReleaseIncident(id: string): Promise<boolean> {
      const claimed = await db
        .prepare(`UPDATE check_runs SET incident = ? WHERE id = ? AND (incident IS NULL OR (incident = ? AND ended_at < ?))`)
        .run(INCIDENT_PENDING, id, INCIDENT_PENDING, staleClaim());
      return claimed.changes > 0;
    },

    /** Let go of a claim whose filing failed, so the sweep files it. */
    async dropReleaseIncidentClaim(id: string): Promise<void> {
      await db.prepare(`UPDATE check_runs SET incident = NULL WHERE id = ? AND incident = ?`).run(id, INCIDENT_PENDING);
    },

    /** The incident a red release run was told to (AFK-11878): filed for it, or given a Seen again line. */
    async markReleaseIncident(id: string, ref: string): Promise<void> {
      await db.prepare(`UPDATE check_runs SET incident = ? WHERE id = ?`).run(ref, id);
    },

    /**
     * Which of these open incidents a check's release runs were told to
     * (AFK-12383): the ref a red run of the repo's check stores, the newest
     * by its end, or null. How the release gate finds its open incident
     * again, by the ref every filing marks on its run in the same
     * transaction, never by the incident's title, which anyone may change.
     */
    async releaseIncidentOf(productId: string, gate: { repo: string; check: string }, refs: readonly string[]): Promise<string | null> {
      if (refs.length === 0) return null;
      const row = (await db
        .prepare(
          `SELECT incident FROM check_runs
           WHERE product_id = ? AND repo_name = ? AND name = ? AND landing_id IS NULL AND kind = 'release'
             AND incident IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           ORDER BY ended_at DESC LIMIT 1`,
        )
        .get(productId, gate.repo, gate.check, JSON.stringify(refs))) as { incident: string } | undefined;
      return row?.incident ?? null;
    },

    /** Claim the tell of a release run, the third its commit lost (AFK-11878): true for the one claim that marks it, so the tech lead is told once. */
    async claimReleaseTell(id: string): Promise<boolean> {
      return (await db.prepare(`UPDATE check_runs SET told_at = ? WHERE id = ? AND told_at IS NULL`).run(new Date().toISOString(), id)).changes > 0;
    },

    /** Mark a `listed` run as a probe of a red release run's search (AFK-11882), with the test files its report failed, where it named any. */
    async markReleaseProbe(id: string, redRunId: string, failed: readonly string[] | null): Promise<void> {
      await db.prepare(`UPDATE check_runs SET probe_of = ?, failed_files = ?::jsonb WHERE id = ?`).run(redRunId, failed === null ? null : JSON.stringify(failed), id);
    },

    /**
     * The probes a red release run's search ran (AFK-11882), oldest first: kind
     * `listed`, no landing, marked with that run. What a search a restart cut
     * off reads again rather than running them twice.
     */
    async releaseProbesOf(productId: string, gate: { repo: string; check: string }, redRunId: string): Promise<CheckRun[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM check_runs
           WHERE product_id = ? AND repo_name = ? AND name = ? AND landing_id IS NULL AND kind = 'listed' AND probe_of = ?
           ORDER BY started_at`,
        )
        .all(productId, gate.repo, gate.check, redRunId)) as CheckRunRow[];
      return rows.map(toCheckRun);
    },

    /** When a red release run's search ended (AFK-11882), whatever it found: the sweep resumes it no more. */
    async markReleaseSearched(id: string): Promise<void> {
      await db.prepare(`UPDATE check_runs SET searched_at = ? WHERE id = ? AND searched_at IS NULL`).run(new Date().toISOString(), id);
    },

    /**
     * A check's red release runs whose incident is told and whose search for
     * the landing that broke it hasn't ended (AFK-11882), oldest first: what
     * the release gate's sweep starts again after a restart.
     */
    async unsearchedRedReleaseRuns(productId: string, repoName: string, name: string): Promise<CheckRun[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM check_runs
           WHERE product_id = ? AND repo_name = ? AND name = ? AND landing_id IS NULL AND kind = 'release' AND (state = 'failed' OR (state = 'skipped' AND failed_files IS NOT NULL))
             AND incident IS NOT NULL AND incident <> ? AND searched_at IS NULL
           ORDER BY ended_at`,
        )
        .all(productId, repoName, name, INCIDENT_PENDING)) as CheckRunRow[];
      return rows.map(toCheckRun);
    },

    /** A check's red release runs no incident was told of yet (AFK-11878), oldest first: what a sweep tells where the run's own end couldn't. */
    async untoldRedReleaseRuns(productId: string, repoName: string, name: string): Promise<CheckRun[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM check_runs
           WHERE product_id = ? AND repo_name = ? AND name = ? AND landing_id IS NULL AND kind = 'release' AND (state = 'failed' OR (state = 'skipped' AND failed_files IS NOT NULL))
             AND (incident IS NULL OR (incident = ? AND ended_at < ?))
           ORDER BY ended_at`,
        )
        .all(productId, repoName, name, INCIDENT_PENDING, staleClaim())) as CheckRunRow[];
      return rows.map(toCheckRun);
    },
  };
}
