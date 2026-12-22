import { execFile } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkShell, placeFor, recorded, type CheckContext } from "./check-place";
import { CHECKS_PATH, parseChecks, type Check, type CheckTests, type ChecksFile } from "./checks";
import { CHILD_OUTPUT_BYTES } from "./child-output";
import type { Product, ProductRepo } from "./domain/products";
import { bareRepoPath, prepareBare } from "./git-remote";
import { removeTree } from "./remove-tree";
import { LANDER_ROOT, repoDirName } from "./repo-path";
import { restartCheckRunClock } from "./store/bound/landings";
import { LISTED_BASE_ROOT, listedLine, listedRunCheck, listedTimes, readEnd, reportEnds } from "./listed-times";
import { parseTestReport } from "./test-report";
import { judgeTimes, SAFE_TEST_PATH, TEST_TIMES_CHECK, testFilesOf, testsChecks, testsRunCheck, testTimesWords, timedTests, type ListedFile, type ListedTime, type TestTimesRun } from "./test-times";

/**
 * The test-time run over a Do's branch before its Verify round (AFK-11679):
 * in a clone of its own borrowing the bare's objects, as the code-health
 * reading's is, the first check of main's checks file that declares `tests:`
 * runs the test files the branch changes or adds at its head, in a pod of its own
 * at the product's check place, recorded as the run `test-times` that the
 * Verify's brief reads. Handed to `askVerify` from above, as the scans are.
 */

const exec = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | null> {
  return exec("git", args, { cwd, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout,
    () => null,
  );
}

/** The paths a change from `base` to `head` adds, changes or renames to, each with the path its base copy has. */
async function changedFrom(clone: string, base: string, head: string): Promise<Map<string, string>> {
  const out = await git(clone, ["diff", "-z", "-M", "--name-status", "--diff-filter=AMR", base, head]);
  const at = new Map<string, string>();
  const parts = (out ?? "").split("\0");
  for (let i = 0; i < parts.length - 1; ) {
    const status = parts[i];
    if (status.startsWith("R")) {
      at.set(parts[i + 2], parts[i + 1]);
      i += 3;
    } else {
      at.set(parts[i + 1], parts[i + 1]);
      i += 2;
    }
  }
  return at;
}

/** What a run is given: the check place's context, main's checks file, the check that declares `tests:`, the files it runs, and the listed files among them it runs at the merge base too. */
interface TestsRunAt {
  ctx: CheckContext;
  file: ChecksFile;
  check: Check & { tests: CheckTests };
  files: string[];
  listed: { base: string; files: ListedFile[] };
}

/** What a run judged: its slow and flaky tests and its untimed files, and its listed files at both ends. */
type Judged = ReturnType<typeof judgeTimes> & { listed: ListedTime[] };

/** The check its pod runs: the `tests:` run, and where listed files are touched, the merge base run after it (AFK-14731). */
function podCheck(at: TestsRunAt): Check {
  const run = testsRunCheck(at.check, at.files);
  return at.listed.files.length ? listedRunCheck(run, at.check.tests, { repo: at.ctx.repo.name, base: at.listed.base, files: at.listed.files }) : run;
}

/** A report's tests judged against the base, and its listed files at both ends; null where the head's end is no report the run reads. */
function judgeReport(text: string, at: TestsRunAt, judge: TestsJudge): Judged | null {
  const ends = reportEnds(text);
  const timed = timedTests(ends.head);
  if (!timed) return null;
  const listed = at.listed.files.length ? listedTimes(at.listed.files, parseTestReport(ends.head), readEnd(ends.base, LISTED_BASE_ROOT)) : [];
  return { ...judgeTimes(timed, at.files, judge.base), listed };
}

/** What a run's tests are judged against: each listed file's text at the base, and the branch's commit messages. */
interface TestsJudge {
  base: (f: string) => string | null;
  messages: string[];
  signal: AbortSignal;
}

/**
 * One check's `tests:` run over `files`, recorded as a run of its own whose
 * output is what the Verify's brief reads: each slow new test, and whether a
 * message explains it. Why it couldn't judge, otherwise.
 */
async function runTests(at: TestsRunAt, judge: TestsJudge): Promise<{ judged: Judged } | { failed: string }> {
  const { ctx, file } = at;
  let judged: Judged | null = null;
  let why = "";
  await recorded(ctx, { name: TEST_TIMES_CHECK, needs: [], readings: null }, async (rec, progress) => {
    const out = await placeFor(ctx.product).readReport(ctx, file, podCheck(at), { signal: judge.signal, row: { id: rec.id, progress, admitted: (t) => restartCheckRunClock(rec.id, t) } });
    judged = out.report && "text" in out.report ? judgeReport(out.report.text, at, judge) : null;
    if (!judged) {
      why = `its pod ${out.state.replace("_", " ")} with no report it reads${out.report && "missing" in out.report ? ` (${out.report.missing})` : ""}`;
      return { name: TEST_TIMES_CHECK, state: out.state === "passed" ? "error" : out.state, output: out.output };
    }
    // Each listed file's line follows the slow tests', for the brief to read back beside its row.
    const output = [testTimesWords(judged.slow, judge.messages), ...judged.listed.map(listedLine)].join("\n");
    return { name: TEST_TIMES_CHECK, state: "passed", output };
  });
  const found = judged as Judged | null;
  return found ? { judged: found } : { failed: why };
}

/** Where a branch in `clone` leaves main, and main's checks file, as a landing reads its checks; why not, where either can't be read. The eval-cases gate reads it too (AFK-12226). */
export async function branchAt(clone: string, bare: string, head: string): Promise<{ mainSha: string; base: string; file: ChecksFile | null } | { failed: string }> {
  const main = (await git(bare, ["symbolic-ref", "--quiet", "HEAD"]))?.trim().replace(/^refs\/heads\//, "") ?? "";
  const mainSha = (await git(clone, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${main}^{commit}`]))?.trim();
  if (!mainSha) return { failed: "the repo has no main to read its checks from" };
  const base = (await git(clone, ["merge-base", mainSha, head]))?.trim();
  if (!base) return { failed: `the branch at ${head.slice(0, 7)} shares no history with main` };
  const text = await git(clone, ["show", `${mainSha}:${CHECKS_PATH}`]);
  return { mainSha, base, file: text === null ? null : parseChecks(text) };
}

/**
 * What the run takes: the first check of main's checks file that declares
 * `tests:`, one run a branch so its brief reads one recorded run, and the
 * changed paths its files match; null where no check declares one.
 */
function planOf(file: ChecksFile | null, changed: Map<string, string>): (Omit<TestsRunAt, "ctx" | "listed"> & { unsafe: string[] }) | null {
  const check = file ? testsChecks(file)[0] : undefined;
  return file && check ? { file, check, ...testFilesOf(check.tests, [...changed.keys()]) } : null;
}

/** The branch's commit messages, and each listed file's text at the base under the name it had there. */
async function judgeOf(at: { clone: string; base: string; head: string; changed: Map<string, string>; signal: AbortSignal }, files: string[]): Promise<TestsJudge> {
  const { clone, base, head, changed, signal } = at;
  const said = await git(clone, ["log", "-z", "--format=%B", `${base}..${head}`]);
  const bases = new Map<string, string | null>();
  for (const p of files) bases.set(p, await git(clone, ["show", `${base}:${changed.get(p) ?? p}`]));
  return { base: (f) => bases.get(f) ?? null, messages: (said ?? "").split("\0").filter(Boolean), signal };
}

/**
 * The run over `head` on afk's remote, against its merge base with main.
 * The files judged are only those it listed; a test is held where its title
 * is in the base's copy of its file, under the name it had there. Its pod
 * evicts no Do, the one that asked included (AFK-14079).
 */
export async function testTimesOfBranch(product: Product, repo: ProductRepo, head: string, run: { signal: AbortSignal; listed: readonly ListedFile[] }): Promise<TestTimesRun> {
  const { signal, listed } = run;
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  const trees = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees");
  await mkdir(trees, { recursive: true });
  const clone = await mkdtemp(path.join(/*turbopackIgnore: true*/ trees, `tests-${repoDirName(repo.name)}-`));
  try {
    if ((await git(trees, ["clone", "--quiet", "--shared", "--no-checkout", bare, clone])) === null) return { failed: `afk couldn't clone ${repo.name} to run its tests` };
    const at = await branchAt(clone, bare, head);
    if ("failed" in at) return at;
    const changed = await changedFrom(clone, at.base, head);
    const plan = planOf(at.file, changed);
    if (!plan || plan.files.length === 0) return plan && plan.unsafe.length ? { slow: [], flaky: [], untimed: [], unsafe: plan.unsafe, listed: [], messages: [] } : null;
    const { file, check, files, unsafe } = plan;
    const ctx: CheckContext = { product, repo, clone, bare, sha: head, mainSha: at.mainSha, landingId: null, sessionId: null, trigger: "schedule", shell: await checkShell(), evictsNoDo: true };
    const judge = await judgeOf({ clone, base: at.base, head, changed, signal }, files);
    // A listed file runs at the base only where its run at the head does, and its base path is one the run can pass.
    const both = listed.filter((f) => files.includes(f.headPath) && SAFE_TEST_PATH.test(f.path));
    const ran = await runTests({ ctx, file, check, files, listed: { base: at.base, files: both } }, judge);
    return "failed" in ran ? ran : { ...ran.judged, unsafe, messages: judge.messages };
  } finally {
    await removeTree(clone);
  }
}
