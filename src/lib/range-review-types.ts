import type { Todo, TodoOutcome } from "./domain/todos";
import type { VerifyFinding } from "./domain/chrome-status";

/**
 * An earlier release review's fix, declared below `range-review.ts` so the
 * wakes that brief from it take the type without reaching above themselves
 * (AFK-5216).
 */

/** A fix todo an earlier failed review filed, or cited, over commits a review also reads: what its brief lists (AFK-2246). */
export interface EarlierFix {
  ref: string;
  title: string;
  state: Todo["state"];
  outcome: TodoOutcome | null;
  /** The earlier review's target and chain, and what it read. */
  target: string;
  chain: string;
  range: string;
  /** The finding it was filed for, as that review recorded it. */
  finding: VerifyFinding | null;
}
