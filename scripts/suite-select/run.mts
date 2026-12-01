/**
 * afk's `suite` check (AFK-11886, part P2 of AFK-11815's plan): the `app`
 * project's test files a landing's change reaches, or all of them.
 *
 *   node --import tsx scripts/suite-select/run.mts <vitest run's options>
 *
 * which runs `vitest run --project app` with those options.
 *
 * It reads the landing's changed paths from the file `AFK_CHANGED_PATHS`
 * names (AFK-3257), one a line, and chooses by `select.mts`, Verification
 * standard 1.1.8 (b) and (c): the whole project where the variable is unset or
 * the file empty (a release run, a scheduled one, a cell agent from before
 * the list) or where a changed path is one the selection can't follow, and
 * otherwise the test files the change reaches. Before it runs anything, and
 * again as its last line, it prints `[afk] selected: N of M test files` or
 * `[afk] whole: M test files, ‹why›`, the line afk keeps on the run's row
 * (AFK-11880), and it writes the same into the json report as `selection`.
 * Where no test file reaches the change it runs none and passes: the whole
 * suite runs at every release before production (AFK-11878).
 *
 * It runs vitest with the options it is given and the chosen files by their
 * full paths. vitest matches a file by the start of its path, so a chosen
 * `a.test.ts` also runs an `a.test.tsx` beside it, and the count says so.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { fromRoot, isModule, readJson, treeGraph } from "./graph.mts";
import { handedBackRootsOf, select, type Edges, type Fallback, type ReadMap, type Selection } from "./select.mts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** What the run says it ran: `selected` null for a whole run, `of` the project's files, `why` a whole run's reason. */
export type Said = { selected: number | null; of: number; why: string | null };

/** A count as the line writes it, with thousands commas. */
const count = (n: number) => n.toLocaleString("en-US");

/** The line the run prints first and last, as `selectionOf` in src/lib/domain/check-selection.ts reads it. */
export function lineOf(said: Said): string {
  return said.selected === null ? `[afk] whole: ${count(said.of)} test files, ${said.why}` : `[afk] selected: ${count(said.selected)} of ${count(said.of)} test files`;
}

/** A whole run's reason in the line's few words: `no list`, or `since ‹path› (‹why›)`. */
export function whyOf(selection: Selection): string | null {
  const whole = selection.whole;
  if (!whole) return null;
  return whole.path === null ? whole.why : `since ${whole.path} (${whole.why})`;
}

/** The changed paths, or null where there is no list: the variable unset or the file missing. */
export function changedOf(file: string | undefined): string[] | null {
  if (!file || !existsSync(file)) return null;
  return readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
}

/** The test files vitest runs for the chosen ones: each project file whose path starts with a chosen file's. */
export function runFor(chosen: string[], tests: string[]): string[] {
  return tests.filter((t) => chosen.some((c) => t.startsWith(c)));
}

/** The `app` project's test files, from the root, as vitest lists them. */
function appTests(): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-suite-"));
  try {
    const out = path.join(dir, "list.json");
    const listed = spawnSync("corepack", ["pnpm", "exec", "vitest", "list", "--project", "app", "--filesOnly", `--json=${out}`], { cwd: ROOT, encoding: "utf8" });
    if (listed.status !== 0) throw new Error(`vitest list failed: ${listed.stderr}`);
    return (JSON.parse(readFileSync(out, "utf8")) as { file: string }[]).map((f) => fromRoot(ROOT, f.file)).sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The roots of every check's `hands_back:` globs, as vitest.config.mts hands them to the test setup. */
export function handedBackRoots(): string[] {
  const checks = parseYaml(readFileSync(path.join(ROOT, ".afk/checks.yaml"), "utf8")) as { checks: Record<string, { hands_back?: string[] }> };
  return handedBackRootsOf(Object.values(checks.checks).flatMap((c) => c.hands_back ?? []));
}

/** The selection for this run's changed paths, over the landed tree at `tree`: the repo's own but in a test, which gives a fixture's. */
export function chosen(changed: string[] | null, tests: string[], tree = ROOT): Selection {
  if (!changed || changed.length === 0) return { whole: { path: null, why: "no list" }, files: tests, by: {} };
  const here = "scripts/suite-select";
  return select({
    changed,
    tests,
    readings: treeGraph(tree),
    reads: readJson<ReadMap>(ROOT, `${here}/reads.json`),
    edges: readJson<Edges>(ROOT, `${here}/edges.json`),
    fallback: readJson<Fallback>(ROOT, `${here}/fallback.json`),
    handedBack: handedBackRoots(),
    exists: (p) => existsSync(path.join(tree, p)),
    isModule,
  });
}

/** The json report with what the run said added, or one of its own where vitest ran nothing. */
function writeReport(file: string | null, said: Said): void {
  if (!file) return;
  const at = path.resolve(ROOT, file);
  const report = existsSync(at) ? (JSON.parse(readFileSync(at, "utf8")) as Record<string, unknown>) : { numTotalTestSuites: 0, numTotalTests: 0, numFailedTests: 0, numPassedTests: 0, success: true, testResults: [], fileTimes: "whole" };
  writeFileSync(at, JSON.stringify({ ...report, selection: said }));
}

/** The `--outputFile.json=` vitest is given, where it writes a json report. */
export function reportOf(args: string[]): string | null {
  const flag = args.find((a) => a.startsWith("--outputFile.json="));
  return flag ? flag.slice("--outputFile.json=".length) : null;
}

/** Run vitest on a selection of the project's files, printing the line first and last and adding it to the report; vitest's exit code, or 0 where it runs nothing. */
export async function runSelection(args: string[], tests: string[], selection: Selection, vitest: (args: string[]) => Promise<number> = runVitest): Promise<number> {
  const files = selection.whole ? [] : runFor(selection.files, tests);
  const said: Said = { selected: selection.whole ? null : files.length, of: tests.length, why: whyOf(selection) };
  const line = lineOf(said);
  console.log(line);
  const report = reportOf(args);
  if (report) rmSync(path.resolve(ROOT, report), { force: true });
  if (!selection.whole && files.length === 0) {
    // Never vitest with no files: it would run the whole project.
    console.log("[afk] no test file reaches this change, so none runs; every release runs them all");
    writeReport(report, said);
    console.log(line);
    return 0;
  }
  const code = await vitest(["run", "--project", "app", ...args, ...(selection.whole ? [] : selection.files.map((f) => path.join(ROOT, f)))]);
  writeReport(report, said);
  console.log(line);
  return code;
}

/** vitest with these arguments, its output the check's own. */
function runVitest(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("corepack", ["pnpm", "exec", "vitest", ...args], { cwd: ROOT, stdio: "inherit" });
    child.on("exit", (c, signal) => resolve(c ?? (signal ? 1 : 0)));
  });
}

async function main(args: string[]): Promise<number> {
  const tests = appTests();
  return runSelection(args, tests, chosen(changedOf(process.env.AFK_CHANGED_PATHS), tests));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
