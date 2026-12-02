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

/**
 * One session's work under one job with a model call in the last hour, as
 * `meterHolders` reads it (AFK-12491): what a reservation is made of.
 */
export interface MeterHolder {
  sessionId: string;
  job: string;
  size: TodoSize | null;
  /** The todo a Do's session is on, so a revive finds the account its Do is warm on without a read of its own. */
  todoId: string | null;
  /** The account its newest call ran on, since a stretch can span a move. */
  accountId: string;
  lastCallAt: number;
  /** What its current stretch has spent, read back no further than the read's look-back. */
  stretchUsd: number;
  /** What it spent since the read's recent floor. */
  recentUsd: number;
  /** False where it can't run again within the hour: ended with no rest or wait standing on its open todo. */
  canRunAgain: boolean;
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

  // Each session's work with a call in the last hour (AFK-12491): its current stretch's spend, read back as far as
  // @back and cut where a call comes an hour or more after the one before; its spend since @recent; the account its
  // newest call named; and whether it can run again, from its session's status and, for a Do, its todo's rest or wait.
  const holdersStmt = db.prepare(`
    WITH hot AS (
      SELECT DISTINCT session_id, job FROM model_meter
       WHERE at >= @hour::timestamptz AND at < @to::timestamptz AND job IS NOT NULL AND account_id IS NOT NULL AND account_id <> ''
    ), calls AS (
      SELECT m.session_id, m.job, m.at, m.cost_usd, m.account_id,
             CASE WHEN lag(m.at) OVER (PARTITION BY m.session_id, m.job ORDER BY m.at) > m.at - interval '1 hour' THEN 0 ELSE 1 END AS opens
        FROM hot h JOIN model_meter m ON m.session_id = h.session_id AND m.job = h.job
       WHERE m.at >= @back::timestamptz AND m.at < @to::timestamptz
    ), numbered AS (
      SELECT session_id, job, at, cost_usd, account_id,
             sum(opens) OVER (PARTITION BY session_id, job ORDER BY at ROWS UNBOUNDED PRECEDING) AS n,
             sum(opens) OVER (PARTITION BY session_id, job) AS last_n
        FROM calls
    ), current AS (
      SELECT session_id, job, max(at) AS last_at, sum(cost_usd) AS stretch_usd,
             coalesce(sum(cost_usd) FILTER (WHERE at >= @recent::timestamptz), 0) AS recent_usd,
             (array_agg(account_id ORDER BY at DESC))[1] AS account_id
        FROM numbered WHERE n = last_n GROUP BY session_id, job
    )
    SELECT c.session_id, c.job, c.last_at, c.stretch_usd, c.recent_usd, c.account_id, t.size, t.id AS todo_id,
           (s.id IS NULL OR s.status NOT IN ('ended', 'error')
             OR (t.state = 'open' AND (t.rest_at IS NOT NULL OR t.wait_on IS NOT NULL))) AS can_run
      FROM current c
      LEFT JOIN sessions s ON s.id = c.session_id
      LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
     ORDER BY c.session_id, c.job`);

  /**
   * Every session's work under each job with a model call in the hour
   * before `to`, for the reservations (AFK-12491). `back` bounds how far a
   * stretch's spend is read: one running from before it reads its spend
   * low, so it reserves no less than it would read whole.
   */
  async function meterHolders(q: { to: string; back: string; recent: string }): Promise<MeterHolder[]> {
    const hour = new Date(Date.parse(q.to) - 3_600_000).toISOString();
    const rows = (await holdersStmt.all({ to: q.to, back: q.back, recent: q.recent, hour })) as Record<string, unknown>[];
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      job: String(r.job),
      size: (r.size as TodoSize | null) ?? null,
      todoId: (r.todo_id as string | null) ?? null,
      accountId: String(r.account_id),
      lastCallAt: new Date(r.last_at as string | Date).getTime(),
      stretchUsd: Number(r.stretch_usd),
      recentUsd: Number(r.recent_usd),
      canRunAgain: r.can_run === true || r.can_run === 1 || r.can_run === "t",
    }));
  }

  return { meterStretches, meterHolders };
}
