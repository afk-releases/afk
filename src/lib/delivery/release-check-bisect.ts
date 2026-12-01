import type { CheckRun } from "../domain/chrome-status";
import { LOST_MAX } from "./release-check-lines";

/**
 * The bisection behind the search for the landing that broke a red release
 * run (AFK-11882): pure over a probe handed in, so a test scripts the range.
 * `release-check-search.ts` runs it over main's landed commits.
 */

/** What one probe found of the failing test files at a commit. */
export type ProbeResult = "fails" | "passes" | "lost";

/** A place in the range: a landing's landed commit, or the red commit where no landing landed it (`ref` null). */
export interface SearchPoint {
  ref: string | null;
  sha: string;
}

/** What a search found: the landing whose run fails the files where the one before passes, or why no single landing does. */
export type Found = { kind: "culprit"; at: SearchPoint & { ref: string }; before: SearchPoint } | { kind: "none"; why: string } | { kind: "stopped" };

export const short = (sha: string) => sha.slice(0, 7);

/**
 * The bisection (AFK-11882): `points` are the landings after `base`, oldest
 * first, the last at the red commit. The red commit is probed first, then the
 * range halved; the culprit and the place before it are probed once more
 * before it is named, so a flake shows as a flip. `probe` answers null where
 * the search should stop (the incident closed).
 */
export async function bisect(base: SearchPoint, points: readonly SearchPoint[], probe: Probe): Promise<Found> {
  const red = points[points.length - 1];
  const first = await probe(red.sha);
  const ended = endOf(first, red.sha);
  if (ended) return ended;
  if (first === "passes") return { kind: "none", why: `they pass when run alone at ${short(red.sha)}, so they fail only beside the rest of the whole run, or flaked` };
  const edge = await halve(points, probe);
  if ("kind" in edge) return edge;
  const at = points[edge.hi];
  const before = edge.lo >= 0 ? points[edge.lo] : base;
  if (at.ref === null) return { kind: "none", why: `every landing's own run of them passes, and ${short(at.sha)}, which no landing landed, fails them` };
  return confirm({ ...at, ref: at.ref }, before, probe);
}

/** A probe of the failing files at a commit: null where the search should stop. */
export type Probe = (sha: string) => Promise<ProbeResult | null>;

/** Where a probe's answer ends the search: stopped, or lost. */
const endOf = (r: ProbeResult | null, sha: string): Found | null => (r === null ? { kind: "stopped" } : r === "lost" ? lostAt(sha) : null);

/** The edge between the last place that passes (`lo`, -1 for the base) and the first that fails (`hi`), the last point known to fail. */
async function halve(points: readonly SearchPoint[], probe: Probe): Promise<{ lo: number; hi: number } | Found> {
  let lo = -1;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const r = await probe(points[mid].sha);
    const ended = endOf(r, points[mid].sha);
    if (ended) return ended;
    if (r === "fails") hi = mid;
    else lo = mid;
  }
  return { lo, hi };
}

/** The culprit and the place before it probed again: named only where neither flips. */
async function confirm(at: SearchPoint & { ref: string }, before: SearchPoint, probe: Probe): Promise<Found> {
  const again = await probe(at.sha);
  const atEnded = endOf(again, at.sha);
  if (atEnded) return atEnded;
  const prior = await probe(before.sha);
  const priorEnded = endOf(prior, before.sha);
  if (priorEnded) return priorEnded;
  if (again === "passes" || prior === "fails") return { kind: "none", why: `a second run of them at ${short(again === "passes" ? at.sha : before.sha)} gave another result than the first, so they flake` };
  return { kind: "culprit", at, before };
}

const lostAt = (sha: string): Found => ({ kind: "none", why: `the line lost ${LOST_MAX} probes of them at ${short(sha)}, so afk couldn't finish the search` });

/** What a probe's run came to for `files`: fails where its report failed any of them, or it failed with no report to read. */
export function probeResult(state: CheckRun["state"], failed: readonly string[] | null, files: readonly string[]): ProbeResult {
  if (state === "passed") return "passes";
  if (state === "failed") return failed === null || failed.some((f) => files.includes(f)) ? "fails" : "passes";
  // Skipped for a need, lost by the line, or still running: no answer for the files.
  return "lost";
}
