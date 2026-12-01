/**
 * Writes src/test-shard-times.json, the per-file times the suite runs its
 * files longest first by and its shards balance by (src/test-shards.mts,
 * AFK-3622, AFK-6313), from vitest json reports of the app project that
 * scripts/vitest-json-report.mts wrote, or from the query_history answer that
 * *The suite* gives, which reads each file's median over a day's passing
 * suite runs from `test_file_times`. A file's time is its whole run, hooks
 * included, and a file given more than one time keeps their median
 * (`timesFrom`). A report vitest's own json reporter wrote is refused, since
 * it leaves a file's hooks out (AFK-3897). Files no longer in the tree are
 * left out. *The suite* says when to refresh it.
 *
 *   node --import tsx scripts/shard-times.mts [--out <file>] <report or query answer>...
 *
 * `--out` writes another file of the same shape instead, as
 * scripts/clock-skew-times.json takes the times of the projects outside
 * `app` from their own checks' runs (AFK-11142).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SHARD_TIMES_FILE, timesFrom } from "../src/test-shards.mts";

const args = process.argv.slice(2);
const out = args[0] === "--out" ? args[1] : SHARD_TIMES_FILE;
const inputs = args[0] === "--out" ? args.slice(2) : args;
if (inputs.length === 0 || !out) {
  console.error("usage: shard-times.mts [--out <file>] <vitest json report or query_history answer>...");
  process.exit(2);
}
const root = process.cwd();
const files = timesFrom(
  inputs.map((input) => JSON.parse(readFileSync(input, "utf8"))),
  root,
  (file) => existsSync(path.join(root, file)),
);
writeFileSync(path.join(root, out), `${JSON.stringify({ files }, null, 1)}\n`);
console.log(`${out}: ${Object.keys(files).length} files from ${inputs.length} input(s)`);
