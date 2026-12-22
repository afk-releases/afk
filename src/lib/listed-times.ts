import { names, passageNames, REFUSED_LINES } from "./code-health/record";
import type { Check, CheckTests } from "./checks";
import { parseTestReport, ReportError, type TestReport } from "./test-report";
import { globLiteral, TEST_FILES_ENV, TEST_TIME_NAME, type ListedEnd, type ListedFile, type ListedTime } from "./test-times";

/**
 * A Test shape listed file's time at both ends (AFK-14731, the Verification
 * standard's rule 5.7): each listed file a branch changes is run by the
 * test-time run at its head, as every changed test file is, and again at the
 * merge base in the same pod, by the check's own `tests:` command. A file
 * whose time at the head is more than a fifth and more than a second past
 * its base's time a test times its count of tests at the head refuses the
 * ask, unless a commit message explains it, as a slow new test is
 * explained; tests the branch adds at the file's own time a test are the
 * change's own work, never a rise.
 */

/** What `wait_for`'s description and the briefing's Landing lines say a Verify ask refuses on a listed file's time, after `CALLS_RISE`. */
export const LISTED_RISE = `and, where a check of main's .afk/checks.yaml declares \`tests:\`, one that makes such a file's time in that run more than a fifth and more than a second past its time a test at the merge base times its count of tests, unless one paragraph or list item of a commit message names the file's whole path and "${TEST_TIME_NAME}"`;

/** Where the pod copies the merge base's tree to run it, outside /work, so the head's run never meets it. */
export const LISTED_BASE_ROOT = "/tmp/afk-base";

/** The share of the expected time past which a listed file is dearer: a fifth. */
export const LISTED_RISE_SHARE = 0.2;

/** The time past the expected beyond which a listed file is dearer, as the share's floor: a second. */
export const LISTED_RISE_FLOOR_MS = 1_000;

/** The variables the pod's command reads beside `$AFK_TEST_FILES`: the check's own command, its report, the base's tree and the base's files. */
export const LISTED_ENV = { run: "AFK_TESTS_RUN", report: "AFK_TESTS_REPORT", tree: "AFK_BASE_TREE", root: "AFK_BASE_ROOT", files: "AFK_BASE_TEST_FILES" } as const;

/**
 * The pod's command where a listed file is touched: the check's own `tests:`
 * command at the head first, its report left where it declares it; then,
 * where that report was written, the base's tree copied out of its read-only
 * mount to {@link LISTED_BASE_ROOT}, each top-level entry of the checkout
 * (/work, where it runs) the base lacks (setup's node_modules)
 * linked into it, bar the report's own directory, and the same command run
 * there over the listed files' base paths. The two reports are joined into
 * the declared one as `{"afkHead": …, "afkBase": …}`, the base `null` where
 * its run wrote none. It exits as the head's run did.
 */
export const LISTED_RUN = [
  `sh -c "$${LISTED_ENV.run}"; code=$?`,
  `r="$${LISTED_ENV.report}"; b="$${LISTED_ENV.root}"; top=\${r%%/*}`,
  `if [ -f "$r" ]; then`,
  `  if rm -rf "$b" && mkdir -p "$b" && cp -R "$${LISTED_ENV.tree}/." "$b/"; then`,
  `    for f in "$PWD"/* "$PWD"/.[!.]*; do n=\${f##*/}; if [ -e "$f" ] && [ "$n" != "$top" ] && [ ! -e "$b/$n" ]; then ln -s "$f" "$b/$n"; fi; done`,
  `    (cd "$b" && rm -f "$r" && ${TEST_FILES_ENV}="$${LISTED_ENV.files}" sh -c "$${LISTED_ENV.run}")`,
  `  fi`,
  `  { printf '{"afkHead":'; cat "$r"; printf ',"afkBase":'; if [ -f "$b/$r" ]; then cat "$b/$r"; else printf null; fi; printf '}'; } > "$r.both" && mv "$r.both" "$r"`,
  `fi`,
  `exit "$code"`,
].join("\n");

/**
 * The `tests:` run's check where listed files are touched: `run` is the
 * check as the test-time run gives it, its command swapped for
 * {@link LISTED_RUN}, and the base mounted at `/repos/<repo>` in place of
 * any mount of the repo itself the check declares, every other mount kept.
 */
export function listedRunCheck(run: Check, tests: CheckTests, at: { repo: string; base: string; files: readonly ListedFile[] }): Check {
  return {
    ...run,
    run: LISTED_RUN,
    env: { ...run.env, [LISTED_ENV.run]: tests.run, [LISTED_ENV.report]: run.report ?? "", [LISTED_ENV.tree]: `/repos/${at.repo}`, [LISTED_ENV.root]: LISTED_BASE_ROOT, [LISTED_ENV.files]: at.files.map((f) => globLiteral(f.path)).join(" ") },
    repos: [...run.repos.filter((m) => m.name !== at.repo), { name: at.repo, ref: at.base }],
  };
}

/** A joined report's two ends as texts, the base null where its run wrote none; a report that isn't joined is the head's alone. */
export function reportEnds(text: string): { head: string; base: string | null } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { head: text, base: null };
  }
  // An object, null excluded, that holds the head's end.
  if (!(doc instanceof Object) || !("afkHead" in doc)) return { head: text, base: null };
  const { afkHead, afkBase } = doc as { afkHead: unknown; afkBase?: unknown };
  return { head: JSON.stringify(afkHead), base: (afkBase ?? null) === null ? null : JSON.stringify(afkBase) };
}

/** A report's text read at `root`, or why it can't be. */
export function readEnd(text: string | null, root: string): TestReport | { why: string } {
  if (text === null) return { why: "the run at the merge base wrote no report" };
  try {
    return parseTestReport(text, root);
  } catch (e) {
    if (e instanceof ReportError) return { why: `its report at the merge base can't be read: ${e.message}` };
    throw e;
  }
}

/** One end of `file` in `report`: its time and its tests that ran, or why it can't be read a test at a time. */
function endOf(report: TestReport, file: string, at: string): ListedEnd | string {
  const tests = report.tests.filter((t) => t.file === file && t.state !== "skipped");
  if (tests.length === 0) return `it ran no test of it at the ${at}`;
  if (tests.some((t) => t.state !== "passed")) return `a test of it failed or was retried at the ${at}`;
  return { ms: report.files.find((f) => f.file === file)?.ms ?? 0, tests: tests.length };
}

/** Each listed file's two ends, read from the head's report and the base's, or why the base can't be read. */
export function listedTimes(files: readonly ListedFile[], head: TestReport, base: TestReport | { why: string }): ListedTime[] {
  return files.map((f) => {
    const h = endOf(head, f.headPath, "head");
    const b = "why" in base ? base.why : endOf(base, f.path, "merge base");
    const why = typeof b === "string" ? b : typeof h === "string" ? h : null;
    return { ...f, base: typeof b === "string" ? null : b, head: typeof h === "string" ? null : h, unjudged: why };
  });
}

/** The head's expected time: the base's time a test times the head's count of tests. */
export function expectedMs(t: ListedTime): number {
  return t.base && t.head ? (t.base.ms / t.base.tests) * t.head.tests : 0;
}

/** Whether a listed file is dearer at the head: past the expected by more than a fifth and more than a second. */
export function dearer(t: ListedTime): boolean {
  if (!t.base || !t.head) return false;
  const expected = expectedMs(t);
  return t.head.ms > expected * (1 + LISTED_RISE_SHARE) && t.head.ms - expected > LISTED_RISE_FLOOR_MS;
}

/** Whether a commit message explains a listed file made dearer: one paragraph or list item names its whole path at the head and "test time". */
export function explainsListed(message: string, t: Pick<ListedTime, "headPath">): boolean {
  return passageNames(message, (p) => names(p, t.headPath), [TEST_TIME_NAME]);
}

/** The listed files made dearer that no message among `messages` explains. */
export function unexplainedListed(listed: readonly ListedTime[], messages: readonly string[]): ListedTime[] {
  return listed.filter((t) => dearer(t) && !messages.some((m) => explainsListed(m, t)));
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

const endWords = (e: ListedEnd) => `${e.tests} test${e.tests === 1 ? "" : "s"} in ${seconds(e.ms)} (${seconds(e.ms / e.tests)} a test)`;

/** A listed file's figures as the run names them: both ends and the expected time, or why it went unjudged. */
export function listedFigures(t: ListedTime): string {
  if (!t.base || !t.head) return `unjudged, as ${t.unjudged}: take its time and count of tests at both ends by hand`;
  return `${endWords(t.base)} at the merge base and ${endWords(t.head)} at the head, against ${seconds(expectedMs(t))} expected at the base's time a test`;
}

/** The mark that opens each listed file's line in the run's recorded output, which the brief reads back beside the file's row. */
export const LISTED_MARK = "Listed file ";

/** A listed file's line in the run's recorded output. */
export function listedLine(t: ListedTime): string {
  return `${LISTED_MARK}\`${t.path}\`: ${listedFigures(t)}${dearer(t) ? ", dearer" : ""}`;
}

/** The listed files' lines of a recorded output, by path, and the rest of the output without them. */
export function listedLinesOf(output: string): { figures: Map<string, string>; rest: string } {
  const figures = new Map<string, string>();
  const rest: string[] = [];
  for (const line of output.split("\n")) {
    const m = line.startsWith(LISTED_MARK) ? /^`([^`]+)`: (.*)$/.exec(line.slice(LISTED_MARK.length)) : null;
    if (m) figures.set(m[1], m[2]);
    else rest.push(line);
  }
  return { figures, rest: rest.join("\n") };
}

/** Why a Verify ask is refused before its round for a listed file made dearer that no commit message explains. */
export function listedRefusal(left: readonly ListedTime[]): string {
  const lines = left.slice(0, REFUSED_LINES).map((t) => `- \`${t.headPath}\`: ${listedFigures(t)}.`);
  if (left.length > REFUSED_LINES) lines.push(`- and ${(left.length - REFUSED_LINES).toLocaleString("en-GB")} more`);
  return [
    `afk's test-time run found ${left.length === 1 ? "a file" : `${left.length} files`} the Test shape files list names made dearer by this branch, past its time a test at the merge base by more than a fifth and more than a second, which rule 5.7 sends back unless the change says why, and no commit message on the branch explains ${left.length === 1 ? "it" : "them"}. No Verify was asked for.`,
    ...lines,
    `Make each fixture no dearer than at the merge base, or, where the rise is the change's own work, say so in a commit message: one paragraph or list item naming the file's whole path and "${TEST_TIME_NAME}", with why, for your Verify to judge. Push again and ask for your Verify again.`,
  ].join("\n");
}

/** What the run says beside a round it opened of the listed files it couldn't judge, or nothing. */
export function listedNotes(listed: readonly ListedTime[]): string | undefined {
  const left = listed.filter((t) => t.unjudged);
  if (left.length === 0) return undefined;
  return `afk's test-time run couldn't judge ${left.map((t) => `\`${t.headPath}\` (${t.unjudged})`).join(", ")}, which the Test shape files list names: give your Verify each one's time and count of tests at the merge base and the head (rule 5.7).`;
}
