import { prepareQuietly, type PgDb } from "./connection";
import { researchRowOf, researchRunOf, type NewResearchRun, type ResearchRun } from "../research/types";

/**
 * Research requests (AFK-1007): `research_runs`, one row per request a
 * session sent its research session, refused or answered. Quiet: no page
 * reads it as a list; a transcript reads its own rows.
 */
export function makeResearch(db: PgDb) {
  const insert = prepareQuietly(
    db,
    `INSERT INTO research_runs
       (id, session_id, at, question, verdict, stage, reason, answer, sources, fetches, transcript, model, place, pod_id, memory_bytes, cost_usd, ms)
     VALUES (@id, @session_id, @at::timestamptz, @question, @verdict, @stage, @reason, @answer, @sources::jsonb, @fetches::jsonb, @transcript::jsonb,
             @model, @place, @pod_id, @memory_bytes, @cost_usd, @ms)`,
    { evicts: false },
  );

  /** Keep one research request. */
  async function recordResearchRun(run: NewResearchRun): Promise<ResearchRun> {
    const row = researchRowOf(run);
    await insert.run(row);
    return researchRunOf(row);
  }

  /** A session's research requests, oldest first. */
  async function listResearchRuns(sessionId: string, limit = 200): Promise<ResearchRun[]> {
    const rows = (await db
      .prepare("SELECT * FROM research_runs WHERE session_id = @sessionId ORDER BY at ASC LIMIT @limit")
      .all({ sessionId, limit: Math.min(Math.max(limit, 1), 1000) })) as Record<string, unknown>[];
    return rows.map(researchRunOf);
  }

  /** One research request by its id. */
  async function getResearchRun(id: string): Promise<ResearchRun | null> {
    const row = (await db.prepare("SELECT * FROM research_runs WHERE id = @id").get({ id })) as Record<string, unknown> | undefined;
    return row ? researchRunOf(row) : null;
  }

  return { recordResearchRun, listResearchRuns, getResearchRun };
}
