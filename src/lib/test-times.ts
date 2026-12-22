import { names, passageNames, REFUSED_LINES } from "./code-health/record";
import type { Check, CheckTests, ChecksFile } from "./checks";
import type { Product, ProductRepo } from "./domain/products";
import { pathMatcher } from "./path-match";

/**
 * The test-time run before a Verify round (AFK-11679): the test files a
 * branch changes or adds, run at its head by the `tests:` its check declares,
 * in a pod of their own, and each test new to the branch that runs past
 * {@link TEST_TIME_BOUND_MS} named with its time. The round is refused for
 * one no commit message explains, as the code-health reading's limits are
 * explained (Verification standard rule 7.5), and one a message explains goes
 * to the Verify, which judges it.
 */

/**
 * How long one test may run before the run names it. It protects Q11's
 * target for `suite`, 7 minutes at the median, which read 439.5 s from 28
 * to 29 Nov 2026 as new tests waited out production's intervals in real
 * time. Sized from afk's own app suite at main f2463db (29 Nov 2026), its
 * command run with `--maxWorkers=2` in a Do's pod (x86_64, 2 CPUs), whose
 * memory peaked at 6.6 GB with the session beside it: 23,246 tests passed
 * at a median of 7 ms, and 300 of them (1.3%) ran past this bound, 594 s of
 * the 1,967 s every test ran, most of them the lander's git work and tests
 * that waited out a poll or a retry in real time. The suite's own pod runs
 * ten workers on eleven CPUs, so a test there reads slower, never faster.
 */
export const TEST_TIME_BOUND_MS = 1_000;

/** The name a branch's test-time runs are recorded under. */
export const TEST_TIMES_CHECK = "test-times";

/** The bound's short name, which a commit message names to explain a test past it. */
export const TEST_TIME_NAME = "test time";

/** The variable a `tests:` run reads its files from. */
export const TEST_FILES_ENV = "AFK_TEST_FILES";

/**
 * A path the run passes in `$AFK_TEST_FILES`: none reads as an option, and
 * none needs quoting in a shell. A bracket, as a Next.js route segment's
 * `[id]` has, goes through {@link globLiteral} (AFK-12426).
 */
export const SAFE_TEST_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./@+[\]-]*$/;

/**
 * A path as `$AFK_TEST_FILES` carries it: each bracket a class matching only
 * itself (`[` as `[[]`, `]` as `[]]`), so the shell's expansion of the
 * unquoted variable gives back the path itself, where `[id]` alone is a class
 * that matches a sibling named `i` or `d` (AFK-12426).
 */
export function globLiteral(path: string): string {
  return path.replace(/[[\]]/g, (c) => `[${c}]`);
}

/** The checks of a file that declare `tests:`, in its order. */
export function testsChecks(file: ChecksFile): (Check & { tests: CheckTests })[] {
  return file.checks.filter((c): c is Check & { tests: CheckTests } => c.tests !== undefined && c.where === "image" && c.report !== null);
}

/** Of the paths a branch changes or adds, those a check's `tests:` runs, and those its files match that the run can't pass. */
export function testFilesOf(tests: Pick<CheckTests, "files">, paths: readonly string[]): { files: string[]; unsafe: string[] } {
  const match = pathMatcher(tests.files);
  const matched = paths.filter(match);
  return { files: matched.filter((p) => SAFE_TEST_PATH.test(p)), unsafe: matched.filter((p) => !SAFE_TEST_PATH.test(p)) };
}

/** The check a `tests:` run is: the check itself, its command, size and bound swapped for its `tests:`, given the files, and nothing it needs, keeps or hands back. */
export function testsRunCheck(check: Check & { tests: CheckTests }, files: readonly string[]): Check {
  const { tests } = check;
  return {
    ...check,
    run: tests.run,
    env: { ...check.env, [TEST_FILES_ENV]: files.map(globLiteral).join(" ") },
    timeoutMs: tests.timeoutMs,
    memoryBytes: tests.memoryBytes,
    cpuMillis: tests.cpuMillis,
    needs: [],
    keep: [],
    key: null,
    shards: null,
    pod: null,
    paths: null,
    handsBack: null,
    readings: null,
    on: "schedule",
  };
}

/** One test of a `tests:` run's report, as the run reads it. */
export interface TimedTest {
  file: string;
  /** Its own title, as the report gives it. */
  title: string;
  /** Its describe blocks and title, joined by ` › `. */
  name: string;
  ms: number;
  state: "passed" | "failed" | "flaky" | "skipped";
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

/**
 * Each test a vitest or Jest json report times, its file relative to `root`
 * (the checkout as the pod sees it); null where the text is no such report.
 * A test that failed and passed on its retry is flaky.
 */
export function timedTests(text: string, root = "/work"): TimedTest[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(doc) || !Array.isArray(doc.testResults)) return null;
  return doc.testResults.flatMap((f) => (isRecord(f) && typeof f.name === "string" ? testsOfFile(f.name.startsWith(`${root}/`) ? f.name.slice(root.length + 1) : f.name, arr(f.assertionResults)) : []));
}

/** One file's tests of a json report, each a passed, failed, flaky or skipped test with its time. */
function testsOfFile(file: string, results: unknown[]): TimedTest[] {
  return results.flatMap((a) => (isRecord(a) && typeof a.title === "string" ? [timedTest(file, a.title, a)] : []));
}

/** One test of a json report: a pass after a retry is flaky. */
function timedTest(file: string, title: string, a: Record<string, unknown>): TimedTest {
  const retried = arr(a.retryReasons).length > 0 || arr(a.failureMessages).length > 0;
  const passed = retried ? "flaky" : "passed";
  const state = a.status === "passed" ? passed : a.status === "failed" ? "failed" : "skipped";
  const name = [...arr(a.ancestorTitles).map(String), title].join(" › ");
  return { file, title, name, ms: typeof a.duration === "number" ? Math.round(a.duration) : 0, state };
}

/** A listed file the branch changes: its path at the merge base, as its row names it, and at the head. */
export interface ListedFile {
  path: string;
  headPath: string;
}

/** One end of a listed file: its time and its count of tests. */
export interface ListedEnd {
  ms: number;
  tests: number;
}

/** A listed file's two ends, or why it went unjudged. */
export interface ListedTime extends ListedFile {
  base: ListedEnd | null;
  head: ListedEnd | null;
  /** Why the run judges nothing of it, where it doesn't. */
  unjudged: string | null;
}

/** What a branch's test-time run found, read against its merge base. */
export interface TestTimes {
  /** Each passing test past the bound whose title the base's copy of its file doesn't hold. */
  slow: TimedTest[];
  /** Each test past the bound that failed and then passed on its retry: named flaky, not slow. */
  flaky: TimedTest[];
  /** Each listed file the report didn't time: one outside the check's project, or one that won't load. */
  untimed: string[];
  /** Each changed test file whose path the run couldn't pass. */
  unsafe: string[];
  /** Each listed file the branch changes, timed at both ends (AFK-14731). */
  listed: ListedTime[];
}

/** What a branch's run came to: its findings and the branch's commit messages, why it couldn't run, or null where it had nothing to run. */
export type TestTimesRun = (TestTimes & { messages: string[] }) | { failed: string } | null;

/** A branch's test-time run, stopped by `signal`, timing `listed` at both ends too: `testTimesOfBranch` in test-times-run.ts, handed to `askVerify` from above. */
export type TestTimesScan = (product: Product, repo: ProductRepo, head: string, run: { signal: AbortSignal; listed: readonly ListedFile[] }) => Promise<TestTimesRun>;

/** A title as a message or a file is searched for it: each run of whitespace one space. */
const spaced = (text: string) => text.replace(/\s+/g, " ");

/**
 * Judge a run's tests against the base (AFK-11679): only the files it
 * listed, and a test past the bound is new where its title isn't in the
 * text of its file's copy at the base (`baseText`, that of the path it was
 * renamed from where it was), or where the base had no such file.
 */
export function judgeTimes(tests: readonly TimedTest[], listed: readonly string[], baseText: (file: string) => string | null, bound = TEST_TIME_BOUND_MS): Omit<TestTimes, "unsafe" | "listed"> {
  const mine = tests.filter((t) => listed.includes(t.file));
  const held = (t: TimedTest) => {
    const text = baseText(t.file);
    return text !== null && spaced(text).includes(spaced(t.title));
  };
  const past = mine.filter((t) => t.ms > bound);
  return {
    slow: past.filter((t) => t.state === "passed" && !held(t)),
    flaky: past.filter((t) => t.state === "flaky"),
    untimed: listed.filter((f) => !mine.some((t) => t.file === f)),
  };
}

/** Whether a commit message explains a slow test: one paragraph or list item names the test file's path, the test's own title and "test time", as a function past a Code health limit is explained. */
export function explainsTest(message: string, test: Pick<TimedTest, "file" | "title">): boolean {
  const title = spaced(test.title).trim();
  return passageNames(message, (p) => names(p, test.file) && p.includes(title), [TEST_TIME_NAME]);
}

/** The slow tests no message among `messages` explains. */
export function unexplainedTests(slow: readonly TimedTest[], messages: readonly string[]): TimedTest[] {
  return slow.filter((t) => !messages.some((m) => explainsTest(m, t)));
}

/** A test as the run names it: its file, its full name as the report gives it, and its time. */
export function testLine(t: TimedTest, bound = TEST_TIME_BOUND_MS): string {
  return `\`${t.file}\` ${JSON.stringify(t.name)}: ${seconds(t.ms)} (bound ${seconds(bound)})`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;

/**
 * The most tests a refusal lists before saying how many more: the refusal
 * reaches the Do as wait_for's answer, so the cap keeps that answer short
 * enough to read whole, at the code-health refusal's cap (`REFUSED_LINES`),
 * which a Do reads in the same place and the same form, a line a finding.
 */
export const REFUSED_TESTS = REFUSED_LINES;

/** Why a Verify ask is refused before its round for a slow new test no commit message explains. */
export function slowTestsRefusal(left: readonly TimedTest[], bound = TEST_TIME_BOUND_MS): string {
  const lines = left.slice(0, REFUSED_TESTS).map((t) => testLine(t, bound));
  if (left.length > REFUSED_TESTS) lines.push(`and ${(left.length - REFUSED_TESTS).toLocaleString("en-GB")} more`);
  return [
    `afk's test-time run found ${left.length === 1 ? "1 test" : `${left.length.toLocaleString("en-GB")} tests`} this branch adds that ${left.length === 1 ? "runs" : "run"} past ${seconds(bound)}, with no commit body explaining ${left.length === 1 ? "it" : "them"}. No Verify was asked for. Make each test set the intervals it waits on, or, where its time is inherent (an edge's own test, rule 5.3), name it in a commit body with why, for your Verify to judge: the test file's path, the test's own title and "test time", all in one paragraph or list item. Push again and ask for your Verify again. The run timed:`,
    ...lines,
  ].join("\n");
}

/** What the run says beside a round it opened: what it couldn't judge, or nothing. */
export function testTimesNotes(t: Pick<TestTimes, "flaky" | "untimed" | "unsafe">, bound = TEST_TIME_BOUND_MS): string | undefined {
  const said = [
    t.flaky.length ? `named flaky rather than slow, as each failed and then passed on its retry: ${t.flaky.map((x) => testLine(x, bound)).join("; ")}` : null,
    t.untimed.length ? `didn't time ${t.untimed.map((f) => `\`${f}\``).join(", ")}, which its report holds no test of (a file outside the check's project, or one that won't load)` : null,
    t.unsafe.length ? `couldn't pass ${t.unsafe.map((f) => JSON.stringify(f)).join(", ")}, whose path holds a character it passes none with` : null,
  ].filter((s): s is string => s !== null);
  return said.length ? `afk's test-time run over your branch ${said.join("; and ")}.` : undefined;
}

/** What a Verify's brief reads of the run: each slow new test with whether a message explains it, for it to judge. */
export function testTimesWords(slow: readonly TimedTest[], messages: readonly string[], bound = TEST_TIME_BOUND_MS): string {
  if (slow.length === 0) return `no test this branch adds runs past ${seconds(bound)}`;
  return [
    `${slow.length === 1 ? "1 test" : `${slow.length.toLocaleString("en-GB")} tests`} this branch adds ${slow.length === 1 ? "runs" : "run"} past ${seconds(bound)}, each explained in a commit body for you to judge:`,
    ...slow.map((t) => `${testLine(t, bound)}${messages.some((m) => explainsTest(m, t)) ? "" : ", unexplained"}`),
  ].join("\n");
}
