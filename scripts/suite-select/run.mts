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
 * A change to the read map is diffed against main's copy (AFK-13110), which
 * the check mounts at `/repos/afk` (`repos:` in .afk/checks.yaml): main's
 * tip, so in a train it holds none of the train's earlier landings and the
 * diff takes theirs in too. Without the mount the change runs whole. The
 * selected line counts the files the map's change runs, and the report's
 * `selection` names them as `map`. A change to the checks file is diffed
 * against main's copy there too (AFK-13496): it runs whole where it moves
 * the `hands_back:` globs, the top-level `image`, `env`, `setup` or `keep`,
 * or the `suite` check's entry, or where either side doesn't parse or
 * nothing is mounted, and otherwise runs the test files that read it.
 * A listing's readers run for a changed path deeper under its directory
 * where the path's entry directly under it is in only one of main's tree
 * and the landed tree (AFK-13913), and for every such path where nothing is
 * mounted.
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
import { checksWhole, handedBackRootsOf, mapMoved, select, type Edges, type Fallback, type MapFile, type Selection } from "./select.mts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Where the check mounts main's tree (AFK-13110), whose read map a change to the tree's is diffed against. */
export const MAIN_COPY = "/repos/afk";

/** What the run says it ran: `selected` null for a whole run, `of` the project's files, `why` a whole run's reason, and `map`, the files it runs for the read map's change. */
export type Said = { selected: number | null; of: number; why: string | null; map?: string[] };

/** A count as the line writes it, with thousands commas. */
const count = (n: number) => n.toLocaleString("en-US");

/** The line the run prints first and last, as `selectionOf` in src/lib/domain/check-selection.ts reads it. */
export function lineOf(said: Said): string {
  if (said.selected === null) return `[afk] whole: ${count(said.of)} test files, ${said.why}`;
  const map = said.map?.length ? `, ${count(said.map.length)} for the read map's change against main's` : "";
  return `[afk] selected: ${count(said.selected)} of ${count(said.of)} test files${map}`;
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

/** The test files the read map's change moved, against main's copy at `main`, or null where there is none to diff against or the change isn't to the map. */
export function movedAgainst(changed: string[], fallback: Fallback, after: MapFile, main: string): string[] | null {
  const map = fallback.map;
  if (!map?.path || !changed.includes(map.path)) return null;
  return existsSync(path.join(main, map.path)) ? mapMoved(readJson<MapFile>(main, map.path), after) : null;
}

/** Why the checks file's change runs whole against main's copy at `main`, by checksWhole, or null where it moves nothing every test file reads; undefined where the change isn't to it or there is no copy to diff against. */
export function checksAgainst(changed: string[], fallback: Fallback, tree: string, main: string): string | null | undefined {
  const file = fallback.checks?.path;
  if (!file || !changed.includes(file)) return undefined;
  if (!existsSync(path.join(main, file))) return undefined;
  const mine = path.join(tree, file);
  return checksWhole(readFileSync(path.join(main, file), "utf8"), existsSync(mine) ? readFileSync(mine, "utf8") : "", parseYaml);
}

/** The selection for this run's changed paths, over the landed tree at `tree`: the repo's own but in a test, which gives a fixture's; `main`, main's mounted tree, a fixture's in a test. */
export function chosen(changed: string[] | null, tests: string[], tree = ROOT, main = MAIN_COPY): Selection {
  if (!changed || changed.length === 0) return { whole: { path: null, why: "no list" }, files: tests, by: {} };
  const here = "scripts/suite-select";
  const reads = readJson<MapFile>(ROOT, `${here}/reads.json`);
  const fallback = readJson<Fallback>(ROOT, `${here}/fallback.json`);
  return select({
    changed,
    tests,
    readings: treeGraph(tree),
    reads,
    edges: readJson<Edges>(ROOT, `${here}/edges.json`),
    fallback,
    handedBack: handedBackRoots(),
    exists: (p) => existsSync(path.join(tree, p)),
    inMain: existsSync(main) ? (p) => existsSync(path.join(main, p)) : undefined,
    isModule,
    mapMoved: movedAgainst(changed, fallback, reads, main),
    checksWhole: checksAgainst(changed, fallback, tree, main),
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
  const map = Object.keys(selection.by).filter((f) => selection.by[f] === "map");
  const said: Said = { selected: selection.whole ? null : files.length, of: tests.length, why: whyOf(selection), ...(map.length ? { map } : {}) };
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
