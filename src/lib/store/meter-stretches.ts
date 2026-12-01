import type { PgDb } from "./connection";
import type { TodoSize } from "../domain/todos";

/** One session's stretch of model calls under one job, as `meterStretches` reads it (AFK-12488): its first and last call's times in ms. */
export interface MeterStretch {
  sessionId: string;
  job: string;
  /** The size of the todo a Do's session is on, where it has one. */
  size: TodoSize | null;
  startAt: number;
  endAt: number;
  usd: number;
}

/** The meter read as stretches of each session's work (AFK-12488), for `stretch-costs.ts`. */
export function makeMeterStretches(db: PgDb) {
  // Each session's stretches under each job (AFK-12488): its metered calls cut wherever one comes an hour or more
  // after the one before, read over the calls in the span, with the size of the todo a Do's session is on.
  const stretchesStmt = db.prepare(`
    WITH calls AS (
      SELECT session_id, job, at, cost_usd,
             CASE WHEN lag(at) OVER (PARTITION BY session_id, job ORDER BY at) > at - interval '1 hour' THEN 0 ELSE 1 END AS opens
        FROM model_meter
       WHERE at >= @from::timestamptz AND at < @to::timestamptz AND job IS NOT NULL
    ), numbered AS (
      SELECT session_id, job, at, cost_usd,
             sum(opens) OVER (PARTITION BY session_id, job ORDER BY at ROWS UNBOUNDED PRECEDING) AS n
        FROM calls
    ), stretches AS (
      SELECT session_id, job, min(at) AS start_at, max(at) AS end_at, sum(cost_usd) AS usd
        FROM numbered GROUP BY session_id, job, n
    )
    SELECT st.session_id, st.job, st.start_at, st.end_at, st.usd, t.size
      FROM stretches st
      LEFT JOIN sessions s ON st.job = 'do' AND s.id = st.session_id AND s.altitude = 'todo'
      LEFT JOIN todos t ON t.id = s.attach_id
     ORDER BY st.end_at, st.session_id, st.job`);

  /**
   * Every stretch of model calls the meter holds from `from` until `to`: one
   * session's calls under one job with no gap of an hour or more between
   * them, with what they cost and, for a Do on a todo, the todo's size. Only
   * the calls in the span are read, so a stretch that runs across either
   * edge comes back cut there.
   */
  async function meterStretches(q: { from: string; to: string }): Promise<MeterStretch[]> {
    const rows = (await stretchesStmt.all({ from: q.from, to: q.to })) as Record<string, unknown>[];
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      job: String(r.job),
      size: (r.size as TodoSize | null) ?? null,
      startAt: new Date(r.start_at as string | Date).getTime(),
      endAt: new Date(r.end_at as string | Date).getTime(),
      usd: Number(r.usd),
    }));
  }

  return { meterStretches };
}
