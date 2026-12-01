import type { OpsSchedule } from "./ops-schedule-types";

/**
 * The product's Ops policy as the ops wakes read it, declared below
 * `ops-wakes.ts` so the delivery gate takes the type without reaching above
 * itself (AFK-5216).
 */

export interface OpsPolicyReading {
  /** `accepted` is the only status any wake fires on. */
  status: OpsPolicyStatus;
  schedule: OpsSchedule | null;
  /** Lines of the block the parser could not read. */
  errors: string[];
}

export type OpsPolicyStatus = "none" | "unaccepted" | "no-schedule" | "accepted";
