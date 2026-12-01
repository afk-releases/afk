import type { EnvironmentName } from "./spec";

/**
 * A Do's own environment's name, below `own.ts` and the Mac agent it runs
 * (`mac-service/env-agent.ts`), so the agent never loads `own.ts`, which
 * loads the agent to close it (AFK-5217). `own.ts` re-exports it.
 */
export function doEnvironmentName(ref: string): EnvironmentName {
  return `do-${ref.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}` as EnvironmentName;
}
