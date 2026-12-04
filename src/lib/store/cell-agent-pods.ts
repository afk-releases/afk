import { prepareQuietly, type PgDb } from "./connection";

/** A pod record a cell's agent said at a hello, as kept (AFK-12928). */
export interface CellAgentPodRow {
  cellId: string;
  pod: string;
  startedAt: string;
  restarts: number;
  lastReason: string | null;
  lastExitCode: number | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  heardAt: string;
}

/**
 * What each cell's agent said of its own pod (AFK-12928), kept across a hub
 * install and the pod's replacement, for the Ops policy's Runbook entry that
 * asks whether the agent restarted in the 24 hours before a `hub` delivery.
 *
 * A row is written only where the pod, its restart count or any field of
 * the instance before's end differs from the cell's newest row, compared
 * null-safely since a fresh pod has no last end. Newest is by
 * `(heard_at, seq)`. Read over one cell and a window, the newest row at or
 * before the window's start and every row inside it give every pod the
 * agent ran in then and each restart its records show.
 *
 * Writes are quiet and evict nothing: no page reads the table.
 */
export function makeCellAgentPods(db: PgDb) {
  const keep = prepareQuietly(
    db,
    `INSERT INTO cell_agent_pods (cell_id, pod, started_at, restarts, last_reason, last_exit_code, last_started_at, last_finished_at, heard_at)
     SELECT @cellId, @pod, @startedAt::timestamptz, @restarts, @lastReason, @lastExitCode, @lastStartedAt::timestamptz, @lastFinishedAt::timestamptz, @heardAt::timestamptz
      WHERE NOT EXISTS (
        SELECT 1 FROM (
          SELECT pod, restarts, last_reason, last_exit_code, last_started_at, last_finished_at FROM cell_agent_pods
           WHERE cell_id = @cellId ORDER BY heard_at DESC, seq DESC LIMIT 1
        ) n
         WHERE n.pod = @pod AND n.restarts = @restarts
           AND n.last_reason IS NOT DISTINCT FROM @lastReason
           AND n.last_exit_code IS NOT DISTINCT FROM @lastExitCode
           AND n.last_started_at IS NOT DISTINCT FROM @lastStartedAt::timestamptz
           AND n.last_finished_at IS NOT DISTINCT FROM @lastFinishedAt::timestamptz
      )`,
    { evicts: false },
  );
  // A row goes only once a newer row of its cell is itself past the cutoff,
  // so the record in force at every instant since then stays, however long
  // a pod has gone unchanged.
  const prune = prepareQuietly(
    db,
    `DELETE FROM cell_agent_pods p
      WHERE p.heard_at < @before::timestamptz
        AND EXISTS (
          SELECT 1 FROM cell_agent_pods n
           WHERE n.cell_id = p.cell_id AND n.heard_at < @before::timestamptz
             AND (n.heard_at, n.seq) > (p.heard_at, p.seq)
        )`,
    { evicts: false },
  );
  return {
    /** Keep a record where it changed from the cell's newest; whether a row was written. */
    async keepCellAgentPod(row: CellAgentPodRow): Promise<boolean> {
      return (await keep.run(row)).changes > 0;
    },
    /** Drop each row a newer row of its cell superseded before `beforeIso`; how many went. */
    async pruneCellAgentPods(beforeIso: string): Promise<number> {
      return (await prune.run({ before: beforeIso })).changes;
    },
  };
}
