/**
 * The replay of failed landing runs under the selection (AFK-11877), which
 * Verification standard 1.1.8 (d) has every later change to the selection,
 * its edges, its read map or its fall-back list run again over at least two
 * weeks of failed landing runs:
 *
 *   node --import tsx scripts/suite-select/replay.mts --query <from> <to>
 *     prints the two reads of afk's store a session runs with query_history,
 *     saving each answer as JSON (split the landings' read by days where an
 *     answer passes its cap, and give every file);
 *   node --import tsx scripts/suite-select/replay.mts --failed <failed.json> \
 *     --landings <landings.json>[,<more.json>...] [--out <record.json>] [--inputs <dir>]
 *     replays them under the selection whose reads.json, edges.json and
 *     fallback.json `--inputs` holds, this directory's by default.
 *
 * For each failed `suite` run at an afk landing, it reads the test files that
 * failed from the run's stored output, and the landing's changed paths as
 * `land` read them from git, and asks whether the selection would have run
 * each failing file, at the base the run was checked on: main's last landed
 * commit before it, with a path the branch added taking its importers from
 * the tree the same todo later landed. For every landing with a `suite` run
 * it gives the share of the suite's time the selection runs, each file timed
 * by `src/test-shard-times.json` and one it doesn't name at the median.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GitGraphs, isModule, readJson, type Readings } from "./graph.mts";
import { judge, type Judged } from "./replay-judge.mts";
import { handedBackRoots } from "./run.mts";
import { parse as parseYaml } from "yaml";
import { checksWhole, mapMoved, reachedBy, select, type Edges, type Fallback, type MapFile, type ReadMap, type Reason, type Selection } from "./select.mts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

/** A landing with a `suite` run, as the landings' read gives it. */
export type Landing = { id: string; ref: string; created_at: string; state: string; landed_sha: string | null; paths: string[] | null; suite: string[]; base: string };

/** A failed `suite` run, as the failed runs' read gives it. */
export type FailedRun = { run: string; landing: string; ref: string; started_at: string; files: string[] | null; nfailed: string | null; output?: string; paths: string[] | null; base: string; later: string | null };

/**
 * The vitest lines naming a test file that failed: a failed test's `FAIL`
 * line, a file's own line marked `❯`, a stack frame in a test file, and an
 * unhandled error's "originated in". The lander keeps a run's output's tail,
 * so a long failure can cut the `FAIL` lines and leave the frames.
 */
export const FAIL_LINE = /(?:FAIL {2}\|app\| |❯ (?:\|app\| )?|originated in ")([^ >\n:"]+\.test\.(?:ts|tsx|mts))/g;

/** {@link FAIL_LINE} as Postgres reads a regular expression. */
const FAIL_SQL = '(?:FAIL  \\|app\\| |❯ (?:\\|app\\| )?|originated in ")([^ >\\n:"]+\\.test\\.(?:ts|tsx|mts))';

/** The test files a run's output names as failed, and how many its summary says failed. */
export function failingOf(output: string): { files: string[]; count: number | null } {
  const files = [...new Set([...output.matchAll(FAIL_LINE)].map((m) => m[1]!))].sort();
  const count = /Test Files {2}(\d+) failed/.exec(output);
  return { files, count: count ? Number(count[1]) : null };
}

/** The reads `--query` prints, for query_history. */
export function queries(from: string, to: string): string[] {
  const window = `c.started_at >= '${from}' and c.started_at < '${to}'`;
  const lastLanded = (at: string) => `(select l2.landed_sha from landings l2 where l2.product_id=l.product_id and l2.repo_name='afk' and l2.state='landed' and l2.ended_at < ${at} order by l2.ended_at desc limit 1)`;
  return [
    `select c.id run, l.id landing, l.ref, c.started_at, (select array_agg(distinct m[1]) from regexp_matches(c.output, '${FAIL_SQL.replace(/'/g, "''")}', 'g') m) files, substring(c.output from 'Test Files  ([0-9]+) failed') nfailed, l.request::jsonb->'confirm'->'paths' paths, ${lastLanded("c.started_at")} base, (select l3.landed_sha from landings l3 where l3.ref=l.ref and l3.repo_name='afk' and l3.state='landed' and l3.ended_at > c.started_at order by l3.ended_at limit 1) later from check_runs c join landings l on l.id=c.landing_id where c.name='suite' and ${window} and c.kind='land' and c.repo_name='afk' and c.state='failed' order by c.started_at`,
    `select l.id, l.ref, l.created_at, l.state, l.landed_sha, l.request::jsonb->'confirm'->'paths' paths, (select array_agg(c.state || '@' || c.started_at::text order by c.started_at) from check_runs c where c.landing_id=l.id and c.name='suite') suite, ${lastLanded("(select min(c.started_at) from check_runs c where c.landing_id=l.id and c.name='suite')")} base from landings l where l.repo_name='afk' and l.created_at >= '${from}' and l.created_at < '${to}' and exists (select 1 from check_runs c where c.landing_id=l.id and c.name='suite') order by l.created_at`,
  ];
}

/** Rows from query_history's answer (`{ columns, rows }`) or a list of objects already. */
export function rowsOf<T>(json: unknown): T[] {
  if (Array.isArray(json)) return json as T[];
  const { columns, rows } = json as { columns: string[]; rows: unknown[][] };
  return rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])) as T);
}

/** What the selection reads from the tree: the read map, the edges, the fall-back list, the times and the app project's files. */
export type Inputs = { reads: ReadMap; edges: Edges; fallback: Fallback; times: Map<string, number>; app: Set<string>; known: Set<string>; handedBack?: string[] };

/** The suite's test files at a commit: those the app project ran at the map's run, and any test file that commit holds and today's tree doesn't. */
export function testsAt(files: Set<string>, inputs: Inputs): string[] {
  return [...files].filter((f) => inputs.app.has(f) || (!inputs.known.has(f) && /\.test\.(ts|tsx|mts)$/.test(f) && !f.startsWith("mac-agent/"))).sort();
}

/** The base's readings, with the changed modules' own imports and an added module's importers taken from the head where there is one. */
export function withHead(base: Readings, head: Readings | null, changed: string[]): Readings {
  if (!head) return base;
  const out: Readings = { load: new Map(base.load), run: new Map(base.run) };
  const added = new Set(changed.filter((p) => !base.run.has(p) && head.run.has(p)));
  for (const reading of ["load", "run"] as const) {
    for (const p of changed) if (head[reading].has(p)) out[reading].set(p, head[reading].get(p)!);
    for (const [from, tos] of head[reading]) if (tos.some((t) => added.has(t))) out[reading].set(from, [...new Set([...(out[reading].get(from) ?? []), ...tos.filter((t) => added.has(t))])]);
  }
  return out;
}

/** The share of the suite's time a selection runs, the whole project counting 1. */
export function shareOf(selection: Selection, tests: string[], times: Map<string, number>): number {
  if (selection.whole) return 1;
  const median = [...times.values()].sort((a, b) => a - b)[Math.floor(times.size / 2)] ?? 0;
  const time = (f: string) => times.get(f) ?? median;
  const total = tests.reduce((a, f) => a + time(f), 0);
  return total === 0 ? 0 : selection.files.reduce((a, f) => a + time(f), 0) / total;
}

/** Graphs by commit, the last few kept, and the read map at a commit. */
class Graphs {
  private kept = new Map<string, { readings: Readings; files: Set<string> }>();
  private keptDirs = new Map<string, Set<string>>();
  constructor(private git: GitGraphs) {}
  /** The read map at `file` as the commit holds it, or null where it holds none. */
  map(commit: string, file: string): MapFile | null {
    const text = this.text(commit, file);
    return text === null ? null : (JSON.parse(text) as MapFile);
  }
  /** A file as the commit holds it, or null where it holds none. */
  text(commit: string, file: string): string | null {
    try {
      return execFileSync("git", ["-C", ROOT, "show", `${commit}:${file}`], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return null;
    }
  }
  /** The directories the commit's tree holds, every file's and not only the modules' (AFK-13913). */
  dirs(commit: string): Set<string> {
    let d = this.keptDirs.get(commit);
    if (!d) {
      d = new Set(execFileSync("git", ["-C", ROOT, "ls-tree", "-r", "-d", "--name-only", "--full-tree", commit], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").filter(Boolean));
      this.keptDirs.set(commit, d);
      if (this.keptDirs.size > 24) this.keptDirs.delete(this.keptDirs.keys().next().value!);
    }
    return d;
  }
  at(commit: string) {
    let g = this.kept.get(commit);
    if (!g) {
      g = this.git.at(commit);
      this.kept.set(commit, g);
      if (this.kept.size > 24) this.kept.delete(this.kept.keys().next().value!);
    }
    return g;
  }
}

/**
 * The test files a landing's change to the read map moved (AFK-13110), its
 * base's map against its head's, as the check diffs the tree's against
 * main's: null where the selection's inputs follow no map, the change
 * leaves the map alone, or a side holds none.
 */
export function movedAt(graphs: { map?: Graphs["map"] }, inputs: Inputs, landing: { changed: string[] | null; base: string; head: string | null }): string[] | null {
  const file = inputs.fallback.map?.path;
  if (!file || !graphs.map) return null;
  const { changed, base, head } = landing;
  const before = changed?.includes(file) ? graphs.map(base, file) : null;
  const after = before && head ? graphs.map(head, file) : null;
  return after ? mapMoved(before!, after) : null;
}

/**
 * Why a landing's change to the checks file runs whole (AFK-13496), its
 * base's copy against its head's, as the check diffs the tree's against
 * main's, or null where it moves nothing every test file reads: undefined,
 * which runs it whole, where the inputs follow no checks file, the change
 * leaves it alone, or there is no head.
 */
export function checksAt(graphs: { text?: Graphs["text"] }, inputs: Inputs, landing: { changed: string[] | null; base: string; head: string | null }): string | null | undefined {
  const file = inputs.fallback.checks?.path;
  const { changed, base, head } = landing;
  const text = graphs.text;
  if (!file || !text) return undefined;
  if (!head) return undefined;
  if (!changed?.includes(file)) return undefined;
  const [before, after] = [text(base, file), text(head, file)];
  return before === null ? undefined : checksWhole(before, after ?? "", parseYaml);
}

const dirsOf = new WeakMap<Set<string>, Set<string>>();

/** Whether a commit's files hold a path, as a file or as a directory above one, as the check's tree does (AFK-13913): the modules' alone, where the replay has no directories of the commit's. */
export function holds(files: Set<string>, p: string): boolean {
  if (files.has(p)) return true;
  let dirs = dirsOf.get(files);
  if (!dirs) {
    dirs = new Set([...files].flatMap((f) => f.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
    dirsOf.set(files, dirs);
  }
  return dirs.has(p);
}

/** The selection for one landing's change, at its base and with its head where there is one. */
export function selectAt(graphs: { at: Graphs["at"]; map?: Graphs["map"]; text?: Graphs["text"]; dirs?: Graphs["dirs"] }, inputs: Inputs, landing: { changed: string[] | null; base: string; head: string | null }): { selection: Selection; tests: string[]; reached: Record<string, Reason> } {
  const { changed, base, head } = landing;
  const b = graphs.at(base);
  const h = head ? graphs.at(head) : null;
  const tests = testsAt(new Set([...b.files, ...(changed ?? []).filter((p) => h?.files.has(p))]), inputs);
  const readings = withHead(b.readings, h?.readings ?? null, changed ?? []);
  const at = (commit: string, files: Set<string>) => (p: string) => files.has(p) || (graphs.dirs ? graphs.dirs(commit).has(p) : holds(files, p));
  const exists = h ? at(head!, h.files) : () => true;
  const moved = movedAt(graphs, inputs, landing);
  const input = { changed, tests, readings, reads: inputs.reads, edges: inputs.edges, fallback: inputs.fallback, handedBack: inputs.handedBack, exists, inMain: at(base, b.files), isModule, mapMoved: moved, checksWhole: checksAt(graphs, inputs, landing) };
  return { selection: select(input), tests, reached: changed?.length ? reachedBy(input, changed) : {} };
}

/** Each failed run replayed: whether the selection held each failing file, and the judgement on each it missed. */
export function replayFailed(graphs: { at: Graphs["at"]; map?: Graphs["map"]; text?: Graphs["text"]; dirs?: Graphs["dirs"] }, inputs: Inputs, failed: FailedRun[], landings: Landing[]): Judged[] {
  return failed.map((run) => {
    const parsed = run.output ? failingOf(run.output) : { files: run.files ?? [], count: run.nfailed ? Number(run.nfailed) : null };
    const { selection, reached } = selectAt(graphs, inputs, { changed: run.paths, base: run.base, head: run.later });
    return judge({ run, files: parsed.files, count: parsed.count, selection, reached, failed, landings });
  });
}

/** Every landing's share and why it ran whole, where it did. */
export function replayLandings(graphs: { at: Graphs["at"]; map?: Graphs["map"]; text?: Graphs["text"]; dirs?: Graphs["dirs"] }, inputs: Inputs, landings: Landing[]): { id: string; ref: string; share: number; whole: Selection["whole"]; files: number; of: number }[] {
  const laterOf = (l: Landing) => l.landed_sha ?? landings.find((m) => m.ref === l.ref && m.landed_sha && Date.parse(m.created_at) > Date.parse(l.created_at))?.landed_sha ?? null;
  return landings.map((l) => {
    const { selection, tests } = selectAt(graphs, inputs, { changed: l.paths, base: l.base, head: laterOf(l) });
    return { id: l.id, ref: l.ref, share: shareOf(selection, tests, inputs.times), whole: selection.whole, files: selection.files.length, of: tests.length };
  });
}

/**
 * The selection's inputs: the read map, edges and fall-back list in `dir`,
 * this directory unless another selection's are given, as rule 1.1.8 (d)
 * replays a change to them under both, with the tree's file times.
 */
export function inputsOf(root: string, dir = "scripts/suite-select"): Inputs {
  const times = new Map(Object.entries(readJson<{ files: Record<string, number> }>(root, "src/test-shard-times.json").files));
  const at = (file: string) => path.relative(root, path.resolve(root, dir, file));
  const map = readJson<ReadMap & { tests: string[]; known: string[] }>(root, at("reads.json"));
  return { reads: map, edges: readJson(root, at("edges.json")), fallback: readJson(root, at("fallback.json")), times, app: new Set(map.tests), known: new Set(map.known), handedBack: handedBackRoots() };
}

function main(argv: string[]): void {
  const arg = (k: string) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : undefined);
  if (argv[0] === "--query") return void process.stdout.write(`${queries(argv[1]!, argv[2]!).join("\n\n")}\n`);
  const failedPath = arg("failed");
  const landingsPaths = arg("landings");
  if (!failedPath || !landingsPaths) {
    process.stderr.write("usage: replay.mts --query <from> <to> | --failed <failed.json> --landings <a.json>[,<b.json>...] [--out <record.json>] [--inputs <dir>]\n");
    process.exit(2);
  }
  const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
  const landings = [...new Map(landingsPaths.split(",").flatMap((p) => rowsOf<Landing>(read(p))).map((l) => [l.id, l])).values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const inputs = inputsOf(ROOT, arg("inputs"));
  const graphs = new Graphs(new GitGraphs(ROOT));
  const record = { failed: replayFailed(graphs, inputs, rowsOf<FailedRun>(read(failedPath)), landings), landings: replayLandings(graphs, inputs, landings) };
  const out = arg("out");
  if (out) writeFileSync(out, `${JSON.stringify(record, null, 1)}\n`);
  process.stdout.write(`${JSON.stringify(summaryOf(record), null, 1)}\n`);
}

/** The figures: misses by judgement, and the landings' shares at the median and p90, and on average with whole runs counted. */
export function summaryOf(record: { failed: Judged[]; landings: ReturnType<typeof replayLandings> }) {
  const narrowed = record.landings.filter((l) => !l.whole).map((l) => l.share).sort((a, b) => a - b);
  const at = (q: number) => narrowed[Math.min(narrowed.length - 1, Math.ceil(q * narrowed.length) - 1)] ?? null;
  const whole: Record<string, number> = {};
  for (const l of record.landings) if (l.whole) whole[l.whole.why] = (whole[l.whole.why] ?? 0) + 1;
  const files = record.failed.flatMap((r) => r.files);
  return {
    runs: record.failed.length,
    lost: record.failed.filter((r) => r.lost).length,
    failingFiles: files.length,
    selected: files.filter((f) => f.selected).length,
    missed: files.filter((f) => !f.selected).length,
    missedByJudgement: Object.fromEntries([...new Set(files.filter((f) => !f.selected).map((f) => f.judgement))].map((j) => [j, files.filter((f) => !f.selected && f.judgement === j).length])),
    landings: record.landings.length,
    whole: record.landings.filter((l) => l.whole).length,
    wholeBy: whole,
    narrowedShare: { median: at(0.5), p90: at(0.9) },
    meanShareWithWhole: record.landings.reduce((a, l) => a + l.share, 0) / (record.landings.length || 1),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
