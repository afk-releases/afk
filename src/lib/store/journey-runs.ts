import { prepareQuietly, type PgDb } from "./connection";
import type { JourneyResult } from "../domain/journeys";

/** A journey's result at one landing (AFK-1852), as `journey_runs` keeps it. */
export interface JourneyRun {
  ref: string;
  landingId: string;
  /** The commit the landing's checks ran on. */
  sha: string;
  check: string;
  result: JourneyResult;
  recordedAt: string;
}

/** A journey's newest result on main: a run whose landing landed, and the commit main moved to. */
export interface JourneyOnMain extends JourneyRun {
  landedSha: string;
  /** Its test's named steps in that run (AFK-3504); null where its report carried none. */
  steps: string[] | null;
  /** Where it passed only on a retry, the fix todo that took its test's sighting (AFK-3086), while that todo is open; null otherwise. */
  fixRef: string | null;
}

interface RunRow {
  ref: string;
  landing_id: string;
  sha: string;
  check_name: string;
  result: string;
  recorded_at: string | Date;
  landed_sha?: string | null;
  steps?: string | string[] | null;
  open_fix_ref?: string | null;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

const stepsOf = (v: RunRow["steps"]): string[] | null => {
  const list = typeof v === "string" ? (JSON.parse(v) as unknown) : v;
  return Array.isArray(list) && list.length > 0 ? list.map(String) : null;
};

const toRun = (r: RunRow): JourneyRun => ({ ref: r.ref, landingId: r.landing_id, sha: r.sha, check: r.check_name, result: r.result as JourneyResult, recordedAt: iso(r.recorded_at) });

/**
 * A run's columns. Only a journey's newest run on main reads its fix todo's
 * ref, and only while that todo is open (AFK-3504), and only where a
 * journey's own page asks does it read its steps (AFK-3539): the lists of
 * runs draw neither.
 */
const RUN_COLUMNS = `j.ref, r.landing_id, r.sha, r.check_name, r.result, r.recorded_at`;
const OPEN_FIX = `LEFT JOIN todos fix ON fix.ref = r.fix_ref AND fix.product_id = j.product_id AND fix.state = 'open'`;

/**
 * Journeys' results at landing, and the one state a landing writes (AFK-1852).
 *
 * - **A run** is one journey's test as one landing's checks left it, kept
 *   whether the landing landed or not. A landing whose checks ran again,
 *   after main moved, keeps its last. It keeps its test's named steps, and
 *   where it passed only on a retry, the fix todo that took the sighting
 *   (AFK-3504).
 * - **Complete** is written here and only here: a journey still being built
 *   whose test passed at a landing that landed. Nothing here writes a
 *   journey back to being built or retires it; Retire is a person's
 *   (AFK-1856).
 */
export function makeJourneyRuns(db: PgDb) {
  // Quiet: only the Journeys pages read a journey's runs (AFK-1856), and
  // their memo stands at most `MEMO_KEEP_MS` past a run.
  const keepRun = prepareQuietly(
    db,
    `INSERT INTO journey_runs (journey_id, landing_id, sha, check_name, result, steps, fix_ref)
     SELECT id, ?, ?, ?, ?, ?::jsonb, ? FROM journeys WHERE product_id = ? AND ref = ?
     ON CONFLICT (journey_id, landing_id) DO UPDATE
       SET sha = excluded.sha, check_name = excluded.check_name, result = excluded.result, steps = excluded.steps, fix_ref = excluded.fix_ref,
           recorded_at = statement_timestamp()`,
  );
  return {
    /** Keep each journey's result at a landing, against the commit its checks ran on. A ref no journey of the product carries is passed over. */
    async recordJourneyRuns(
      productId: string,
      landingId: string,
      sha: string,
      results: readonly { ref: string; check: string; result: JourneyResult; steps?: readonly string[] | null; fix?: string | null }[],
    ): Promise<void> {
      for (const r of results) {
        const steps = r.steps?.length ? JSON.stringify(r.steps) : null;
        await keepRun.run(landingId, sha, r.check, r.result, steps, r.fix ?? null, productId, r.ref);
      }
    },

    /** A landing's journey results, by ref. */
    async journeyRunsOfLanding(landingId: string): Promise<JourneyRun[]> {
      const rows = (await db
        .prepare(`SELECT ${RUN_COLUMNS} FROM journey_runs r JOIN journeys j ON j.id = r.journey_id WHERE r.landing_id = ? ORDER BY j.ref`)
        .all(landingId)) as RunRow[];
      return rows.map(toRun);
    },

    /**
     * Each named journey's newest result at a landing that landed, keyed by
     * ref; a journey with none is absent. Its steps are read only with
     * `steps`, which a journey's own page passes, and are null otherwise
     * (AFK-3539).
     */
    async journeysOnMain(productId: string, refs: string[], opts: { steps?: boolean } = {}): Promise<Map<string, JourneyOnMain>> {
      if (refs.length === 0) return new Map();
      const rows = (await db
        .prepare(
          `SELECT DISTINCT ON (j.ref) ${RUN_COLUMNS}${opts.steps ? ", r.steps" : ""}, fix.ref AS open_fix_ref, l.landed_sha
           FROM journey_runs r
           JOIN journeys j ON j.id = r.journey_id
           JOIN landings l ON l.id = r.landing_id AND l.state = 'landed' AND l.landed_sha IS NOT NULL
           ${OPEN_FIX}
           WHERE j.product_id = ? AND j.ref IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           ORDER BY j.ref, r.recorded_at DESC`,
        )
        .all(productId, JSON.stringify([...new Set(refs)]))) as RunRow[];
      return new Map(rows.map((r) => [r.ref, { ...toRun(r), landedSha: r.landed_sha!, steps: stepsOf(r.steps), fixRef: r.open_fix_ref ?? null }]));
    },

    /**
     * A journey's newest runs, newest first, each with the todo its landing
     * was for and whether that landing landed (AFK-1856): its page's Runs.
     */
    async journeyRunsOf(journeyId: string, limit = 20): Promise<(JourneyRun & { todoRef: string | null; landed: boolean })[]> {
      const rows = (await db
        .prepare(
          `SELECT ${RUN_COLUMNS}, l.ref AS todo_ref, l.state AS landing_state
           FROM journey_runs r JOIN journeys j ON j.id = r.journey_id LEFT JOIN landings l ON l.id = r.landing_id
           WHERE r.journey_id = ? ORDER BY r.recorded_at DESC LIMIT ?`,
        )
        .all(journeyId, limit)) as (RunRow & { todo_ref: string | null; landing_state: string | null })[];
      return rows.map((r) => ({ ...toRun(r), todoRef: r.todo_ref, landed: r.landing_state === "landed" }));
    },

    /** Mark these journeys complete, where each is still being built: the refs it moved. */
    async completeJourneys(productId: string, refs: string[]): Promise<string[]> {
      if (refs.length === 0) return [];
      const rows = (await db
        .prepare(
          `UPDATE journeys SET state = 'complete', updated_at = statement_timestamp()
           WHERE product_id = ? AND state = 'being_built' AND ref IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           RETURNING ref`,
        )
        .all(productId, JSON.stringify([...new Set(refs)]))) as { ref: string }[];
      return rows.map((r) => r.ref).sort();
    },
  };
}

export type JourneyRuns = ReturnType<typeof makeJourneyRuns>;
