/**
 * A check's test report (AFK-3086): the per-test results a check's own runner
 * wrote, at the path its `report:` names, read by the lander after the check
 * ends. Three standard formats, told apart by their shape:
 *
 * - **Playwright's JSON reporter**: `suites`, each with `specs` and nested
 *   `suites`; a test's `status` is `expected`, `unexpected`, `flaky` or
 *   `skipped`, and Playwright itself says `flaky` for one that failed and then
 *   passed on a retry.
 * - **JUnit XML**: `<testcase>`s inside `<testsuite>`s. A `<failure>` or
 *   `<error>` is a failed test, `<skipped>` a skipped one. A passing testcase
 *   that carries Maven Surefire's `<flakyFailure>` or `<flakyError>` failed
 *   first and passed on a rerun; `<rerunFailure>` and `<rerunError>` are
 *   reruns of a test that failed every time.
 * - **Jest-format JSON**, which vitest's `json` reporter and Jest both write:
 *   `testResults`, each a file with `assertionResults`. A passed test that
 *   still carries `failureMessages` (vitest keeps a retried attempt's error)
 *   or Jest's `retryReasons` passed on a retry.
 *
 * vitest's own JUnit reporter writes `<failure>` only where the last attempt
 * failed, so a flaky pass reads there as a plain pass: a vitest product
 * declares its `json` report instead.
 *
 * A test's file is the repo's path to it: an absolute path under the
 * checkout is made relative to it, and a Playwright file, which the JSON
 * reporter writes relative to the report's `config.rootDir` (its testDir),
 * is joined to that first (AFK-7010).
 *
 * The report says which tests ran and how; the check's exit code alone still
 * says whether it passed.
 *
 * A Playwright test's named steps (AFK-3504) are its last attempt's
 * `steps`, which the JSON reporter writes as the test's `test.step`s alone,
 * each with its own nested ones: only the top level is kept, as a journey's
 * steps. JUnit and Jest-format reports carry no steps.
 *
 * Each file's time (AFK-2361) is the format's own span of it: in Jest-format
 * JSON its `endTime` less its `startTime`, else its tests' durations summed;
 * in JUnit, the `time` of a `<testsuite>` whose testcases all name the file,
 * else its testcases' times summed; in Playwright, every attempt's duration
 * of the file's tests, summed. None of the three carries a file's collect or
 * setup time apart. Jest's span is the whole file. vitest's own json reporter
 * spans the first test's start to the last test's end, so a `beforeAll` or
 * `afterAll` falls outside it and a file whose work is all in `beforeAll`
 * reads as nothing (AFK-3897). A report marked `"fileTimes": "whole"`, as
 * afk's `scripts/vitest-json-report.mts` writes vitest's, spans each file's
 * whole run, hooks included: `wholeFiles` says so, and the lander keeps those
 * times apart from the spans of a report without the mark.
 */

import { posix } from "node:path";

export type TestReportFormat = "playwright" | "junit" | "jest";

export type TestState = "passed" | "failed" | "flaky" | "skipped";

export interface ReportedTest {
  /** The test's file, relative to the checkout where the report gives an absolute path under it, a Playwright file joined to its report's rootDir first; null where the report names none. */
  file: string | null;
  /** Its full name: its describe blocks and title, joined by ` › `, with a Playwright project in brackets. */
  name: string;
  state: TestState;
  /** For a failed or flaky test, the first line of the error it failed on first, or null. */
  message: string | null;
  /**
   * Its named steps (AFK-3504): the titles of its top-level `test.step`s in
   * its last attempt, in order. Only Playwright's report carries them, and
   * only where the test ran; absent otherwise.
   */
  steps?: string[];
}

/** One test file's time in a report, in whole milliseconds. */
export interface FileTime {
  file: string;
  ms: number;
}

export interface TestReport {
  format: TestReportFormat;
  tests: ReportedTest[];
  /** Each file the report times, once, in the order it first names them. */
  files: FileTime[];
  /** Whether the report marks its file times as whole files, hooks included (AFK-3897): only a Jest-format report marked `"fileTimes": "whole"`. */
  wholeFiles: boolean;
}

/** The mark of a Jest-format report whose file times are whole files (`scripts/vitest-json-report.mts`, AFK-3897). */
export const WHOLE_FILES = "whole";

/** Why a report can't be read, in fixed words that never quote it. */
export class ReportError extends Error {}

/**
 * The most of a report the lander reads; a larger one is refused rather than
 * held in memory, where it is parsed whole. 64 MiB, written as its number so
 * a cell's copy pins to it by type (AFK-8992). Read 23 Nov 2026: vitest's
 * json report of src/lib/cells came to 417 bytes a test (669 tests, 278,983
 * bytes), so afk's whole suite, about 17,500 tests, writes about 7.3 MB, a
 * ninth of it; none was refused for its size in the 45 days to then
 * (check_runs in afk-pg).
 */
export const REPORT_MAX_BYTES = 67_108_864;

/** Where a check's container sees the checkout, so a report's absolute paths under it read as the repo's. */
export const CHECKOUT_ROOT = "/work";

/**
 * Parse a test report in any of the three formats. Throws, saying why in
 * fixed words that never quote the text, on one it can't read: a report the
 * lander misread would name the wrong tests.
 */
export function parseTestReport(text: string, root = CHECKOUT_ROOT): TestReport {
  const trimmed = text.replace(/^﻿/, "").trimStart();
  if (trimmed.startsWith("<")) return { format: "junit", ...junitTests(trimmed, root), wholeFiles: false };
  let doc: unknown;
  try {
    doc = JSON.parse(trimmed);
  } catch {
    // Never the parser's own message: it quotes the text, which a branch's code wrote.
    throw new ReportError("it is neither XML nor JSON");
  }
  if (isRecord(doc) && Array.isArray(doc.suites)) return { format: "playwright", ...playwrightTests(doc.suites, root, rootDir(doc.config)), wholeFiles: false };
  if (isRecord(doc) && Array.isArray(doc.testResults)) return { format: "jest", ...jestTests(doc.testResults, root), wholeFiles: doc.fileTimes === WHOLE_FILES };
  throw new ReportError("it is JSON, but neither Playwright's (suites) nor Jest's (testResults)");
}

/** The tests that failed and then passed on their runner's own retry. */
export function flakyTests(report: TestReport): ReportedTest[] {
  return report.tests.filter((t) => t.state === "flaky");
}

/** How many tests the report says ran, skipped ones left out (AFK-3328); null where it names none. */
export function testsRan(report: TestReport): number | null {
  const ran = report.tests.filter((t) => t.state !== "skipped").length;
  return ran > 0 ? ran : null;
}

/* ---------- Playwright ---------- */

/**
 * A Playwright report's `config.rootDir`, where it is absolute (AFK-7010).
 * The JSON reporter writes each spec file relative to it, and it is the
 * config's `testDir`, so a file under a subdirectory of the checkout is named
 * from that subdirectory.
 */
function rootDir(config: unknown): string | null {
  const dir = isRecord(config) ? str(config.rootDir)?.replace(/\\/g, "/") : null;
  return dir && posix.isAbsolute(dir) ? dir : null;
}

/**
 * A Playwright spec file as the checkout names it: joined to the report's
 * rootDir where it is relative, then made relative to the checkout. A rootDir
 * outside the checkout, as a Mac's own run writes, leaves the file as written.
 */
function specPath(file: string | null, root: string, dir: string | null): string | null {
  const f = file?.replace(/\\/g, "/") ?? null;
  if (!f || !dir || posix.isAbsolute(f)) return relative(f, root);
  const joined = relative(posix.resolve(dir, f), root);
  return joined && !posix.isAbsolute(joined) ? joined : relative(f, root);
}

function playwrightTests(suites: unknown[], root: string, dir: string | null): Pick<TestReport, "tests" | "files"> {
  const out: ReportedTest[] = [];
  const times = new FileTimes();
  const walk = (suite: unknown, titles: string[], file: string | null) => {
    if (!isRecord(suite)) return;
    const own = str(suite.file) ?? file;
    // A file's own suite is titled with the file: it names no describe block.
    const title = str(suite.title);
    const path = title && title !== own ? [...titles, title] : titles;
    for (const spec of arr(suite.specs)) {
      if (!isRecord(spec)) continue;
      const specFile = str(spec.file) ?? own;
      for (const test of arr(spec.tests)) {
        if (!isRecord(test)) continue;
        const project = str(test.projectName);
        const name = [...path, str(spec.title) ?? ""].filter(Boolean).join(" › ") + (project ? ` [${project}]` : "");
        const results = arr(test.results).filter(isRecord);
        const failedFirst = results.find((r) => r.status === "failed" || r.status === "timedOut" || r.status === "interrupted");
        times.add(specPath(specFile, root, dir), results.reduce((sum, r) => sum + (num(r.duration) ?? 0), 0));
        const steps = stepTitles(results.at(-1));
        out.push({
          file: specPath(specFile, root, dir),
          name,
          state: playwrightState(test.status),
          message: failedFirst ? firstLine(errorText(failedFirst.error) ?? arr(failedFirst.errors).map(errorText).find(Boolean) ?? null) : null,
          ...(steps.length ? { steps } : {}),
        });
      }
    }
    for (const child of arr(suite.suites)) walk(child, path, own);
  };
  for (const s of suites) walk(s, [], null);
  return { tests: out, files: times.list() };
}

/** The most steps kept of one test, and the longest title, so a report can't swell the store. */
export const STEPS_MAX = 100;
export const STEP_TITLE_MAX = 300;

/** An attempt's top-level step titles, in order, each cut at `STEP_TITLE_MAX`. */
function stepTitles(result: Record<string, unknown> | undefined): string[] {
  if (!result) return [];
  const out: string[] = [];
  for (const step of arr(result.steps)) {
    if (out.length >= STEPS_MAX) break;
    // Control characters read as spaces: a NUL can't be stored in jsonb.
    // eslint-disable-next-line no-control-regex
    const title = isRecord(step) ? str(step.title)?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : null;
    if (!title) continue;
    out.push(title.length > STEP_TITLE_MAX ? `${title.slice(0, STEP_TITLE_MAX - 1)}…` : title);
  }
  return out;
}

function playwrightState(status: unknown): TestState {
  if (status === "flaky") return "flaky";
  if (status === "unexpected") return "failed";
  if (status === "skipped") return "skipped";
  return "passed";
}

function errorText(e: unknown): string | null {
  if (typeof e === "string") return e;
  if (isRecord(e)) return str(e.message) ?? str(e.value) ?? str(e.stack);
  return null;
}

/* ---------- Jest-format JSON (vitest, Jest) ---------- */

function jestTests(files: unknown[], root: string): Pick<TestReport, "tests" | "files"> {
  const out: ReportedTest[] = [];
  const times = new FileTimes();
  for (const f of files) {
    if (!isRecord(f)) continue;
    const file = relative(str(f.name) ?? str(f.testFilePath), root);
    const start = num(f.startTime);
    const end = num(f.endTime);
    const summed = arr(f.assertionResults).reduce<number>((sum, a) => sum + ((isRecord(a) && num(a.duration)) || 0), 0);
    times.add(file, start !== null && end !== null && end >= start ? end - start : summed);
    for (const a of arr(f.assertionResults)) {
      if (!isRecord(a)) continue;
      const titles = [...arr(a.ancestorTitles).map(String), str(a.title) ?? ""].filter(Boolean);
      const name = titles.length ? titles.join(" › ") : (str(a.fullName) ?? "");
      const messages = arr(a.failureMessages).map(String).filter(Boolean);
      const reasons = arr(a.retryReasons).map(String).filter(Boolean);
      const state: TestState = a.status === "passed" ? (messages.length || reasons.length ? "flaky" : "passed") : a.status === "failed" ? "failed" : "skipped";
      out.push({ file, name, state, message: state === "failed" || state === "flaky" ? firstLine(messages[0] ?? reasons[0] ?? null) : null });
    }
  }
  return { tests: out, files: times.list() };
}

/* ---------- JUnit XML ---------- */

interface Tag {
  name: string;
  attrs: Record<string, string>;
  close: boolean;
  selfClosing: boolean;
  /** The text up to the next tag, for a failure's message where its attribute is empty. */
  text: string;
}

const FAILED = new Set(["failure", "error"]);
const FLAKY = new Set(["flakyFailure", "flakyError"]);

/** A `<testsuite>` being read: its own time, and its direct testcases' times by file. */
interface SuiteTimes {
  time: number | null;
  cases: Map<string, number>;
}

function junitTests(xml: string, root: string): Pick<TestReport, "tests" | "files"> {
  const out: ReportedTest[] = [];
  const suites: (string | null)[] = [];
  const times = new FileTimes();
  const timing: SuiteTimes[] = [];
  // A suite whose testcases all name one file times that file; any other adds its testcases' own.
  const closeSuite = (t: SuiteTimes | undefined) => {
    if (!t) return;
    if (t.cases.size === 1 && t.time !== null) times.add([...t.cases.keys()][0], t.time);
    else for (const [file, ms] of t.cases) times.add(file, ms);
  };
  let open: { test: Omit<ReportedTest, "state" | "message">; children: { name: string; message: string | null }[] } | null = null;
  const end = () => {
    if (!open) return;
    const failed = open.children.find((c) => FAILED.has(c.name));
    const flaky = open.children.find((c) => FLAKY.has(c.name));
    const skipped = open.children.some((c) => c.name === "skipped");
    const state: TestState = failed ? "failed" : skipped ? "skipped" : flaky ? "flaky" : "passed";
    out.push({ ...open.test, state, message: firstLine((failed ?? flaky)?.message ?? null) });
    open = null;
  };
  let seen = false;
  for (const tag of tags(xml)) {
    if (tag.name === "testsuite" || tag.name === "testsuites") seen = true;
    if (tag.name === "testsuite") {
      if (tag.close) {
        suites.pop();
        closeSuite(timing.pop());
      } else if (!tag.selfClosing) {
        suites.push(tag.attrs.file ?? null);
        timing.push({ time: seconds(tag.attrs.time), cases: new Map() });
      }
      continue;
    }
    if (tag.name === "testcase") {
      if (tag.close) {
        end();
        continue;
      }
      end();
      seen = true;
      const classname = tag.attrs.classname ?? "";
      // vitest's classname is the file; Surefire's is a class, which names no file.
      const file = tag.attrs.file ?? suites.findLast(Boolean) ?? (/[/\\]|\.[cm]?[jt]sx?$/.test(classname) ? classname : null);
      const name = file && classname && classname !== file ? `${classname} › ${tag.attrs.name ?? ""}` : (tag.attrs.name ?? "");
      open = { test: { file: relative(file, root), name }, children: [] };
      const at = open.test.file;
      if (at) {
        const ms = seconds(tag.attrs.time) ?? 0;
        const suite = timing.at(-1);
        if (suite) suite.cases.set(at, (suite.cases.get(at) ?? 0) + ms);
        else times.add(at, ms);
      }
      if (tag.selfClosing) end();
      continue;
    }
    if (open && !tag.close) open.children.push({ name: tag.name, message: tag.attrs.message || tag.text.trim() || null });
  }
  end();
  // An unclosed suite still times its testcases.
  while (timing.length) closeSuite(timing.pop());
  if (!seen) throw new ReportError("it is XML, but holds no <testsuite> or <testcase>");
  return { tests: out, files: times.list() };
}

/** A JUnit `time`, in seconds, as milliseconds; null where it isn't a number. */
function seconds(v: string | undefined): number | null {
  if (v === undefined || v.trim() === "") return null;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? n * 1000 : null;
}

/** The XML's tags in order, with comments, CDATA and the declaration read as text. */
function* tags(xml: string): Generator<Tag> {
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  let last: Tag | null = null;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(xml))) {
    if (last) last.text += decode(xml.slice(at, m.index));
    at = re.lastIndex;
    if (m[1] !== undefined) {
      if (last) last.text += m[1];
      continue;
    }
    if (!m[3]) continue;
    if (last) yield last;
    const attrs: Record<string, string> = {};
    for (const a of (m[4] ?? "").matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decode(a[2] ?? a[3] ?? "");
    last = { name: m[3], attrs, close: m[2] === "/", selfClosing: m[5] === "/", text: "" };
  }
  if (last) yield last;
}

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n <= 0x10ffff ? String.fromCodePoint(n) : "\uFFFD";
    }
    return ({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" } as Record<string, string>)[e];
  });
}

/* ---------- shared ---------- */

/** Each file's time, summed over what names it, in the order files are first named. */
class FileTimes {
  private readonly ms = new Map<string, number>();
  add(file: string | null, ms: number) {
    if (!file || !Number.isFinite(ms) || ms < 0) return;
    this.ms.set(file, (this.ms.get(file) ?? 0) + ms);
  }
  list(): FileTime[] {
    return [...this.ms].map(([file, ms]) => ({ file, ms: Math.round(ms) }));
  }
}

/** A report's path as the repo's: relative to the checkout where it is absolute under it. */
function relative(file: string | null, root: string): string | null {
  if (!file) return null;
  const f = file.replace(/\\/g, "/");
  const r = root.replace(/\/+$/, "");
  if (f.startsWith(`${r}/`)) return f.slice(r.length + 1);
  return f.replace(/^\.\//, "");
}

/** The first line that says something, without colour codes, cut at 300 characters. */
function firstLine(text: string | null): string | null {
  if (!text) return null;
  // eslint-disable-next-line no-control-regex
  const line = text.replace(/\u001b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).find(Boolean);
  if (!line) return null;
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function arr(x: unknown): unknown[] {
  return Array.isArray(x) ? x : [];
}

function num(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

function str(x: unknown): string | null {
  return typeof x === "string" && x !== "" ? x : null;
}
