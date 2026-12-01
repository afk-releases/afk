/**
 * The suite's shards (AFK-3622, Verification standard 1.2.11): `vitest run
 * --shard=k/N` takes the k-th of N bins balanced by each file's committed
 * time, where vitest's own split slices the files by count over a hash of
 * their path. In Dev Squad's cell that left one of four shards at 612 s and
 * another at about 240 s, and the slowest shard sets a landing's time.
 *
 * The split is a pure function of the file list, the timing file and N, its
 * ties broken by path, so every shard computes the one partition and each
 * file runs in exactly one shard. A file the timing file doesn't name counts
 * the known files' median. A timing file that is missing or malformed fails
 * the run rather than falling back to another split.
 *
 * The order is the timing file's too (AFK-6313): longest first, so the whole
 * suite and each shard's bin start their slowest files and end on quick
 * ones. vitest's own order is its results cache's, which a check pod starts
 * without, and otherwise file size, largest first, which started the action
 * budgets, small files whose work is all in `beforeAll`, last, and left eight
 * of nine workers idle about 40 s while they finished.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/** How scripts/vitest-json-report.mts marks a report whose files are timed whole (`WHOLE_FILES` in src/lib/test-report.ts). */
export const WHOLE_FILE_TIMES = "whole";

/** The committed per-file times, beside this module. */
export const SHARD_TIMES_FILE = "src/test-shard-times.json";

/**
 * What a file costs a worker beyond the time its report gives, which is its
 * tests' alone: its import, setup and environment. In the whole app project's
 * run in Dev Squad's cell on 1 Nov (895 files, two workers, 1,614 s), the
 * files' report times came to 1,620 of the 3,228 worker-seconds, so about 1.8
 * s a file. Without it, the shard holding `lander.test.ts` drew 403 of the
 * small files and took 591 s against another's 337 (AFK-3622).
 */
export const FILE_COST_SECONDS = 1.8;

/** Each test file's time in seconds, by its path from the repo's root. */
export type ShardTimes = Record<string, number>;

/** Reads the timing file, throwing on anything but `{ files: { path: seconds } }` with one file at least. */
export function parseShardTimes(text: string, where = SHARD_TIMES_FILE): ShardTimes {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error(`${where} is not JSON: ${(e as Error).message}`);
  }
  const files = (doc as { files?: unknown } | null)?.files;
  if (typeof files !== "object" || files === null || Array.isArray(files)) throw new Error(`${where} holds no "files" object`);
  const entries = Object.entries(files);
  if (entries.length === 0) throw new Error(`${where} names no file`);
  for (const [file, seconds] of entries) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) throw new Error(`${where} gives ${file} a time that isn't a number of seconds`);
  }
  return files as ShardTimes;
}

/**
 * The files split into `count` bins by their times, each with
 * `FILE_COST_SECONDS` added: longest first, each into the bin with least time
 * so far (the lowest-numbered on a tie), ties between files broken by path.
 * Every file lands in exactly one bin.
 */
export function shardFiles(files: string[], times: ShardTimes, count: number): string[][] {
  if (!Number.isInteger(count) || count < 1) throw new Error(`a shard count must be a whole number from 1, not ${count}`);
  const timed = longestFirst(files, times);
  const bins = Array.from({ length: count }, () => ({ seconds: 0, files: [] as string[] }));
  for (const { file, seconds } of timed) {
    let least = bins[0];
    for (const bin of bins) if (bin.seconds < least.seconds) least = bin;
    least.files.push(file);
    least.seconds += seconds;
  }
  return bins.map((b) => b.files);
}

/**
 * The files, each once, longest first by their times with `FILE_COST_SECONDS`
 * added, a file the times don't name at the known files' median, ties broken
 * by path: the order the suite runs them in, and the order `shardFiles` deals
 * them into bins, so each bin is already longest first.
 */
function longestFirst(files: string[], times: ShardTimes): { file: string; seconds: number }[] {
  const known = Object.values(times).sort((a, b) => a - b);
  const median = known.length === 0 ? 0 : known[Math.floor(known.length / 2)];
  return [...new Set(files)]
    .map((file) => ({ file, seconds: (times[file] ?? median) + FILE_COST_SECONDS }))
    .sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The files longest first, as `longestFirst` orders them. */
export function orderFiles(files: string[], times: ShardTimes): string[] {
  return longestFirst(files, times).map((t) => t.file);
}

/**
 * The timing file's times from what `scripts/shard-times.mts` is given, each
 * a parsed JSON document: a vitest json report that
 * scripts/vitest-json-report.mts wrote and marked `"fileTimes": "whole"`, or
 * a query_history answer whose `files` column holds `{ path: ms }`, as the
 * query *The suite* gives reads each file's median from `test_file_times`. A
 * file's time is the median of every time given for it (the lower of the two
 * middle ones, as Postgres's `percentile_disc(0.5)` takes it), in seconds to
 * a tenth; a file `keep` refuses, one no longer in the tree, is left out. A
 * report without the mark is refused: vitest's own json report spans a file
 * from its first test's start to its last test's end, so a file whose work is
 * all in `beforeAll` reads as nothing (AFK-3897), and sorted on that it would
 * run last again.
 */
export function timesFrom(docs: unknown[], root: string, keep: (file: string) => boolean): ShardTimes {
  const seen = new Map<string, number[]>();
  const add = (file: string, ms: number) => {
    if (!Number.isFinite(ms) || ms < 0) throw new Error(`${file} has a time that isn't a number of milliseconds`);
    seen.set(file, [...(seen.get(file) ?? []), ms]);
  };
  for (const doc of docs) {
    const d = doc as { testResults?: { name: string; startTime: number; endTime: number }[]; fileTimes?: unknown; columns?: unknown; rows?: unknown[][] };
    if (Array.isArray(d?.testResults)) {
      if (d.fileTimes !== WHOLE_FILE_TIMES) throw new Error(`a report not marked "fileTimes": "${WHOLE_FILE_TIMES}" spans each file from its first test, leaving out its hooks: write it with scripts/vitest-json-report.mts`);
      for (const r of d.testResults) add(path.relative(root, r.name).split(path.sep).join("/"), r.endTime - r.startTime);
    } else if (Array.isArray(d?.columns) && Array.isArray(d.rows) && d.columns.includes("files")) {
      const at = d.columns.indexOf("files");
      for (const row of d.rows) {
        const cell = row[at];
        const files = (typeof cell === "string" ? JSON.parse(cell) : cell) as Record<string, number>;
        for (const [file, ms] of Object.entries(files)) add(file, ms);
      }
    } else {
      throw new Error("neither a vitest json report (testResults) nor a query_history answer with a files column");
    }
  }
  const out: ShardTimes = {};
  for (const file of [...seen.keys()].sort()) {
    if (!keep(file)) continue;
    const ms = seen.get(file)!.sort((a, b) => a - b);
    out[file] = Math.round(ms[Math.ceil(ms.length / 2) - 1] / 100) / 10;
  }
  return out;
}

/** A spec's path from the root, with forward slashes, as the timing file names it. */
function relativeOf(root: string, moduleId: string): string {
  return path.relative(root, moduleId).split(path.sep).join("/");
}

/** The specs by their path from the root, a path's specs in the order they came. */
function specsByPath(root: string, files: TestSpecification[]): Map<string, TestSpecification[]> {
  const byPath = new Map<string, TestSpecification[]>();
  for (const spec of files) {
    const rel = relativeOf(root, spec.moduleId);
    byPath.set(rel, [...(byPath.get(rel) ?? []), spec]);
  }
  return byPath;
}

/** The timing file under `root`, read afresh: one read a run, for each of `shard` and `sort`. */
function timesAt(root: string): ShardTimes {
  return parseShardTimes(readFileSync(path.join(root, SHARD_TIMES_FILE), "utf8"));
}

/** vitest's sequencer with `shard` balanced by the timing file, and `sort` longest first by it. */
export class BalancedSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const byPath = specsByPath(root, files);
    const mine = shardFiles([...byPath.keys()], timesAt(root), shard.count)[shard.index - 1];
    return mine.flatMap((rel) => byPath.get(rel)!);
  }

  /**
   * Longest first by the timing file, within vitest's own first keys: a
   * project's `sequence.groupOrder`, then its name, as `BaseSequencer.sort`
   * runs projects one after another. Where several projects run one file,
   * its specs stay together in the order they came.
   */
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root } = this.ctx.config;
    const rank = new Map(orderFiles([...specsByPath(root, files).keys()], timesAt(root)).map((rel, i) => [rel, i]));
    return [...files].sort((a, b) => {
      const group = a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder;
      if (group !== 0) return group;
      if (a.project.name !== b.project.name) return a.project.name < b.project.name ? -1 : 1;
      return rank.get(relativeOf(root, a.moduleId))! - rank.get(relativeOf(root, b.moduleId))!;
    });
  }
}
