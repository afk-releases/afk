import type { ConditionWorld } from "./awaits";

/**
 * A `ConditionWorld` for the suite (AFK-2556): nothing installed, no
 * delivery, no check passing, unless `over` says otherwise. The await
 * sweep and the park sweep both take one, so a test scripts the same world
 * for either holder.
 */
export function conditionWorld(over: Partial<ConditionWorld> = {}): ConditionWorld {
  return {
    runningCommit: async () => null,
    carries: async () => false,
    delivered: async () => null,
    check: async () => ({ passed: false }),
    occurred: async () => null,
    ...over,
  };
}
