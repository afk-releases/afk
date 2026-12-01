import type { PgDb } from "./connection";

/**
 * What the record's retention sweep (AFK-1063, `../retention.ts`) reads and
 * drops: `session_events`' monthly partitions, by their bounds, which
 * sessions' uploaded CLI logs may go, and the script output kept on click op
 * runs that ended before its cutoff.
 *
 * A month goes as a whole table, never by a DELETE (ADR 0048): DETACH and
 * DROP touch the catalog and no row. Neither can be CONCURRENTLY here, since
 * the table has a default partition, so both take the parent's lock for a
 * moment; `lock_timeout` makes one that would queue behind a long read give
 * up instead, and the next day's sweep tries again.
 */

export interface EventMonth {
  /** `session_events_YYYYMM`. */
  name: string;
  /** Its range, `[from, to)`, as ISO instants. */
  from: string;
  to: string;
}

/**
 * The sessions whose CLI transcript the hub keeps, over `sessions s` joined
 * with its todo `t`: revivable, with a CLI conversation, and not mid-turn.
 * What the switch carries (AFK-2539) is this set; what the boot looks for on
 * the home volume (AFK-4950) is this set less the idle sessions (AFK-10889).
 */
const KEPT_TRANSCRIPT = `s.cli_session_id IS NOT NULL
        AND s.status NOT IN ('starting','running','awaiting_permission','retrying','compacting')
        AND NOT (s.altitude = 'todo' AND t.state = 'closed')`;

export function makeRetention(db: PgDb) {
  const months = db.prepare(
    `SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = to_regclass('session_events') AND c.relname ~ '^session_events_[0-9]{6}$'
      ORDER BY c.relname`,
  );
  const revivable = db.prepare(
    `SELECT s.id FROM sessions s LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
      WHERE s.id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
        AND NOT (s.altitude = 'todo' AND t.state = 'closed')`,
  );
  // Each session's newest event by a backward seek of (session_id, seq), as
  // lastEventAtBySession reads it, never a scan of session_events.
  const carried = db.prepare(
    `SELECT s.id, s.cli_session_id FROM sessions s
       LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
       CROSS JOIN LATERAL (SELECT created_at FROM session_events WHERE session_id = s.id ORDER BY seq DESC LIMIT 1) e
      WHERE ${KEPT_TRANSCRIPT}
        AND e.created_at >= ?::timestamptz
        AND (?::json IS NULL OR s.id IN (SELECT value FROM json_array_elements_text(?::json) AS value))
      ORDER BY s.id`,
  );
  const kept = db.prepare(
    `SELECT s.id, s.cli_session_id FROM sessions s
       LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
      WHERE ${KEPT_TRANSCRIPT} AND s.status <> 'idle'
      ORDER BY s.id`,
  );
  const keptPrompts = db.prepare("DELETE FROM exploration_prompts WHERE at >= ?::timestamptz AND at < ?::timestamptz");
  const keptDays = db.prepare(`DELETE FROM kept_event_days WHERE day < ?::timestamptz`);
  const runOutputs = db.prepare("UPDATE click_op_runs SET output = NULL WHERE output IS NOT NULL AND ended_at < ?::timestamptz");
  const resumable = db.prepare(
    `SELECT 1 FROM sessions s
       LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
      WHERE s.cli_session_id IS NOT NULL AND NOT (s.altitude = 'todo' AND t.state = 'closed')
      LIMIT 1`,
  );

  return {
    /** `session_events`' monthly partitions, oldest first. The default partition is never among them. */
    async listEventMonths(): Promise<EventMonth[]> {
      const rows = (await months.all()) as { name: string; bound: string }[];
      return rows.flatMap((r) => {
        const m = /FROM \('([^']+)'\) TO \('([^']+)'\)/.exec(r.bound);
        return m ? [{ name: r.name, from: new Date(m[1]).toISOString(), to: new Date(m[2]).toISOString() }] : [];
      });
    },

    /**
     * Detach and drop one month of events, with everything in it, and the
     * first prompts Explorations keeps from that month's events (AFK-8839),
     * in the same transaction, so no kept prompt outlives its event.
     */
    async dropEventMonth(name: string): Promise<void> {
      const m = /^session_events_([0-9]{4})([0-9]{2})$/.exec(name);
      if (!m) throw new Error(`not a month of session_events: ${name}`);
      const from = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
      const to = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1));
      // A script, not a statement: the scan guard explains statements that
      // name session_events, and DDL has no plan to explain.
      await db.transaction(async () => {
        await db.exec(`SET LOCAL lock_timeout = '2s'; ALTER TABLE session_events DETACH PARTITION ${name}; DROP TABLE ${name}`);
        await keptPrompts.run(from.toISOString(), to.toISOString());
        // The month's finished days, kept with words from its events, go with it (AFK-8736, rule 2.51): every day
        // that starts before the month ends, since months go oldest first and a day can straddle the month's end.
        await keptDays.run(to.toISOString());
      })();
    },

    /**
     * Blank the script output kept on each click op run that ended before
     * `before` (AFK-11889), leaving the run, its state and its lines: how
     * many it blanked. A run still going keeps its output.
     */
    async blankClickOpOutputs(before: Date): Promise<number> {
      return (await runOutputs.run(before.toISOString())).changes;
    },

    /**
     * Of these sessions, the ones that could still be revived, whose CLI log
     * must stay: every session but one on a todo that has closed. A session
     * with no row is not among them.
     */
    async revivableSessions(ids: string[]): Promise<Set<string>> {
      if (!ids.length) return new Set();
      return new Set(((await revivable.all(JSON.stringify(ids))) as { id: string }[]).map((r) => r.id));
    },

    /**
     * Whether any session could be resumed, mid-turn ones included, which a
     * boot revives as lost: what a restored board holds revives for (AFK-3342).
     */
    async anyResumableSession(): Promise<boolean> {
      return !!(await resumable.get());
    },

    /**
     * The sessions whose CLI transcripts the switch carries to the hub
     * (AFK-2539): revivable, as above, with a CLI conversation, not mid-turn,
     * and active since `since`. `ids`, where given, narrows it to those.
     */
    async sessionsToCarry(since: Date, ids: string[] | null = null): Promise<{ sessionId: string; cliSessionId: string }[]> {
      const list = ids ? JSON.stringify(ids) : null;
      const rows = (await carried.all(since.toISOString(), list, list)) as { id: string; cli_session_id: string }[];
      return rows.map((r) => ({ sessionId: r.id, cliSessionId: r.cli_session_id }));
    },

    /**
     * Every session whose CLI transcript the hub should hold by now, however
     * long ago it was active: `sessionsToCarry`'s set with no date, less the
     * idle sessions (AFK-10889). An idle session's runner is live, and puts its
     * transcript on the hub only at its end, so it may have none yet.
     */
    async keptTranscripts(): Promise<{ sessionId: string; cliSessionId: string }[]> {
      return ((await kept.all()) as { id: string; cli_session_id: string }[]).map((r) => ({ sessionId: r.id, cliSessionId: r.cli_session_id }));
    },
  };
}
