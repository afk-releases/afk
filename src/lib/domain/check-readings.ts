/**
 * A check's readings (AFK-10240): the figures a product's own check writes to
 * the file its `readings:` names, as the store keeps them against the run.
 * How the file is read and carried back is `check-readings.ts`'s.
 */

/** One figure a check wrote: its name and value, and the unit, target and better direction it gave, where it gave them. */
export interface Reading {
  name: string;
  value: number;
  unit: string | null;
  target: number | null;
  better: "higher" | "lower" | null;
}

/** What a run keeps of its readings file: every reading it held, or why it went unread. */
export type ReadingsKept = { readings: Reading[] } | { unread: string };

/** One check run's readings on a product's main: where and when it ran, and what it read, or why its file went unread. */
export type CheckReadingsRun = {
  runId: string;
  repo: string;
  check: string;
  trigger: "land" | "schedule";
  sha: string;
  /** When the run ended. */
  at: string;
} & ReadingsKept;
