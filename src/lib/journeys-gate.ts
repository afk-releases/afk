import type { Journey } from "./domain/journeys";
import { journeyChanges, type JourneyReason } from "./journey-changes";
import { isDeclaredTest } from "./journey-test";
import { JOURNEYS_PATH, type JourneyDeclaration } from "./journeys-spec";
import { checkLabel } from "./check-column";
import { parseTestReport, ReportError, type ReportedTest, type TestReport } from "./test-report";
import type { JourneyResult } from "./domain/journeys";
export type { JourneyResult } from "./domain/journeys";

/**
 * Journeys at landing (AFK-1852, P5 of AFK-1826's plan): what a landing's
 * checks said of each journey's test, and the rule that a branch can't drop
 * a complete journey. Pure: the lander reads main's and the branch's
 * `.afk/journeys.yaml`, the journeys' states and its checks' reports, and
 * these say what they come to.
 *
 * - **Main's mapping gates,** as main's `.afk/checks.yaml` does: a journey's
 *   test is the one main's declaration names, and its result is read from
 *   the report of the check its `fast:` names. Only an entry the branch adds
 *   is read by the branch's copy (`resultsMapping`).
 * - **A complete journey can't be dropped.** A branch that removes its entry
 *   or points it at another test is refused before any check runs; one whose
 *   run reports its test skipped, or doesn't report it at all, is refused
 *   after. A report that can't be read holds too: a gate that can't read its
 *   evidence fails closed. A retired journey is passed over, and one still
 *   being built may be switched off.
 * - **Switched off is read from the run, never the source,** so `fixme`,
 *   `skip` and `XCTSkip` are all seen alike, and afk reads none of a
 *   product's code (decision 5).
 */

/** What the gate reads of a journey's declaration in `.afk/journeys.yaml`. */
export type DeclaredJourney = Pick<JourneyDeclaration, "ref" | "test" | "fast">;

/** What the gate reads of a journey's record. */
export type JourneyAt = Pick<Journey, "ref" | "title" | "state">;

export const JOURNEY_RESULTS: readonly JourneyResult[] = ["passed", "failed", "flaky", "skipped", "absent", "unread"];

export interface JourneyRunResult {
  ref: string;
  check: string;
  result: JourneyResult;
  /** Why it is `unread`, in fixed words; null otherwise. */
  why: string | null;
  /** Its test's named steps in this run (AFK-3504), where its report carries them and the test ran. */
  steps?: string[];
}

/** What the gate reads of a check's outcome. */
export interface CheckRead {
  name: string;
  /** Which of its check's shards it is (AFK-4129), where the check ran as shards. */
  shard?: { index: number; count: number } | null;
  state: string;
  report?: { text: string } | { missing: string };
}

const guarded = (j: JourneyAt | undefined) => j?.state === "complete";

const label = (j: JourneyAt) => `${j.ref} (${j.title})`;

const sameTest = (a: DeclaredJourney["test"], b: DeclaredJourney["test"]) => a.file === b.file && a.name === b.name;

/**
 * The complete journeys a branch drops from `.afk/journeys.yaml`, before any
 * check runs: each one's entry removed, or pointed at another test. `branch`
 * is null where the branch removes the file.
 */
export function droppedJourneys(main: DeclaredJourney[], branch: DeclaredJourney[] | null, journeys: JourneyAt[]): string[] {
  const byRef = new Map(journeys.map((j) => [j.ref, j]));
  const ours = new Map((branch ?? []).map((d) => [d.ref, d]));
  const out: string[] = [];
  for (const d of main) {
    const j = byRef.get(d.ref);
    if (!j || !guarded(j)) continue;
    const now = ours.get(d.ref);
    if (!now) out.push(`${label(j)} is complete, and this change removes its entry from .afk/journeys.yaml`);
    else if (!sameTest(d.test, now.test)) out.push(`${label(j)} is complete, and this change points it from ${d.test.file} › ${d.test.name} at ${now.test.file} › ${now.test.name}`);
  }
  return out;
}

/** Each complete journey whose test file or entry the change touches: the fast checks that must run on it, whatever their `paths:`. */
export function forcedChecks(main: DeclaredJourney[], branch: DeclaredJourney[] | null, journeys: JourneyAt[], changed: string[]): Set<string> {
  const byRef = new Map(journeys.map((j) => [j.ref, j]));
  const touched = new Set(touchedJourneys(main, branch, changed));
  const out = new Set<string>();
  for (const d of main) if (guarded(byRef.get(d.ref)) && touched.has(d.ref)) out.add(d.fast);
  return out;
}

/**
 * The refs of the journeys a change touches: those whose test file it
 * changes, and those whose entry in `.afk/journeys.yaml` it adds, changes or
 * removes (`journeyChanges`). `changed` is every path the change touches,
 * both sides of a rename.
 */
export function touchedJourneys(main: DeclaredJourney[], branch: DeclaredJourney[] | null, changed: string[]): string[] {
  return [...journeyChanges({ before: main, after: branch, paths: changed, named: [] }).keys()];
}

/** The tests of a report that are a declaration's, in every project they ran in. */
export function testsOf(report: TestReport, test: DeclaredJourney["test"]): ReportedTest[] {
  return report.tests.filter((t) => isDeclaredTest(t, test));
}

/** A test run in several projects is as its worst: any failure fails it, a flake is flaky, and it is skipped only where every run skipped it. */
function resultOf(tests: ReportedTest[]): JourneyResult {
  if (tests.length === 0) return "absent";
  if (tests.some((t) => t.state === "failed")) return "failed";
  if (tests.some((t) => t.state === "flaky")) return "flaky";
  if (tests.some((t) => t.state === "passed")) return "passed";
  return "skipped";
}

/**
 * Each declared journey's result at a landing, by main's mapping: read from
 * the report of its `fast:` check, where that check ran. One whose check
 * didn't run (skipped for its paths, or stopped) has no result. Each report
 * is parsed once. A sharded check's test is in one shard's report (AFK-4129),
 * so its tests are read across every shard that ran: a report that can't be
 * read makes the result unread only where no other shard's holds the test.
 */
export function journeyResults(main: DeclaredJourney[], outcomes: CheckRead[]): JourneyRunResult[] {
  const ran = new Map<string, CheckRead[]>();
  for (const o of outcomes.filter((o) => o.state === "passed" || o.state === "failed" || o.state === "timed_out")) ran.set(o.name, [...(ran.get(o.name) ?? []), o]);
  const parsed = new Map<CheckRead, TestReport | string>();
  const reportOf = (o: CheckRead): TestReport | string => {
    const had = parsed.get(o);
    if (had !== undefined) return had;
    let r: TestReport | string;
    if (!o.report) r = `${o.name} declares no report:`;
    else if ("missing" in o.report) r = `${checkLabel(o)}'s report wasn't read: ${o.report.missing}`;
    else {
      try {
        r = parseTestReport(o.report.text);
      } catch (e) {
        // Only the parser's fixed words: anything else might quote what the branch's code wrote.
        r = `${checkLabel(o)}'s report doesn't parse, as ${e instanceof ReportError ? e.message : "it couldn't be read"}`;
      }
    }
    parsed.set(o, r);
    return r;
  };
  const out: JourneyRunResult[] = [];
  for (const d of main) {
    const shards = ran.get(d.fast);
    if (!shards) continue;
    const reports = shards.map(reportOf);
    const read = reports.filter((r): r is TestReport => typeof r !== "string");
    const tests = read.flatMap((r) => testsOf(r, d.test));
    const unread = reports.find((r): r is string => typeof r === "string");
    if (unread && tests.length === 0) out.push({ ref: d.ref, check: d.fast, result: "unread", why: unread });
    else {
      const steps = stepsOf(tests);
      out.push({ ref: d.ref, check: d.fast, result: resultOf(tests), why: null, ...(steps ? { steps } : {}) });
    }
  }
  return out;
}

/** A journey's steps from its tests in every project they ran in: the first that ran and named some, a pass before a failure. */
function stepsOf(tests: ReportedTest[]): string[] | null {
  const ran = tests.filter((t) => t.steps?.length);
  return (ran.find((t) => t.state !== "failed") ?? ran[0])?.steps ?? null;
}

/**
 * The open fix todo that took the sighting of a journey's test, where it
 * passed only on a retry (AFK-3504): the flaky tests a landing's reports
 * recorded (`recordReports`), matched to its declaration as its result is.
 */
export function fixTodoOf(test: DeclaredJourney["test"], flaky: readonly { file: string | null; name: string; todo: string }[]): string | null {
  return flaky.find((f) => isDeclaredTest(f, test))?.todo ?? null;
}

/**
 * The declarations a landing's results are read by: main's, which gate, and
 * each entry the branch adds, whose result is recorded under the branch's
 * copy, since that is main's once the landing lands. A new journey's test
 * can't be guarded yet, as no new journey is complete, so it can complete
 * on the very landing that declares it.
 */
export function resultsMapping(main: DeclaredJourney[], branch: DeclaredJourney[] | null): DeclaredJourney[] {
  const onMain = new Set(main.map((d) => d.ref));
  return [...main, ...(branch ?? []).filter((d) => !onMain.has(d.ref))];
}

/** The complete journeys a landing's run switched off, or couldn't show switched on: each fails it, naming the journey. */
export function switchedOff(results: JourneyRunResult[], journeys: JourneyAt[]): string[] {
  const byRef = new Map(journeys.map((j) => [j.ref, j]));
  const out: string[] = [];
  for (const r of results) {
    const j = byRef.get(r.ref);
    if (!j || !guarded(j)) continue;
    if (r.result === "skipped") out.push(`${label(j)} is complete, and ${r.check} reports its test skipped: only a journey not yet complete may be switched off`);
    else if (r.result === "absent") out.push(`${label(j)} is complete, and ${r.check}'s report has no such test`);
    else if (r.result === "unread") out.push(`${label(j)} is complete, and its result can't be read: ${r.why}`);
  }
  return out;
}

/** The journeys still being built whose test passed, plainly or on a retry, at a landing that lands: each is complete from then on. */
export function nowComplete(results: JourneyRunResult[], journeys: JourneyAt[]): string[] {
  const byRef = new Map(journeys.map((j) => [j.ref, j]));
  return results.filter((r) => byRef.get(r.ref)?.state === "being_built" && (r.result === "passed" || r.result === "flaky")).map((r) => r.ref);
}

/**
 * The journeys still being built that the landing todo's own Accept covers
 * (AFK-9584): each its criteria name whose recording, run to the end at a
 * head of the branch, a person accepted, and which the landed commit
 * declares. A scheduled fast check gives a landing no result, so this is how
 * such a journey completes. A let-through is no Accept, as its recording
 * failed, so it completes nothing.
 */
export function acceptedComplete(owed: { kind: string; ref: string; state: string }[], declared: DeclaredJourney[], journeys: JourneyAt[]): string[] {
  const byRef = new Map(journeys.map((j) => [j.ref, j]));
  const onLanded = new Set(declared.map((d) => d.ref));
  return owed.filter((o) => o.kind === "journey" && o.state === "accepted" && onLanded.has(o.ref) && byRef.get(o.ref)?.state === "being_built").map((o) => o.ref);
}

/** The journeys whose test failed at a landing (AFK-1858), each as its ref and title where its record is known: what a failed landing names beside its checks. */
export function failedJourneys(results: JourneyRunResult[], journeys: JourneyAt[]): string[] {
  const byRef = new Map(journeys.map((j) => [j.ref, j]));
  return [...new Set(results.filter((r) => r.result === "failed").map((r) => r.ref))].map((ref) => {
    const j = byRef.get(ref);
    return j ? label(j) : ref;
  });
}

/** Why a landing fails on its journeys, in one line. */
export function journeysRefusal(lines: string[]): string {
  return `a complete journey can't be dropped by a branch: ${lines.join("; ")}. Nothing landed. Put the journey's entry and test back as main has them, or have a person retire it on its page first, then push again and call land.`;
}

/** One journey a change touches, as a Verify's brief shows it. */
export interface TouchedJourney {
  ref: string;
  title: string;
  state: string;
  /** What the change does to it: its entry added, changed or removed, its test file changed, or named on its todo's `Journey:` line. */
  change: string[];
  /** Its newest result on main, or null where none is recorded. */
  onMain: { result: JourneyResult; sha: string; at: string } | null;
}

/** A reason in the words the Verify brief gives it: what the change does. */
function changeLine(r: JourneyReason): string {
  switch (r.kind) {
    case "entry":
      return r.how === "added"
        ? `adds its entry to ${JOURNEYS_PATH}`
        : r.how === "removed"
          ? `removes its entry from ${JOURNEYS_PATH}`
          : `changes its entry in ${JOURNEYS_PATH}${r.fields.length ? ` (${r.fields.join(", ")})` : ""}`;
    case "test":
      return `changes its test file, ${r.file}`;
    case "named":
      return "named on its todo's Journey: line";
    default:
      return r.kind;
  }
}

/**
 * What the change does to each journey it touches, as `journeyChanges`
 * reads it, said: its entry, its test file, or its todo naming it on its
 * `Journey:` line, which is said only of a journey the change touches no
 * other way.
 */
export function changesOf(main: DeclaredJourney[], branch: DeclaredJourney[] | null, changed: string[], named: { todo: string; refs: string[] } | null): Map<string, string[]> {
  const reasons = journeyChanges({ before: main, after: branch, paths: changed, named: named ? [named] : [] });
  const out = new Map<string, string[]>();
  for (const [ref, rs] of reasons) {
    const own = rs.filter((r) => r.kind !== "named");
    out.set(ref, (own.length > 0 ? own : rs).map(changeLine));
  }
  return out;
}

/**
 * The Verify brief's journeys row (AFK-1852): each journey the change
 * touches, where it stands, its last result on main and what the change does
 * to it, or one line saying it touches none. The titles and test names are
 * the filers' and the branch's words, so they are JSON-quoted.
 */
export function journeysRow(touched: TouchedJourney[] | string): string {
  if (typeof touched === "string") return `- Journeys this change touches couldn't be worked out: ${touched}. Read its diff of .afk/journeys.yaml and of any journey's test yourself.`;
  if (touched.length === 0) return "- Journeys: this change touches none — no journey's test file or entry in .afk/journeys.yaml, and its todo's Journey: line names no journey.";
  const each = touched.map((t) => {
    const main = t.onMain ? `last on main ${t.onMain.result} at ${t.onMain.sha.slice(0, 7)} (${t.onMain.at.slice(0, 10)})` : "no result on main yet";
    return `${t.ref} ${JSON.stringify(t.title)}, ${t.state.replace("_", " ")}, ${main}: this change ${JSON.stringify(t.change.join("; "))}`;
  });
  return `- Journeys this change touches (AFK-1852), read against main's .afk/journeys.yaml, which gates its landing: ${each.join(". ")}. A complete journey can't be dropped by a branch: the lander fails a change that removes its entry, points it at another test, or switches its test off, unless a person retired it. Weigh any change to a journey's test or entry against what the todo set out to do.`;
}
