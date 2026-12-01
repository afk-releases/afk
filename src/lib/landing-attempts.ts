import type { Landing } from "./domain/chrome-status";
import type { CheckedAgain } from "./landing-words";

/**
 * Which of a landing's runs are its own (AFK-8241): since AFK-6351 the
 * lander sets an attempt aside where the base it checked on moved, and
 * checks again on a commit of its own, so a landing's runs can span several
 * attempts. This is the one split every reader takes, `land`'s answer
 * (`landing-report.ts`), Overview, the Repos card, the landing page, the
 * change record and a release's body alike. Pure, and reads nothing: the
 * lines naming the landings an attempt was set aside for are the caller's.
 */

/** The attempts a landing's row records as checked again on a base that moved (AFK-6351), oldest first. */
export function checkedAgainOf(result: Record<string, unknown> | null | undefined): CheckedAgain[] {
  return Array.isArray(result?.checkedAgain) ? (result.checkedAgain as CheckedAgain[]) : [];
}

/**
 * A landing's runs split by attempt: `own`, those of the attempt it ended
 * on (or is on), and `before`, the runs of each attempt set aside. A
 * landed one knows its last attempt's commit (`checkedOn.sha`), so its own
 * runs are those on that commit and on `landedSha`: a landing whose checks
 * handed back a commit lands that one, and the lander scans it for secrets
 * after its checks (AFK-10645). Every run on another commit is earlier; one
 * that ended otherwise sets apart only the attempts its row records. `before` lists
 * runs on no recorded attempt first (`attempt` null: an earlier life's, or
 * main's move before AFK-6351), then each attempt oldest first, an attempt
 * with no runs left out.
 */
export function attemptRuns<R extends { sha?: string | null }>(
  landing: Partial<Pick<Landing, "result" | "landedSha">>,
  runs: R[],
): { own: R[]; before: { attempt: CheckedAgain | null; runs: R[] }[] } {
  const again = checkedAgainOf(landing.result);
  const last = (landing.result?.checkedOn as { sha?: unknown } | undefined)?.sha;
  const landed = landing.landedSha ?? null;
  const isOwn = (r: R) => (typeof last === "string" ? r.sha === last || (landed !== null && r.sha === landed) : !again.some((a) => a.shas.includes(r.sha!)));
  const own = runs.filter(isOwn);
  if (own.length === runs.length) return { own, before: [] };
  const before = again.map((a) => ({ attempt: a as CheckedAgain | null, runs: runs.filter((r) => !isOwn(r) && a.shas.includes(r.sha!)) })).filter((a) => a.runs.length > 0);
  const elsewhere = runs.filter((r) => !isOwn(r) && !again.some((a) => a.shas.includes(r.sha!)));
  if (elsewhere.length > 0) before.unshift({ attempt: null, runs: elsewhere });
  return { own, before };
}

/** A landing's own runs alone: those of the attempt it ended on. */
export const ownRuns = <R extends { sha?: string | null }>(landing: Partial<Pick<Landing, "result" | "landedSha">>, runs: R[]): R[] => attemptRuns(landing, runs).own;
