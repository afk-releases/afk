/**
 * A pool backtest (AFK-12489): replays every stretch of a dataset through a
 * model of the pool that calls the real account pick, and prints what the
 * run reports (`src/lib/pick-replay/`). The dataset is extracted from a
 * hub's store into the Do's own scratch (`src/lib/pick-replay/data.ts` says
 * its shape) and names other clients' work, so it never enters the repo.
 *
 *   node --import tsx scripts/pick-replay.mts <dataset.json> [--ceilings then|none] [--margin <m> --recent <minutes>]
 *
 * `--ceilings then` (the default) holds each member's ceiling as the pool's
 * changes set it; `none` holds every ceiling at 100%. The report is JSON on
 * stdout. With `--margin` and `--recent` it runs the reservation at that
 * setting (AFK-12490, `reservation.ts`) as well as today's pick, and prints
 * both reports and the reservation's bars against today's.
 */
import { readFileSync } from "node:fs";
import { backtest } from "../src/lib/pick-replay/backtest";
import type { Dataset } from "../src/lib/pick-replay/data";
import { barsOf } from "../src/lib/pick-replay/report";
import { reservationPick } from "../src/lib/pick-replay/reservation";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const FLAGS = ["--ceilings", "--margin", "--recent"];
const ceilings = flag("--ceilings") ?? "then";
const margin = flag("--margin");
const recent = flag("--recent");
const file = args.find((a, i) => !a.startsWith("--") && !FLAGS.includes(args[i - 1]));
if (!file || (ceilings !== "then" && ceilings !== "none") || (margin === undefined) !== (recent === undefined)) {
  console.error("usage: pick-replay.mts <dataset.json> [--ceilings then|none] [--margin <m> --recent <minutes>]");
  process.exit(2);
}
const data = JSON.parse(readFileSync(file, "utf8")) as Dataset;
const today = backtest(data, { ceilings });
if (margin === undefined) {
  console.log(JSON.stringify(today, null, 2));
} else {
  const tuning = { margin: Number(margin), recentMs: Number(recent) * 60_000 };
  const run = backtest(data, { ceilings, pick: reservationPick(tuning) });
  console.log(JSON.stringify({ tuning, today, reservation: run, bars: barsOf(today, run) }, null, 2));
}
