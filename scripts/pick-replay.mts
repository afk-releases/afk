/**
 * A pool backtest (AFK-12489): replays every stretch of a dataset through a
 * model of the pool that calls the real account pick, and prints what the
 * run reports (`src/lib/pick-replay/`). The dataset is extracted from a
 * hub's store into the Do's own scratch (`src/lib/pick-replay/data.ts` says
 * its shape) and names other clients' work, so it never enters the repo.
 *
 *   node --import tsx scripts/pick-replay.mts <dataset.json> [--ceilings then|none]
 *
 * `--ceilings then` (the default) holds each member's ceiling as the pool's
 * changes set it; `none` holds every ceiling at 100%. The report is JSON on
 * stdout. Another pick runs through the same model by calling `backtest`
 * with it.
 */
import { readFileSync } from "node:fs";
import { backtest } from "../src/lib/pick-replay/backtest";
import type { Dataset } from "../src/lib/pick-replay/data";

const args = process.argv.slice(2);
const at = args.indexOf("--ceilings");
const ceilings = at >= 0 ? args[at + 1] : "then";
const file = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--ceilings");
if (!file || (ceilings !== "then" && ceilings !== "none")) {
  console.error("usage: pick-replay.mts <dataset.json> [--ceilings then|none]");
  process.exit(2);
}
const data = JSON.parse(readFileSync(file, "utf8")) as Dataset;
console.log(JSON.stringify(backtest(data, { ceilings }), null, 2));
