/**
 * How afk's main has drifted from the git of record's, declared below
 * `lander.ts` so the wakes that word it take the type without reaching above
 * themselves (AFK-5216).
 */

/** The git of record's main holding commits afk's lacks: something other than afk's App wrote it. */
export interface RecordDrift {
  repo: string;
  /** The git of record's main. */
  record: string;
  /** afk's main. */
  main: string;
  /** How many commits afk's main lacks, and the newest of them. */
  count: number;
  foreign: ForeignCommit[];
  /** afk's main is an ancestor of the record's, so catch_up_main brings it back; otherwise they have diverged. */
  catchUp: boolean;
  /** The record's branch read: main, or the line's branch where the repo releases into a protected main (AFK-1060). */
  branch?: string;
  /** The repo holds its push, so a person writes the record's main, and it was read by the Push button's route (AFK-7659). */
  held?: true;
  /** The repo lands through pull requests, so afk's main follows main on GitHub wherever it can fast-forward (AFK-10413). */
  pullRequests?: true;
}

/** A commit on the git of record's main that afk's main lacks. */
export interface ForeignCommit {
  sha: string;
  author: string;
  subject: string;
}
