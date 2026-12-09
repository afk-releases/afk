import type { EnvironmentTrouble } from "../cells/types";
import { readFields, type Fields } from "../wire-read";

/**
 * A cell agent's `env-status` answer, read: its `trouble`, the pods of a Do's
 * own environment or a pinned copy that sit stuck (AFK-4808), and its
 * `services`, the workloads it still runs (AFK-13556), which
 * `stuck-sweep.ts` judges. Below both it and `deploy.ts`, which asks the
 * agent, so neither loads the other to read it (AFK-6048).
 */

const TEXT = (max: number) => (v: unknown) => (typeof v === "string" ? v.slice(0, max) : "");
const TROUBLE = {
  pod: TEXT(253),
  container: TEXT(63),
  reason: (v) => (typeof v === "string" && /^[A-Za-z]{1,40}$/.test(v) ? v : ""),
  message: TEXT(600),
  since: (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null),
} satisfies Fields<EnvironmentTrouble>;

/** An `env-status` answer's `trouble`, read through its table; null where the agent sent none, being older than the field. */
export function readTroubles(v: unknown): EnvironmentTrouble[] | null {
  if (!Array.isArray(v)) return null;
  return v
    .slice(0, 100)
    .map((t) => readFields(TROUBLE, t))
    .filter((t) => t.pod && t.reason)
    .map((t) => ({ pod: t.pod!, container: t.container ?? "", reason: t.reason!, message: t.message ?? "", since: t.since ?? null }));
}

/**
 * How many Deployments and StatefulSets an `env-status` answer lists under
 * `services`, inside its virtual cluster where it runs in one (AFK-13556):
 * none once a node drain restarts a virtual cluster that keeps no state,
 * which recreates nothing it synced. Null where it sent no list, being older
 * or a stand-in, which is never read as none.
 */
export function readWorkloads(v: unknown): number | null {
  return Array.isArray(v) ? v.length : null;
}

/** What an `env-status` answer says of an environment, read: its stuck pods, and how many workloads it lists. */
export interface EnvironmentStatus {
  troubles: EnvironmentTrouble[] | null;
  workloads: number | null;
}

/** An `env-status` answer, read through `readTroubles` and `readWorkloads`. */
export function readStatus(r: Record<string, unknown>): EnvironmentStatus {
  return { troubles: readTroubles(r.trouble), workloads: readWorkloads(r.services) };
}
