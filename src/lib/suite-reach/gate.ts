import path from "node:path";
import { CHECKS_PATH, parseChecks } from "../checks";
import { log } from "../log";
import { run } from "../run-command";
import { testsChecks } from "../test-times";
import { workerAnswer } from "../worker-answer";
import { suiteReachRefusal, unexplainedImports, wideningLine, type Widening } from "./words";

/**
 * The suite reach gate before a change Verify's round (AFK-14849), which
 * holds the Verification standard's rule 6.11: where a check of main's
 * `.afk/checks.yaml` declares `tests:` and has a whole run with its files
 * timed, each run-time import the branch adds to a module whose change
 * reaches more than half that run's time is read for the imported module's
 * reach at the merge base and at the head, and one that takes it from half
 * or less to more refuses the ask unless a commit message explains it. The
 * server reads main's checks file, the run's file times and the branch's
 * messages; the worker (`worker.mts`) reads both commits' graphs with git
 * and `reach.mjs`, off the server's thread. It fails open, as the other
 * model-free gates do: a reading that fails or outlasts its bound opens the
 * round with a notice, and so does one with no timed run where the branch
 * adds a run-time import it can't weigh.
 */

/**
 * How long the reading runs, git included, before the round opens without
 * it: it protects the Do's `wait_for` call, which holds for every gate, and
 * runs beside the doc anchors check, whose bound it shares. On 23 Dec 2026,
 * in a Do's pod (x86_64, 2 CPUs), afk's graph at one commit (5,358 modules,
 * 63 MB of text) read in 1.8 s and its reach in 0.6 s, so both commits of a
 * branch take a few seconds and a minute leaves a loaded server room.
 */
export const SUITE_REACH_BOUND_MS = 60_000;

/**
 * The worker's heap, old generation and young, which with the worker's own
 * isolate bounds what an ask adds to the hub's process (8Gi a container in
 * Dev Squad's hub values, its leader at about 1.6 GiB): `read.ts` streams git's
 * output, so the process outside the heap holds one blob and a chunk of it,
 * and keeps each blob's imports, never its text. On 23 Dec 2026 afk's
 * reading over AFK-14771's branch (19e69adc2, 48 paths, 5,357 modules at
 * the head) ran out at a 24 MB old generation and answered at 32 MB, and at
 * 64 MB with a young generation of 8 MB the process's RSS rose 87 to 90 MB
 * at its peak over its start, over that branch, AFK-11878's and this one.
 * A reading past the caps, a tree about twice afk's, ends the worker, which
 * opens the round with a notice.
 */
export const SUITE_REACH_HEAP_MB = 64;

/** The worker's young generation: see {@link SUITE_REACH_HEAP_MB}. */
export const SUITE_REACH_YOUNG_MB = 8;

/**
 * How long one git child may run, inside the worker or on the server,
 * before it is killed: the bound's terminate ends the worker but no child
 * it started, so a child hung on a locked or broken repo would outlive the
 * ask without this. Half the bound leaves any real read room.
 */
const GIT_READ_MS = SUITE_REACH_BOUND_MS / 2;

/** A check's file times from its newest whole run, and words naming that run. */
export interface SuiteTimes {
  run: string;
  times: [string, number][];
}

/** The newest whole run's file times of a check of the repo, by its name: from the store, handed in. */
export type SuiteTimesOf = (check: string) => Promise<SuiteTimes | null>;

/** A change as the gate reads it: the bare repo `git`, its main `main`, and the change from `base` (the merge base with main) to `head`. */
export interface ReachChange {
  git: string;
  main: string;
  base: string;
  head: string;
}

/** The worker's module, in the tree the server runs from. */
export function suiteReachWorker(cwd = process.cwd()): string {
  return path.join(/*turbopackIgnore: true*/ cwd, "src", "lib", "suite-reach", "worker.mts");
}

/** What the worker answers: the imports that widen, how many it read, and how many run-time imports of a module the base holds the branch adds. */
interface WorkerAnswer {
  widening: Widening[];
  read: number;
  added: number;
}

/**
 * The gate over `at`: a refusal, a notice, or nothing where main declares
 * no `tests:` or no import the branch adds widens a module. `bound` and
 * `worker` are a test's stand-ins.
 */
export async function suiteReachBefore(at: ReachChange, timesOf: SuiteTimesOf, { bound = SUITE_REACH_BOUND_MS, worker = suiteReachWorker() } = {}): Promise<{ refused: string } | { notice?: string }> {
  const started = Date.now();
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const past = new Promise<"bound">((resolve) => {
    timer = setTimeout(() => resolve("bound"), bound);
  });
  const read = readChange(at, timesOf, worker, stop.signal).catch((e: unknown) => ({ failed: e instanceof Error ? e.message : String(e) }));
  const out = await Promise.race([read, past]).finally(() => clearTimeout(timer));
  if (out === "bound") {
    stop.abort();
    return { notice: `afk's suite reach reading gave no answer within ${bound / 1000} s, so this round opened unread. ${GIVE_REACH}` };
  }
  if (out !== null && "answer" in out) log.info("suite-reach", `${at.head.slice(0, 7)}: read ${out.answer.read} of ${out.answer.added} added import${out.answer.added === 1 ? "" : "s"} in ${Date.now() - started} ms, ${out.answer.widening.length} widening`);
  return saidOf(out);
}

/** What the Do gives its Verify where the reading couldn't. */
const GIVE_REACH = "Give your Verify the reach at the merge base and the head of each module your branch adds a run-time import of (rule 6.11).";

/** What a reading that answered says before the round: a refusal, a notice, or nothing. */
function saidOf(out: Awaited<ReturnType<typeof readChange>> | { failed: string }): { refused: string } | { notice?: string } {
  if (out === null) return {};
  if ("untimed" in out) return out.added === 0 ? {} : { notice: `afk's suite reach reading couldn't weigh the ${out.added === 1 ? "run-time import" : `${out.added} run-time imports`} your branch adds, since ${out.untimed}. This round opened unread. ${GIVE_REACH}` };
  if ("failed" in out) return { notice: `afk's suite reach reading couldn't run: ${out.failed.slice(0, 500)}. This round opened unread. ${GIVE_REACH}` };
  const left = unexplainedImports(out.answer.widening, out.messages);
  if (left.length > 0) return { refused: suiteReachRefusal(left, out.run) };
  return out.answer.widening.length === 0 ? {} : { notice: explainedNotice(out.answer.widening) };
}

/** The imports a commit message explains, named for the Do to hand its Verify, which judges each. */
function explainedNotice(widening: readonly Widening[]): string {
  return `afk's suite reach reading found imports your branch adds that take a module past half the suite's time, each explained in a commit message, which your Verify judges against rule 6.11:\n${widening.map((w) => `- ${wideningLine(w)}.`).join("\n")}`;
}

/** What the reading needs from main and the store, then the worker's answer; null where main declares no `tests:`. */
async function readChange(at: ReachChange, timesOf: SuiteTimesOf, worker: string, signal: AbortSignal): Promise<{ answer: WorkerAnswer; messages: string[]; run: string } | { untimed: string; added: number } | { failed: string } | null> {
  const { git, main, base, head } = at;
  const checks = await run("git", ["show", `${main}:${CHECKS_PATH}`], git, undefined, GIT_READ_MS);
  const check = checks.ok ? testsChecks(parseChecks(checks.stdout))[0] : undefined;
  if (!check) return null;
  const times = await timesOf(check.name);
  const timed = times !== null && times.times.length > 0;
  // With no times the graphs are still read, so a branch that adds no run-time import hears nothing.
  const answer = await answered(worker, { git, base, head, times: timed ? times.times : [], timeoutMs: GIT_READ_MS }, signal);
  if (!timed) return { untimed: `\`${check.name}\`, the check main's ${CHECKS_PATH} declares \`tests:\` on, has no whole run with its files timed`, added: answer.added };
  const said = await run("git", ["log", "-z", "--format=%B", `${base}..${head}`], git, undefined, GIT_READ_MS);
  if (!said.ok) return { failed: `the branch's commit messages couldn't be read: ${said.stderr.slice(0, 300)}` };
  return { answer, messages: said.stdout.split("\0").filter(Boolean), run: times.run };
}

/** The worker's answer, ended exactly once: at its answer, its error or exit, or at `signal`. */
function answered(module: string, data: { git: string; base: string; head: string; times: [string, number][]; timeoutMs: number }, signal: AbortSignal): Promise<WorkerAnswer> {
  return workerAnswer(module, {
    data,
    heapMb: SUITE_REACH_HEAP_MB,
    youngMb: SUITE_REACH_YOUNG_MB,
    signal,
    read: (m) => {
      const { widening, read, added, failed } = m as Partial<WorkerAnswer> & { failed?: string };
      if (!widening) throw new Error(failed ?? "the worker answered nothing");
      return { widening, read: read ?? 0, added: added ?? 0 };
    },
  });
}
