// Held equal to the store's `check_runs_state_check` by contractions.test.ts (AFK-2024).
export const CHECK_RUN_STATES = ["running", "passed", "failed", "timed_out", "error", "interrupted", "skipped", "stopped"] as const;

export type CheckRunState = (typeof CHECK_RUN_STATES)[number];

/**
 * Why a check ran, as `check_runs.kind` records it: at a landing, on its
 * repo's schedule, as a chain's `check` gate's whole run at a release's
 * commit with no changed-paths list (AFK-11878), or with no landing but
 * handed a changed-paths list, which no gate reads as whole.
 */
// Held equal to the store's `check_runs_kind_check` by contractions.test.ts (AFK-2024).
export const CHECK_RUN_KINDS = ["land", "schedule", "release", "listed"] as const;

export type CheckRunKind = (typeof CHECK_RUN_KINDS)[number];

/** A red release run's `incident` while its filing is under way (AFK-11878): claimed, so a sweep and the run's own end never both file one. */
export const INCIDENT_PENDING = "pending";

/** How long a claim on a red run's incident stands before a sweep may file it again, where the filing never finished. */
export const INCIDENT_CLAIM_MS = 10 * 60_000;
