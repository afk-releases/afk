import { describe, expect, it } from "vitest";
import { evalLabel, readEvalReport, type EvalReport } from "./eval-report";

/**
 * What the ledger takes out of `aggregate-result.json` (AFK-320).
 *
 * Every figure below is off a real report. Seven pilot reports and two sweeps
 * were read on 2026-09-16 and 2026-09-19; the reports themselves live in
 * session scratchpads under `/private/tmp` and will not last, so what they
 * proved is written down here instead of committed as a fixture.
 */

/** The shape the CLI writes, with only the fields anything here reads. */
function report(over: Partial<EvalReport> = {}): EvalReport {
  return {
    schemaVersion: 1,
    startedAt: "2026-09-16T12:06:05.592Z",
    durationSeconds: 527,
    costUsd: 6.306087,
    partial: false,
    suite: { ablation: "with-without", plugins: [{ name: "afk" }] },
    cases: [
      { name: "do-todo-loose-end", arms: { with: [run()], without: [run()] } },
      { name: "do-todo-small-change", arms: { with: [run()], without: [run()] } },
    ],
    ...over,
  };
}

const run = () => ({ costUsd: 1.862954, judgeCostUsd: 0.037368 });

const read = (r: EvalReport, after?: Date) => readEvalReport(JSON.stringify(r), after);

describe("what an eval run cost", () => {
  /* The one number that matters, and the trap beside it. Measured on two real
     runs on 2026-09-19: the top-level costUsd equals the sum of the per-run
     costUsd exactly (23.6606 on a pilot, 76.1074 on a sweep) and judgeCostUsd
     is INSIDE each run's figure — 1.0738 and 3.1465 of those totals. Adding
     it would count the judge twice. */
  it("is the report's own top-level figure, judge included", () => {
    const got = read(report());
    expect("spend" in got && got.spend.costUsd).toBe(6.306087);
  });

  /* pilot5, 2026-09-16: the ceiling stopped it and it still cost $2.71. The
     ceiling is checked before each run launches rather than before the first,
     so there is no aborted run that spent nothing — which is why a wrapper
     that treated exit 2 as "nothing happened" would be wrong every time. */
  it("records a partial run's cost rather than discarding it", () => {
    const got = read(report({ partial: true, costUsd: 2.7083895 }));
    expect("spend" in got && got.spend).toMatchObject({ costUsd: 2.7083895, partial: true });
  });

  /* Three of the seven pilots cost exactly nothing, every run having errored
     before it spent. That is a readable report with no row in it, not a
     broken one — the wrapper says so and writes nothing. */
  it("reads a run that cost nothing as a run that cost nothing", () => {
    const got = read(report({ costUsd: 0 }));
    expect("spend" in got && got.spend.costUsd).toBe(0);
  });

  it("refuses a report with no cost in it", () => {
    expect(read(report({ costUsd: undefined }))).toEqual({
      error: "the report carries no costUsd",
    });
  });

  it("refuses something that is not a report at all", () => {
    expect(readEvalReport("<!doctype html>")).toEqual({ error: "the report is not JSON" });
  });

  it("refuses a report with no usable startedAt", () => {
    expect(read(report({ startedAt: "some time on Tuesday" }))).toEqual({
      error: "the report carries no usable startedAt",
    });
  });

  /* The guard the fresh output directory cannot give: a caller who points
     --output-dir at a folder that already holds a report. Posting that one
     would charge this run's session for a previous run's dollars. */
  it("refuses a report older than the run that asked for it", () => {
    const got = read(report(), new Date("2026-09-17T00:00:00.000Z"));
    expect("error" in got && got.error).toContain("earlier run");
  });

  it("takes a report written after the run began", () => {
    const got = read(report(), new Date("2026-09-16T12:00:00.000Z"));
    expect("spend" in got).toBe(true);
  });

  /* To the minute and not to the millisecond, which the wrapper's first
     end-to-end run taught: the CLI stamps startedAt off its own clock and
     nothing promises it is later than the instant we spawned it — a report
     stamped to whole seconds is *earlier* than a wrapper that started 400ms
     into that second, and the guard refused a report it had just caused to
     be written. What it is catching is a previous run's report, which is
     minutes or hours old. */
  it("does not mistake a clock rounding for a previous run", () => {
    const got = read(report(), new Date("2026-09-16T12:06:05.992Z"));
    expect("spend" in got).toBe(true);
  });
});

describe("what the row says it was", () => {
  /* Read beside the dollars on the Spend screen's Other tab, so it carries
     what was paid for and nothing that explains none of it — not the suite
     root, not the judge model, not the duration. */
  it("names the suite, the cases, the runs and the ablation", () => {
    expect(evalLabel(report())).toBe("afk · 2 cases, 4 runs · with-without");
  });

  /* Runs are counted from the arms actually in the report, never from each
     case's runsPerCase: an aborted sweep should explain its smaller figure
     rather than claim runs nobody paid for. */
  it("counts the runs that are there, not the runs that were planned", () => {
    const aborted = report({
      partial: true,
      cases: [{ name: "do-todo-loose-end", arms: { with: [run()], without: [] } }],
    });
    expect(evalLabel(aborted)).toBe("afk · 1 case, 1 run · with-without · partial");
  });

  it("still says something when the report names no plugin", () => {
    expect(evalLabel(report({ suite: {} }))).toBe("eval · 2 cases, 4 runs");
  });
});
