import type { EnvironmentTrouble } from "../cells/types";
import { readFields, type Fields } from "../wire-read";

/**
 * A cell agent's `env-status` answer's `trouble`, read (AFK-4808): the pods of
 * a Do's own environment or a pinned copy that sit stuck, which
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
