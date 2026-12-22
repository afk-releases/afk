import { branchCheckRunAt, checkRunsOfLandings, landingsLandedAt } from "./store/bound/landings";
import { TEST_TIMES_CHECK } from "./test-times";
import { listedLinesOf } from "./listed-times";
import { EVAL_CASES_CHECK, NO_CASE_CHANGED } from "./eval-cases";
import { CODE_HEALTH_CHECK, endedWords } from "./code-health/record";
import type { CheckRun } from "./domain/chrome-status";
import { getProduct } from "./store/bound/products";
import { run, tool } from "./delivery/exec";
import { bareOf } from "./delivery/verdicts";
import type { RangeReview, ReviewedRange } from "./domain/chrome-status";
import { pathsOf, readChange, type LandingChange } from "./landing-change";
import { dependenciesOfChange, longFilesOfChange, npmLookup, testsOfChange, type PackageLookup } from "./landing-findings";
import { mainRefOf, MAIN_UNREAD } from "./main-ref";
import { log } from "./log";

/**
 * The lander's `tests` and `dependencies` findings (AFK-1146), its
 * `long-files` one (AFK-2360) and its `shape` one (AFK-2430), handed to the Verifies that judge a change now
 * that no role's per-commit review reads them (AFK-1980, from AFK-1751's
 * loose end).
 *
 * - **A Do's Verify** gets them worked out over its branch when it starts,
 *   by the same functions the lander runs, so it sees a deleted test or a
 *   days-old package before the change lands. The lander still records its
 *   own at landing, as the platform's record.
 * - **A release Verify** gets the recorded ones of the landings that carried
 *   the commits no Verify read, since those are the only commits it reads
 *   on their own.
 *
 * Neither ever stops a Verify starting: a finding that can't be worked out
 * says so in the brief, and the Verify still reads the diff.
 */

/** The findings over a change, each in the lander's words. */
export interface ChangeFindings {
  tests: string;
  dependencies: string;
  longFiles: string;
  /**
   * The paths the branch changes, which pick the policy parts its Verify is
   * quoted (AFK-3345); null where they couldn't be read, with `unread` saying
   * why.
   */
  paths?: string[] | null;
  unread?: string;
  /** The `shape` finding (AFK-2430), worked out beside these with the product in hand. */
  shape?: string;
  /** The brief's shape gate row: the finding read against the accepted Architecture. */
  shapeGate?: string;
  /** The brief's journeys row (AFK-1852): the journeys the change touches, worked out beside these. */
  journeys?: string;
  /** The code-health reading its ask took over the branch (AFK-10365), as its run recorded it. */
  codeHealth?: string;
  /** The brief's Test shape line (AFK-11532): each listed test file the change touches, with its row and asserted calls. */
  testShape?: string;
  /** The slow new tests its ask's test-time run named (AFK-11679), where one ran. */
  testTimes?: string;
  /** The brief's eval-cases line (AFK-12226): each eval case whose briefing the change rewrites, with its run or the Do's reason quoted. */
  evalCases?: string;
}

const failed = (e: unknown) => `couldn't be worked out: ${(e as Error).message.slice(0, 300)}`;

/**
 * The findings over a Do's branch, from where it leaves main to its head,
 * read in afk's bare repo. A young package's age is counted to now, the
 * Verify reading it.
 */
export async function branchFindings(git: string, head: string, lookup: PackageLookup = npmLookup(), at = new Date()): Promise<ChangeFindings> {
  const main = await mainRefOf(git);
  const mb = main ? await run(tool("git"), ["merge-base", main, head], { cwd: git }) : null;
  const base = mb?.stdout.trim();
  if (!mb?.ok || !base) {
    const why = failed(new Error(main ? `${head.slice(0, 7)} shares no history with main` : MAIN_UNREAD));
    return { tests: why, dependencies: why, longFiles: why, paths: null, unread: why };
  }
  let change: LandingChange;
  try {
    change = await readChange(git, base, head);
  } catch (e) {
    const why = failed(e);
    return { tests: why, dependencies: why, longFiles: why, paths: null, unread: why };
  }
  const [tests, dependencies, longFiles] = await Promise.all([
    Promise.resolve().then(() => testsOfChange(change)).catch(failed),
    dependenciesOfChange(git, change, lookup, at, "this Verify").catch(failed),
    longFilesOfChange(git, change).catch(failed),
  ]);
  return { tests, dependencies, longFiles, paths: pathsOf(change) };
}

/** One landing's recorded findings, for the unverified commits it carried. */
export interface RecordedFindings {
  /** The namespace it landed from (a todo's ref, or a role's or exploration's). */
  ref: string;
  landedSha: string;
  /** The commits no Verify read among those it landed, newest first. */
  commits: string[];
  /** Null where the lander recorded none: a landing from before AFK-1146. */
  tests: string | null;
  dependencies: string | null;
  /** Null where the lander recorded none: a landing from before AFK-2360. */
  longFiles: string | null;
  /** Null where the lander recorded none: a landing from before AFK-2430. */
  shape: string | null;
  /** Null where the lander recorded none: a landing from before AFK-10365. */
  codeHealth?: string | null;
}

/** A range's recorded findings, as a release Verify's brief carries them. */
export interface RangeFindings {
  /** Landings whose findings found something, newest first. */
  found: RecordedFindings[];
  /** How many landings recorded nothing to weigh. */
  clean: number;
  /** Landings the lander recorded no findings on. */
  unrecorded: RecordedFindings[];
  /** Unverified commits that reached main with no landing of their own (catch_up_main). */
  noLanding: string[];
}

const NOTHING = "nothing found";
const isNothing = (out: string | null) => out === null || out.startsWith(NOTHING);

/**
 * The recorded findings for a range's unverified commits. Main is linear and
 * each landing fast-forwards it to its `landed_sha`, so a commit belongs to
 * the first landing at or after it in the range, as `judgeRange` cuts it;
 * one after the last landing came some other way, and nothing recorded it.
 */
export async function recordedFindings(productId: string, git: string, range: ReviewedRange): Promise<RangeFindings> {
  const out: RangeFindings = { found: [], clean: 0, unrecorded: [], noLanding: [] };
  const unverified = new Set((range.unverified ?? []).map((c) => c.sha));
  if (unverified.size === 0) return out;
  const r = await run(tool("git"), ["rev-list", "--reverse", `${range.from}..${range.to}`], { cwd: git });
  if (!r.ok) throw new Error(`git rev-list ${range.from.slice(0, 7)}..${range.to.slice(0, 7)} failed: ${r.out.trim().slice(0, 300)}`);
  const shas = r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  const by = new Map((await landingsLandedAt(productId, range.repo, shas)).map((l) => [l.landedSha!, l]));
  const carried: { landingId: string; ref: string; landedSha: string; commits: string[] }[] = [];
  let stretch: string[] = [];
  for (const sha of shas) {
    if (unverified.has(sha)) stretch.push(sha);
    const l = by.get(sha);
    if (!l) continue;
    if (stretch.length) carried.push({ landingId: l.id, ref: l.ref, landedSha: sha, commits: stretch.reverse() });
    stretch = [];
  }
  out.noLanding = stretch.reverse();
  const runs = await checkRunsOfLandings(carried.map((c) => c.landingId), ["tests", "dependencies", "long-files", "shape", CODE_HEALTH_CHECK]);
  for (const c of carried.reverse()) {
    const run = (name: string) => runs.filter((x) => x.landingId === c.landingId && x.name === name).at(-1) ?? null;
    const of = (name: string) => run(name)?.output ?? null;
    const health = run(CODE_HEALTH_CHECK);
    const f: RecordedFindings = { ref: c.ref, landedSha: c.landedSha, commits: c.commits, tests: of("tests"), dependencies: of("dependencies"), longFiles: of("long-files"), shape: of("shape"), codeHealth: health ? healthWords(health) : null };
    if (f.tests === null && f.dependencies === null && f.longFiles === null && f.shape === null) out.unrecorded.push(f);
    else if (isNothing(f.tests) && isNothing(f.dependencies) && isNothing(f.longFiles) && isNothing(f.shape) && isNothing(f.codeHealth ?? null)) out.clean++;
    else out.found.push(f);
  }
  return out;
}

/**
 * A recorded code-health run in a brief's words (AFK-10365): a finished
 * reading's finding, which starts with `isNothing`'s first words where it
 * found nothing; or how it ended, never read as clean.
 */
export function healthWords(run: Pick<CheckRun, "state" | "output">): string {
  if (run.state === "passed") return run.output ?? "";
  if (run.state === "running") return "the reading was still running when this was read, so it says nothing here: weigh the change's functions by eye";
  return `the reading gave no answer, so weigh the change's functions by eye: it ${endedWords(run.output ?? "")}`;
}

/** The code-health reading a Verify ask took over `head` (AFK-10365), as its run recorded it, in a brief's words. */
export async function askedHealth(productId: string, repo: string, head: string): Promise<string> {
  const run = await branchCheckRunAt(productId, repo, CODE_HEALTH_CHECK, head);
  return run ? healthWords(run) : "no reading was recorded at this head, so weigh the change's functions by eye";
}

/** The test-time run a Verify ask took over `head` (AFK-11679), in a brief's words, or null where none ran. */
export async function askedTestTimes(productId: string, repo: string, head: string): Promise<string | null> {
  const run = await branchCheckRunAt(productId, repo, TEST_TIMES_CHECK, head);
  if (!run) return null;
  // Its listed files' lines go beside their rows, in the Test shape line (AFK-14731).
  if (run.state === "passed") return listedLinesOf(run.output ?? "").rest;
  return `the run gave no times (it ended ${run.state.replace("_", " ")}), so ask the Do for the times of the tests it added`;
}

/** Each listed file's figures the test-time run took over `head` at both ends (AFK-14731), by its path at the merge base. */
export async function askedListedFigures(productId: string, repo: string, head: string): Promise<Map<string, string>> {
  const run = await branchCheckRunAt(productId, repo, TEST_TIMES_CHECK, head);
  return run?.state === "passed" ? listedLinesOf(run.output ?? "").figures : new Map();
}

/** Whether the gate's run read the head and found no case's briefing changed there. */
const noCaseChanged = (run: { state: string; output: string | null }): boolean => run.state === "passed" && run.output === NO_CASE_CHANGED;

/**
 * The eval-cases gate's record at `head` (AFK-12226), as the brief's line,
 * or null where none was recorded or no case's briefing changes there.
 */
export async function askedEvalCases(productId: string, repo: string, head: string): Promise<string | null> {
  const run = await branchCheckRunAt(productId, repo, EVAL_CASES_CHECK, head);
  if (!run || noCaseChanged(run)) return null;
  return `- The eval cases whose briefing this change rewrites (rule 1.2.1: each runs through \`run_eval\` before it lands, or the Do says why it doesn't cover the change), as afk's gate at the Do's ask read them: ${run.output ?? `the gate's run ended ${run.state.replace("_", " ")} with nothing said`}`;
}

/** Each of a release Verify's ranges' recorded findings, by repo; a range that can't be read is left out, and logged. */
export async function rangeReviewFindings(r: Pick<RangeReview, "productId" | "ranges">): Promise<Map<string, RangeFindings>> {
  const out = new Map<string, RangeFindings>();
  const product = await getProduct(r.productId);
  if (!product) return out;
  for (const range of r.ranges) {
    if (!range.unverified?.length) continue;
    try {
      out.set(range.repo, await recordedFindings(product.id, await bareOf(product, range.repo), range));
    } catch (e) {
      log.error("verify-findings", `the recorded findings of ${range.repo}'s unverified commits couldn't be read for its release Verify`, e);
    }
  }
  return out;
}
