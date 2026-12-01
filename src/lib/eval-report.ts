/**
 * What `claude plugin eval` leaves behind, and what the ledger takes from it
 * (AFK-320).
 *
 * The CLI writes `aggregate-result.json` into its output directory when the
 * run ends — including when it ends at the cost ceiling. `scripts/eval.ts`
 * reads that file and posts what these functions pull out of it. The parsing
 * lives here rather than in the script so that it can be tested against the
 * real reports without spending $24 to make one.
 *
 * **Take the top-level `costUsd` and nothing else.** Measured on two real
 * runs on 2026-09-19 (AFK-302): the top-level figure equals the sum of the
 * per-run `costUsd` exactly — 23.6606 on a pilot, 76.1074 on a sweep — and
 * `judgeCostUsd` is *inside* each run's figure, not beside it. Adding the
 * judge's $1.07 to a pilot's $23.66 counts it twice. `run.costUsd −
 * run.judgeCostUsd` is the agent's own cost if it is ever shown split: a
 * breakdown, never an addition.
 */

/** One agent run of one case, in one arm. Only the money is read here. */
interface EvalRun {
  costUsd?: number;
  judgeCostUsd?: number;
}

interface EvalCase {
  name?: string;
  arms?: Record<string, EvalRun[]>;
}

/** `aggregate-result.json`, as much of it as the ledger looks at. */
export interface EvalReport {
  schemaVersion?: number;
  startedAt?: string;
  durationSeconds?: number;
  /** The whole run's spend, judge included. */
  costUsd?: number;
  /** True when the cost ceiling aborted it. The cost is still real. */
  partial?: boolean;
  suite?: {
    ablation?: string;
    plugins?: { name?: string }[];
  };
  cases?: EvalCase[];
}

/** What the wrapper posts: one run, one row. */
export interface EvalSpend {
  costUsd: number;
  /** The report's own `startedAt` — when the money began being spent. */
  startedAt: string;
  label: string;
  partial: boolean;
}

/**
 * Read a report, or say why it is not one.
 *
 * `after` is the instant the wrapper started the CLI: a report older than
 * that is a previous run's, and posting it would charge this run's session
 * for somebody else's dollars. The wrapper passes its own `--output-dir`, so
 * the directory is fresh and this can only bite where a caller pointed
 * `--output-dir` at a folder that already held a report — which is exactly
 * why it is checked rather than assumed away.
 *
 * **It is checked to the minute and not to the millisecond**, which the first
 * end-to-end run of the wrapper taught: the CLI stamps `startedAt` off its
 * own clock at a moment of its own choosing, and nothing promises it is later
 * than the instant we spawned it — a report stamped to whole seconds is
 * *earlier* than a wrapper that started 400ms into that second. The thing
 * being caught is a report from a previous run, which is minutes or hours
 * old, never half a second.
 */
const STALE_GRACE_MS = 60_000;

export function readEvalReport(
  json: string,
  after?: Date,
): { report: EvalReport; spend: EvalSpend } | { error: string } {
  let report: EvalReport;
  try {
    report = JSON.parse(json) as EvalReport;
  } catch {
    return { error: "the report is not JSON" };
  }
  if (!report || typeof report !== "object") return { error: "the report is not an object" };
  const cost = report.costUsd;
  if (typeof cost !== "number" || !Number.isFinite(cost)) {
    return { error: "the report carries no costUsd" };
  }
  const startedAt = typeof report.startedAt === "string" ? report.startedAt : null;
  if (!startedAt || Number.isNaN(Date.parse(startedAt))) {
    return { error: "the report carries no usable startedAt" };
  }
  if (after && Date.parse(startedAt) < after.getTime() - STALE_GRACE_MS) {
    return { error: `the report is from an earlier run (started ${startedAt})` };
  }
  return {
    report,
    spend: {
      costUsd: cost,
      startedAt: new Date(startedAt).toISOString(),
      label: evalLabel(report),
      partial: report.partial === true,
    },
  };
}

/**
 * What the row says it was, read beside its dollars on the Spend screen's
 * Other tab: `afk · 6 cases, 36 runs · with-without · partial`.
 *
 * **Runs are counted from the arms that are actually in the report**, not
 * from each case's `runsPerCase`, so a sweep the ceiling aborted explains its
 * smaller figure instead of claiming runs nobody paid for. Every other
 * ingredient the report offers — the suite root, the judge model, the
 * duration — explains nothing about the cost, so none of them is here.
 */
export function evalLabel(report: EvalReport): string {
  const suite = report.suite?.plugins?.map((p) => p.name).filter(Boolean).join(", ");
  const cases = report.cases ?? [];
  const runs = cases.reduce(
    (n, c) => n + Object.values(c.arms ?? {}).reduce((m, arm) => m + (arm?.length ?? 0), 0),
    0,
  );
  const parts = [
    `${suite || "eval"} · ${plural(cases.length, "case")}, ${plural(runs, "run")}`,
  ];
  if (report.suite?.ablation) parts.push(report.suite.ablation);
  if (report.partial === true) parts.push("partial");
  return parts.join(" · ");
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
