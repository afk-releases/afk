import { execFile } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkShell, placeFor, recorded, type CheckContext } from "./check-place";
import type { Check, ChecksFile } from "./checks";
import { CHILD_OUTPUT_BYTES } from "./child-output";
import type { Product, ProductRepo } from "./domain/products";
import { CASES_READ_FILE, casesOfPaths, casesReadOf, EVAL_CASES_CHECK, EVAL_ENDED_EVENT, evalCasesWords, evalEndedOf, judgeCases, type CasesJudged, type UncoveredCase } from "./eval-cases";
import { SUITE_DIR } from "./eval-suite-dirs";
import { bareRepoPath, prepareBare } from "./git-remote";
import { removeTree } from "./remove-tree";
import { LANDER_ROOT, repoDirName } from "./repo-path";
import { restartCheckRunClock } from "./store/bound/landings";
import { todoEventsOf } from "./store/bound/sessions";
import { branchAt } from "./test-times-run";

/**
 * The eval-cases gate's run over a Do's branch before its Verify round
 * (AFK-12226): in a clone of its own borrowing the bare's objects, as the
 * test-time run's is, the generator writes the plugin eval suite at the
 * head in a pod sized as main's check that hands the suite back, and names
 * each case whose `case.yaml` it rewrote, with every case's digest. Each of
 * those, and each `case.yaml` the diff itself changes, is judged against
 * the runs `run_eval` recorded on the todo and the Do's `uncovered`, and
 * recorded as the run `eval-cases`, which the Verify's brief reads.
 * Handed nothing from above: the run and the store are its own.
 */

const exec = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | null> {
  return exec("git", args, { cwd, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout,
    () => null,
  );
}

/** The generator as `copies` runs it (node, tsx, no wasm code GC for its PGlite), writing what the gate reads. */
export const CASES_READ_RUN = `node --no-wasm-code-gc --import tsx scripts/gen-eval-suite.mts --cases-read ${CASES_READ_FILE}`;

/** The gate's run: no answer where the head carries no generator or main hands no suite back, why it couldn't judge, or each changed case judged, with the cases that are only a command-mode twin. */
export type EvalCasesRun = null | { failed: string } | { judged: CasesJudged; byCommandOnly: string[] };

/** What the gate asks of the branch: where it is, the todo whose runs count, and the Do's reasons. */
export interface EvalCasesAsk {
  product: Product;
  repo: ProductRepo;
  head: string;
  todoId: string;
  uncovered: readonly UncoveredCase[];
}

/** Main's check that hands the suite back, as the gate's pod is sized; null where none does. */
export function suiteCheckOf(file: ChecksFile | null): Check | null {
  return file?.checks.find((c) => c.handsBack?.includes(SUITE_DIR)) ?? null;
}

/** The pod's check: main's that hands the suite back, running the generator alone and handing nothing back. */
export function casesReadCheck(check: Check): Check {
  return { ...check, name: EVAL_CASES_CHECK, run: CASES_READ_RUN, report: CASES_READ_FILE, needs: [], keep: [], key: null, shards: null, pod: null, paths: null, handsBack: null, readings: null, on: "schedule" };
}

/** What the brief reads where the gate couldn't judge: why, and each reason the Do gave all the same. */
function unreadWords(why: string, uncovered: readonly UncoveredCase[]): string {
  const said = uncovered.map((u) => `\n- ${u.case}: the Do says it doesn't cover the change: ${JSON.stringify(u.why)}`).join("");
  return `afk couldn't regenerate the eval suite at this head (${why}), so no case was read: read rule 1.2.1 against the change by hand${said}`;
}

/** The runs `run_eval` recorded on the todo, oldest first. */
async function runsOf(todoId: string) {
  return (await todoEventsOf(todoId, EVAL_ENDED_EVENT)).flatMap((p) => evalEndedOf(p) ?? []);
}

/**
 * The run in `clone`: the pod's read of the head, judged and recorded.
 * Why it couldn't judge, otherwise, said in the record as well.
 */
async function readAndJudge(ctx: CheckContext, file: ChecksFile, check: Check, at: { ask: EvalCasesAsk; diffCases: string[]; signal: AbortSignal }): Promise<EvalCasesRun> {
  const { ask, diffCases, signal } = at;
  let out: EvalCasesRun = null;
  await recorded(ctx, { name: EVAL_CASES_CHECK, needs: [], readings: null }, async (rec, progress) => {
    const pod = await placeFor(ctx.product).readReport(ctx, file, casesReadCheck(check), { signal, row: { id: rec.id, progress, admitted: (t) => restartCheckRunClock(rec.id, t) } });
    const read = pod.report && "text" in pod.report ? casesReadOf(pod.report.text) : null;
    if (!read) {
      const why = `its pod ${pod.state.replace("_", " ")} with no list of cases${pod.report && "missing" in pod.report ? ` (${pod.report.missing})` : ""}`;
      out = { failed: why };
      return { name: EVAL_CASES_CHECK, state: pod.state === "passed" ? "error" : pod.state, output: unreadWords(why, ask.uncovered) };
    }
    const judged = judgeCases({ changed: [...read.changed, ...diffCases], digests: read.digests, runs: await runsOf(ask.todoId), uncovered: ask.uncovered, repo: ask.repo.name });
    out = { judged, byCommandOnly: read.byCommandOnly ?? [] };
    return { name: EVAL_CASES_CHECK, state: "passed", output: evalCasesWords(judged) };
  });
  return out;
}

/** The gate's run over `ask.head` on afk's remote, against its merge base with main, its pod evicting no Do (AFK-14079). */
export async function evalCasesOfBranch(ask: EvalCasesAsk, signal: AbortSignal): Promise<EvalCasesRun> {
  const { product, repo, head } = ask;
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  const trees = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees");
  await mkdir(trees, { recursive: true });
  const clone = await mkdtemp(path.join(/*turbopackIgnore: true*/ trees, `cases-${repoDirName(repo.name)}-`));
  try {
    if ((await git(trees, ["clone", "--quiet", "--shared", "--no-checkout", bare, clone])) === null) return { failed: `afk couldn't clone ${repo.name} to read its eval cases` };
    if ((await git(clone, ["cat-file", "-e", `${head}:scripts/gen-eval-suite.mts`])) === null) return null;
    const at = await branchAt(clone, bare, head);
    if ("failed" in at) return at;
    const check = suiteCheckOf(at.file);
    if (!at.file || !check) return null;
    const diffCases = casesOfPaths(((await git(clone, ["diff", "--no-renames", "--name-only", at.base, head])) ?? "").split("\n").filter(Boolean));
    const ctx: CheckContext = { product, repo, clone, bare, sha: head, mainSha: at.mainSha, landingId: null, sessionId: null, trigger: "schedule", shell: await checkShell(), evictsNoDo: true };
    return await readAndJudge(ctx, at.file, check, { ask, diffCases, signal });
  } finally {
    await removeTree(clone);
  }
}
