import type { CheckRunState } from "./domain/check-runs";

/**
 * Where a check run's state counts, for every reader of one (AFK-2560): the
 * line-speed figures, Overview, a landing's page and steps, `land`'s answer
 * and the lander's own judgement. A pure module, so a client component can
 * read it as `line-speed.ts`, which reaches the store, can't be read there.
 */

/**
 * - `running`: still going.
 * - `passed`: it judged the change, and passed it.
 * - `failed`: it judged the change, and failed it. A failure whose output
 *   says the run was lost is told apart from its output alone
 *   (`LOST_OUTPUT` in `store/line-speed.ts`).
 * - `lost`: it ended without judging the change.
 * - `not_run`: it never ran, or was ended for another's failure: no pass,
 *   no failure of its own and no run's time.
 */
export type CheckColumn = "running" | "passed" | "failed" | "lost" | "not_run";

/**
 * Where each check run state counts. No default, so a state the union gains
 * fails the typecheck here until it is placed (Verification standard 2.9).
 * - `timed_out`, `error` (it could not run) and `interrupted` (afk restarted
 *   under it, AFK-2013) are lost.
 * - `skipped` (the change touched none of its paths, AFK-2435) and `stopped`
 *   (another check of its landing failed first, AFK-2483) are not run.
 */
export function checkColumn(state: CheckRunState): CheckColumn {
  switch (state) {
    case "running":
      return "running";
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "timed_out":
    case "error":
    case "interrupted":
      return "lost";
    case "skipped":
    case "stopped":
      return "not_run";
  }
}

/** Every `CheckRunState`, so the lists below are derived from `checkColumn`. */
export const CHECK_RUN_STATES = Object.keys({
  running: 1,
  passed: 1,
  failed: 1,
  timed_out: 1,
  error: 1,
  interrupted: 1,
  skipped: 1,
  stopped: 1,
} satisfies Record<CheckRunState, 1>) as CheckRunState[];

/** The states in any of `columns`. */
export const checkStatesIn = (...columns: CheckColumn[]): readonly CheckRunState[] =>
  CHECK_RUN_STATES.filter((s) => columns.includes(checkColumn(s)));

/** The states of a run that ended and ran: what a check's runs count. */
export const RAN_STATES = checkStatesIn("passed", "failed", "lost");

/** The states of a run that ended without judging the change. */
export const LOST_STATES = checkStatesIn("lost");

/** Whether a run ran and didn't pass the change: it failed it, or was lost. */
export const failedOrLost = (state: CheckRunState): boolean => {
  const column = checkColumn(state);
  return column === "failed" || column === "lost";
};

/** One shard of a check (AFK-4129): its number from 1, and how many there are. */
export interface CheckShard {
  index: number;
  count: number;
}

/** A check or its run as people read it: "suite", or a shard's "suite 2 of 4" (AFK-4129). */
export function checkLabel(c: { name: string; shard?: CheckShard | null }): string {
  return c.shard ? `${c.name} ${c.shard.index} of ${c.shard.count}` : c.name;
}
