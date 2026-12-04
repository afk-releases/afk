/**
 * The read map and the run-time edges, from one whole run of the `app`
 * project under the read recorder (AFK-11877):
 *
 *   AFK_READ_RECORD=<dir> pnpm exec vitest run --project app \
 *     --reporter=default --reporter=./scripts/vitest-json-report.mts --outputFile.json=<report>
 *   node --import tsx scripts/suite-select/build-map.mts <dir> <report>
 *
 * or, for test files recorded on their own, which a run's read recorder
 * fails where the map misses a read or a child of theirs (AFK-11886),
 * `build-map.mts --merge <dir>`, which adds their entries to the map and
 * their run-time loads to the edges and takes nothing away; or, for test
 * files recorded again after a change takes a read or a root away from them,
 * `build-map.mts --replace <dir>`, which puts their fresh entries in place of
 * what the map and the edges held for them and leaves every other file's as
 * it was (AFK-12764). The edges' `modules`, kept by hand, are kept as they
 * are every way.
 *
 * It writes `reads.json`, each path read to the test files that read it
 * (`compacted`, a read under one of {@link TREES} as that tree) and each test
 * file with an untraced child to that child's roots, and
 * `edges.json`, each test file's run-time loads that reach.mjs's graph
 * doesn't show, beside the setup's own (`SETUP_EDGES`).
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Recorded } from "../../src/lib/read-recorder.mts";
import { dirsScriptNames, type UntracedChild } from "../../src/lib/read-recorder-children.mts";
import { treeGraph, type Readings } from "./graph.mts";
import { closure, globMatch, underRoot, type Edges, type Fallback, type ReadMap } from "./select.mts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * What the test setup loads for a test file beyond its imports: a file whose
 * imports reach `inbox-summary.ts` has the Inbox wired to it by
 * `src/test-setup-inbox.ts`, which loads `inbox.ts` and all it imports.
 */
export const SETUP_EDGES: Record<string, string[]> = { "src/lib/inbox-summary.ts": ["src/lib/inbox.ts"] };

/** A test file of any project, as vitest.config.mts includes them. */
const TEST_FILE = /\.test\.(ts|tsx|mts)$/;

/** The commit the run was at. */
function commitOf(root: string): string {
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

/** The recorder's own files, which every recorded node child loads. */
const RECORDER = /^src\/lib\/read-recorder[^/]*\.m[jt]s$/;

/**
 * An untraced child's roots: the directory of each repo path it names, a
 * directory being its own, the directories its scripts name, and its working
 * directory where that is in the repo (AFK-11886), since a child can read
 * anything under the directory it runs in.
 */
export function rootsOf(child: UntracedChild, isDir: (p: string) => boolean, scriptDirs: (p: string) => string[] = () => []): string[] {
  const dirs = child.paths.map((p) => (p === "" || isDir(p) ? p : p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""));
  return [...new Set([...dirs, ...child.scriptDirs, ...child.paths.flatMap(scriptDirs), ...(child.cwd === null ? [] : [child.cwd])])].sort();
}

/**
 * How many paths one test file reads under a directory before the map names
 * the whole tree under it. It holds the committed map to a size a change can
 * diff: in the run of 29 Nov 2026 (AFK-11877) a few guards and tree walks
 * read thousands of files each, and at 50 the map came to 3,059 keys and
 * 6,070 pairs, 597 KB (at 100, 6,908 pairs; at 200, 8,934). Crossing it only
 * selects that test file for more changes, never fewer, so a lower value
 * costs landings time and a higher one costs map size.
 */
export const COLLAPSE = 50;

/** A key's own path: a listing's or a tree's directory, or the path read. */
const pathOfKey = (key: string) => key.replace(/\/?\*\*?$/, "");

/**
 * The trees a read under is kept as the tree, `dir/**`, whatever it reads
 * there: `docs/store`, where the lander's docs export makes a folder each time
 * a document moves to a new place in the store's tree and lands it by itself,
 * with no session to record the map again, so a walker listing every folder
 * would fail the read map's guard at the next whole run (AFK-12743).
 */
export const TREES = ["docs/store"];

/** A key as it is kept: one under a {@link TREES} root as that tree, any other as it is. */
function treeOf(key: string): string {
  const root = TREES.find((t) => underRoot(t, pathOfKey(key)));
  return root === undefined ? key : `${root}/**`;
}

/** The directory `depth` names deep above a path, or null where the path is no deeper. */
function dirAt(p: string, depth: number): string | null {
  const parts = p.split("/");
  return parts.length > depth ? parts.slice(0, depth).join("/") : null;
}

/** One test file's keys, each directory three or two deep holding {@link COLLAPSE} or more of them taken as its tree. */
export function collapsed(keys: Set<string>): Set<string> {
  let out = new Set(keys);
  for (const depth of [3, 2]) {
    const counts = new Map<string, number>();
    for (const d of [...out].map((k) => dirAt(pathOfKey(k), depth)).filter((d): d is string => d !== null)) counts.set(d, (counts.get(d) ?? 0) + 1);
    for (const [d, n] of counts) if (n >= COLLAPSE) out = new Set([...[...out].filter((k) => !k.startsWith(`${d}/`)), `${d}/**`]);
  }
  return out;
}

/**
 * The map as it is kept: a path on the fall-back list runs the whole project
 * whoever reads it, so it is left out; a read under one of {@link TREES} is
 * kept as that tree; and a test file that reads a whole tree, as a guard
 * walking src/ does, has the tree named rather than every file in it, which
 * selects it for a change anywhere under it.
 */
export function compacted(reads: Record<string, string[]>, fallback: Fallback): Record<string, string[]> {
  const listed = (key: string) => fallback.paths.some((f) => globMatch(f.glob, key) || globMatch(f.glob, pathOfKey(key)));
  const perTest = inverted(Object.entries(reads).filter(([key]) => !listed(key)).map(([key, files]): [string, string[]] => [treeOf(key), files]));
  const out = inverted([...perTest].map(([f, keys]): [string, string[]] => [f, [...collapsed(new Set(keys))]]));
  return Object.fromEntries([...out].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));
}

/** `[key, [value…]]` pairs turned round: each value to its keys. */
function inverted(pairs: [string, string[]][]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  pairs.flatMap(([k, vs]) => vs.map((v) => [v, k] as const)).forEach(([v, k]) => out.set(v, [...(out.get(v) ?? []), k]));
  return out;
}

/** The read map from a run's records, for the test files the run ran. */
export function readMapOf(records: Recorded[], tests: Set<string>, isDir: (p: string) => boolean, scriptDirs?: (p: string) => string[]): ReadMap {
  const reads = new Map<string, Set<string>>();
  const untraced = new Map<string, Set<string>>();
  const add = (on: Map<string, Set<string>>, key: string, value: string) => on.set(key, (on.get(key) ?? new Set()).add(value));
  for (const r of records.filter((r) => tests.has(r.file))) {
    for (const p of [...r.reads, ...r.lists, ...(r.child ? r.modules : [])].filter((p) => !RECORDER.test(p))) add(reads, p, r.file);
    if (r.untraced.length > 0 && !untraced.has(r.file)) untraced.set(r.file, new Set());
    for (const root of r.untraced.flatMap((c) => rootsOf(c, isDir, scriptDirs))) add(untraced, r.file, root);
  }
  const sorted = (m: Map<string, Set<string>>) => Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));
  return { reads: sorted(reads), untraced: sorted(untraced) };
}

/** Each test file's run-time loads the graph doesn't reach from it, nor the setup loads for it. */
export function edgesOf(records: Recorded[], tests: Set<string>, readings: Readings, fallback: Fallback): Edges {
  const setupLoads = closure(readings.load, fallback.setup);
  const out: Record<string, Set<string>> = {};
  for (const r of records.filter((r) => tests.has(r.file) && !r.child)) {
    const reached = closure(readings.run, [r.file, ...Object.values(SETUP_EDGES).flat()]);
    const missed = [...r.evaluated, ...r.modules].filter((m) => !reached.has(m) && !setupLoads.has(m) && !RECORDER.test(m) && m !== r.file);
    if (missed.length) out[r.file] = new Set([...(out[r.file] ?? []), ...missed]);
  }
  const tests_ = Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));
  return { tests: tests_, setup: SETUP_EDGES };
}

/** The test files a vitest json report ran, from the root. */
export function testsOfReport(root: string, report: { testResults?: { name: string }[] }): Set<string> {
  return new Set((report.testResults ?? []).map((t) => path.relative(root, t.name).split(path.sep).join("/")));
}

/** Two read maps as one: each key's test files and each test file's roots, both sides' together. */
export function mergedMaps(a: ReadMap, b: ReadMap): ReadMap {
  const union = (x: Record<string, string[]>, y: Record<string, string[]>) => {
    const out = new Map(Object.entries(x).map(([k, v]) => [k, new Set(v)]));
    for (const [k, v] of Object.entries(y)) out.set(k, new Set([...(out.get(k) ?? []), ...v]));
    return Object.fromEntries([...out].sort(([p], [q]) => p.localeCompare(q)).map(([k, v]) => [k, [...v].sort()]));
  };
  return { reads: union(a.reads, b.reads), untraced: union(a.untraced, b.untraced) };
}

/** A map with nothing of `files` in it: each key's test files without them, a key left with none dropped, and none of their roots. */
export function withoutFiles(map: ReadMap, files: Set<string>): ReadMap {
  const reads = Object.entries(map.reads).map(([k, v]): [string, string[]] => [k, v.filter((f) => !files.has(f))]).filter(([, v]) => v.length > 0);
  return { reads: Object.fromEntries(reads), untraced: Object.fromEntries(Object.entries(map.untraced).filter(([f]) => !files.has(f))) };
}

/** A record directory's records. */
function recordsOf(dir: string): Recorded[] {
  return readdirSync(dir).map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Recorded);
}

type Mode = "build" | "merge" | "replace";

/** The command line read: how to write the map, the record directory, and the run's report for a whole build. */
function argsOf(argv: string[]): { mode: Mode; dir: string; reportPath?: string } {
  const mode: Mode = argv[0] === "--merge" ? "merge" : argv[0] === "--replace" ? "replace" : "build";
  const [dir, reportPath] = mode === "build" ? argv : argv.slice(1);
  const needed = mode === "build" ? [dir, reportPath] : [dir];
  if (needed.some((a) => !a)) {
    process.stderr.write("usage: build-map.mts <record dir> <vitest json report>\n       build-map.mts --merge <record dir>\n       build-map.mts --replace <record dir>\n");
    process.exit(2);
  }
  return { mode, dir, reportPath };
}

/**
 * The recorded files' fresh entries written into the map and the edges as
 * they stand. A merge only adds: what a test file reads now joins what the
 * map held, so it never takes a test off a landing. A replace first takes out
 * what the map and the edges held for the recorded files, so a read or a root
 * they lost leaves them.
 */
function writeRecorded(recorded: { tests: Set<string>; fresh: ReadMap; loaded: Edges["tests"] }, kept: Edges, known: string[], replace: boolean): void {
  const { tests, fresh, loaded } = recorded;
  const was = JSON.parse(readFileSync(path.join(HERE, "reads.json"), "utf8")) as ReadMap & { commit: string; tests: string[]; known: string[] };
  const base = replace ? withoutFiles(was, tests) : was;
  const map = { ...was, tests: [...new Set([...was.tests, ...tests])].sort(), known, ...mergedMaps(base, fresh) };
  writeFileSync(path.join(HERE, "reads.json"), `${JSON.stringify(map, null, 1)}\n`);
  const keptLoads = replace ? Object.fromEntries(Object.entries(kept.tests).filter(([f]) => !tests.has(f))) : kept.tests;
  const loads = mergedMaps({ reads: keptLoads, untraced: {} }, { reads: loaded, untraced: {} }).reads;
  writeFileSync(path.join(HERE, "edges.json"), `${JSON.stringify({ ...kept, tests: loads }, null, 1)}\n`);
}

function main(argv: string[]): void {
  const { mode, dir, reportPath } = argsOf(argv);
  const root = path.resolve(HERE, "../..");
  const records = recordsOf(dir);
  const tests = mode === "build" ? testsOfReport(root, JSON.parse(readFileSync(reportPath!, "utf8"))) : new Set(records.map((r) => r.file));
  const fallback = JSON.parse(readFileSync(path.join(HERE, "fallback.json"), "utf8")) as Fallback;
  const kept = JSON.parse(readFileSync(path.join(HERE, "edges.json"), "utf8")) as Edges;
  const dirs = new Set(records.flatMap((r) => r.lists.map((l) => l.replace(/\/?\*\*?$/, ""))));
  const isDir = (p: string) => dirs.has(p) || readdirSafe(path.join(root, p));
  const readings = treeGraph(root);
  const known = [...readings.run.keys()].filter((f) => TEST_FILE.test(f)).sort();
  const read = readMapOf(records, tests, isDir, (p) => dirsScriptNames(root, p));
  const fresh = { reads: compacted(read.reads, fallback), untraced: read.untraced };
  const edges = edgesOf(records, tests, readings, fallback);
  if (mode !== "build") {
    writeRecorded({ tests, fresh, loaded: edges.tests }, kept, known, mode === "replace");
    process.stdout.write(`build-map: ${mode === "replace" ? "replaced" : "merged"} ${records.length} records of ${tests.size} test files\n`);
    return;
  }
  const map = { commit: commitOf(root), tests: [...tests].sort(), known, ...fresh };
  writeFileSync(path.join(HERE, "reads.json"), `${JSON.stringify(map, null, 1)}\n`);
  writeFileSync(path.join(HERE, "edges.json"), `${JSON.stringify({ ...edges, modules: kept.modules ?? {} }, null, 1)}\n`);
  process.stdout.write(`build-map: ${records.length} records of ${tests.size} test files\n`);
}

function readdirSafe(p: string): boolean {
  try {
    readdirSync(p);
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
