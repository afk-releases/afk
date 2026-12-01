import { AFK_TODO_FORMAT, todoOfTrailer } from "./commit-todo";
import type { ReleaseCommit } from "./domain/chrome-status";

/**
 * What afk's own versions and commits read as (AFK-159), as policy with no
 * process, no git and no clock. A hub's release train (`release-train.ts`)
 * reads its commits through `parseCommits`; installs and image pruning tell
 * a release from a dev build with `isReleaseVersion`.
 */

/** A version that names a commit — a release. `dev` and `unknown` are not. */
export function isReleaseVersion(version: string | null | undefined): version is string {
  return !!version && /^[0-9a-f]{7,40}$/.test(version);
}

/** Two shas name the same commit when the shorter is a prefix of the longer. `soakEventsOfCommit` (`store/soak-events.ts`) keeps this rule in SQL. */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 7 && longer.startsWith(shorter);
}

/**
 * The `git log` format `parseCommits` reads: the abbreviated sha, the todos
 * the `Afk-Todo` trailer names, and the subject, tab-separated (AFK-2220).
 * The subject goes last, since it may hold a tab of its own.
 */
export const COMMIT_LOG_FORMAT = `%h%x09${AFK_TODO_FORMAT}%x09%s`;

/** `git log --format=${COMMIT_LOG_FORMAT}`, one commit a line, newest first. */
export function parseCommits(log: string): ReleaseCommit[] {
  return log
    .split("\n")
    .filter((line) => line.split("\t").length >= 3)
    .map((line) => {
      const [sha, todos, ...subject] = line.split("\t");
      return { sha, subject: subject.join("\t"), todo: todoOfTrailer(todos) };
    });
}
