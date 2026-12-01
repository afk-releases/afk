import { deleteStreamDeltas, readPruneMarks, sessionsAfterRowid } from "./store/bound/sessions";
import { getSetting, setSetting, setSettingQuietly } from "./store/bound/settings";
import { DeltaPruner } from "./delta-prune";
import { log } from "./log";

/**
 * The historic delta sweep (AFK-503, ADR 0047): retires the stream deltas
 * written before sessions pruned their own, once, in the background.
 *
 * Live sessions delete each message's deltas as its `assistant` lands
 * (`DeltaPruner` in `session-manager.ts`). Everything written before that
 * code shipped is still there: 6.6M rows on the live board when it was
 * measured. This walks every session in rowid order through the same
 * pruner, so it deletes exactly what a live session would have, and then
 * writes a done flag and never runs again.
 *
 * **Small steps, never one statement.** One step reads a chunk of one
 * session's rows on the `(session_id, seq)` index and deletes the dead ones
 * by primary key, then yields the thread, so no step holds the store for
 * long. The chunk is sized from
 * the steps themselves: halved when one runs past `STEP_BUDGET_MS`, grown
 * when they run well under it. Never a boot-time migration, which would
 * hold the write lock for minutes and grow the WAL by gigabytes, and never a
 * whole-table scan.
 *
 * **Quiet.** Its deletes and its cursor go past the write seam (see
 * `store/quiet.ts`), so the board does not refetch once a second for as long
 * as it runs. Only the done flag nudges.
 *
 * **A restart carries on.** The cursor is the rowid of the last session
 * finished; the session in hand when the process stopped is walked again
 * from its start, which costs only its surviving rows.
 */

/** Set, to anything, once the sweep has walked every session. */
export const DELTA_SWEEP_DONE = "delta_sweep_done";
/** The rowid of the last session the sweep finished. */
export const DELTA_SWEEP_CURSOR = "delta_sweep_cursor";

/** Longest a step should hold the thread. */
export const STEP_BUDGET_MS = 50;
const MIN_CHUNK = 200;
const MAX_CHUNK = 1000;
/** Rest between steps, so requests queued behind one are served. */
const PAUSE_MS = 25;
/** Rest before the first step, so a boot is not sharing its thread. */
const START_DELAY_MS = 60_000;

/** What a step reads and writes — the real store, or the suite's. */
export interface SweepStore {
  sessionsAfterRowid: typeof sessionsAfterRowid;
  readPruneMarks: typeof readPruneMarks;
  deleteStreamDeltas: typeof deleteStreamDeltas;
  getSetting: typeof getSetting;
  setSetting: typeof setSetting;
  setSettingQuietly: typeof setSettingQuietly;
}

const realStore: SweepStore = {
  sessionsAfterRowid,
  readPruneMarks,
  deleteStreamDeltas,
  getSetting,
  setSetting,
  setSettingQuietly,
};

export class DeltaSweep {
  chunk = 500;
  deleted = 0;
  sessions = 0;
  steps = 0;
  slowest = 0;
  private current: { rowid: number; id: string; afterSeq: number; pruner: DeltaPruner } | null =
    null;

  constructor(
    private readonly store: SweepStore = realStore,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  async done(): Promise<boolean> {
    return await this.store.getSetting(DELTA_SWEEP_DONE) !== null;
  }

  /** One step. False once there is nothing left to walk. */
  async step(): Promise<boolean> {
    const started = this.clock();
    if (!this.current) {
      const cursor = Number(await this.store.getSetting(DELTA_SWEEP_CURSOR) ?? 0);
      const [next] = await this.store.sessionsAfterRowid(cursor, 1);
      if (!next) {
        await this.store.setSetting(DELTA_SWEEP_DONE, new Date().toISOString());
        return false;
      }
      this.current = { ...next, afterSeq: 0, pruner: new DeltaPruner() };
    }
    const session = this.current;
    const rows = await this.store.readPruneMarks(session.id, session.afterSeq, this.chunk);
    const dead: number[] = [];
    for (const row of rows) dead.push(...session.pruner.see(row.seq, row.mark));
    this.deleted += await this.store.deleteStreamDeltas(dead);
    if (rows.length > 0) session.afterSeq = rows[rows.length - 1].seq;
    if (rows.length < this.chunk) {
      await this.store.setSettingQuietly(DELTA_SWEEP_CURSOR, String(session.rowid));
      this.current = null;
      this.sessions += 1;
    }
    const took = this.clock() - started;
    this.steps += 1;
    this.slowest = Math.max(this.slowest, took);
    if (took > STEP_BUDGET_MS) this.chunk = Math.max(MIN_CHUNK, Math.floor(this.chunk / 2));
    else if (took < STEP_BUDGET_MS / 4) this.chunk = Math.min(MAX_CHUNK, this.chunk * 2);
    return true;
  }
}

/** Start the sweep, unless it has already finished on this board. */
export async function startDeltaSweep(): Promise<void> {
  const sweep = new DeltaSweep();
  if (await sweep.done()) return;
  const began = Date.now();
  let lastLog = began + START_DELAY_MS;
  const tick = async () => {
    let more: boolean;
    try {
      more = await sweep.step();
    } catch (e) {
      // Retried from the cursor on the next boot; nothing it left is wrong.
      log.error("delta-sweep", "the delta sweep stopped", e);
      return;
    }
    if (!more || Date.now() - lastLog > 60_000) {
      lastLog = Date.now();
      log.info("delta-sweep", `delta sweep ${more ? "running" : "done"}: ${sweep.deleted} deltas from ` +
          `${sweep.sessions} sessions in ${Math.round((Date.now() - began) / 1000)}s, ` +
          `${sweep.steps} steps, slowest ${Math.round(sweep.slowest)}ms, chunk ${sweep.chunk}`);
    }
    if (more) setTimeout(tick, PAUSE_MS);
  };
  setTimeout(tick, START_DELAY_MS);
}
