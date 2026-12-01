/**
 * `run_eval`'s report where `aggregate-result.json` is too long to hand back
 * whole (AFK-6026).
 *
 * The CLI writes every grader's `evidence`, the judge's whole input, into the
 * report, so a run's mocked calls appear once per grader that reads them, and
 * a `focus: trace` grader carries the trace besides. One run per arm of
 * `do-todo-loose-end` wrote 194,464 characters on 12 Nov 2026, 90k of it one
 * run's evidence. Cut at the tool's cap, the runs past the first one or two
 * lost their graders and the JSON stopped parsing.
 *
 * So past the cap the tool hands back a summary instead: every case, arm and
 * run, each run's graders without their evidence, and the run's harness calls
 * once, by tool and input, read back out of the evidence of a grader that
 * judged `mock_calls`. Each mocked call is one JSON line there,
 * `{"tool":…,"input":…,"output":…}`. What still overflows is trimmed in every
 * run alike, the calls' outputs first and then their longest strings, so no
 * run is ever dropped for a later one.
 */

/** One mocked call, as a run's `mock_calls` evidence lists it. */
export interface EvalCall {
  tool: string;
  input: unknown;
  output?: string;
}

interface Grader {
  name?: string;
  passed?: boolean;
  weight?: number;
  explanation?: string;
  withOnly?: boolean;
  scored?: boolean;
  judgeVotes?: boolean[];
  evidence?: string;
}

interface Run {
  score?: number;
  passed?: boolean;
  turns?: number;
  costUsd?: number;
  judgeCostUsd?: number;
  durationSeconds?: number;
  startedAt?: string;
  error?: string | null;
  skippedPaidGraders?: boolean;
  aborted?: unknown;
  mocks?: { warnings?: string[]; calls?: unknown };
  graders?: Grader[];
}

interface Case {
  name?: string;
  runsPerCase?: number;
  graders?: { name?: string; type?: string; weight?: number }[];
  arms?: Record<string, Run[] | undefined>;
  advisories?: string[];
  aggregates?: unknown;
}

interface Report {
  startedAt?: string;
  durationSeconds?: number;
  costUsd?: number;
  partial?: boolean;
  partialReason?: string;
  suite?: { ablation?: string };
  cases?: Case[];
  aggregates?: unknown;
}

/** The mocked calls in one grader's evidence, where it is `mock_calls`: none where it is anything else. */
export function callsIn(evidence: string): EvalCall[] {
  const calls: EvalCall[] = [];
  for (const line of evidence.split("\n")) {
    if (!line.startsWith('{"tool":')) continue;
    try {
      const c = JSON.parse(line) as { tool?: unknown; input?: unknown; output?: unknown };
      if (typeof c.tool !== "string") continue;
      calls.push({ tool: c.tool, input: c.input, ...(c.output !== undefined ? { output: typeof c.output === "string" ? c.output : JSON.stringify(c.output) } : {}) });
    } catch {
      // A line cut by the judge's own excerpting: not a call to read.
    }
  }
  return calls;
}

/** A run's calls: the longest list any of its graders was shown, since each `mock_calls` grader sees the same calls. */
function runCalls(run: Run): EvalCall[] | null {
  let best: EvalCall[] | null = null;
  for (const g of run.graders ?? []) {
    if (!g.evidence) continue;
    const calls = callsIn(g.evidence);
    if (calls.length && (!best || calls.length > best.length)) best = calls;
  }
  return best;
}

function summariseRun(run: Run) {
  const calls = runCalls(run);
  return {
    score: run.score,
    passed: run.passed,
    turns: run.turns,
    costUsd: run.costUsd,
    judgeCostUsd: run.judgeCostUsd,
    durationSeconds: run.durationSeconds,
    startedAt: run.startedAt,
    error: run.error ?? null,
    ...(run.skippedPaidGraders ? { skippedPaidGraders: true } : {}),
    ...(run.aborted ? { aborted: run.aborted } : {}),
    ...(run.mocks ? { mocks: { calls: run.mocks.calls, warnings: run.mocks.warnings } } : {}),
    graders: (run.graders ?? []).map((g) => ({
      name: g.name,
      passed: g.passed,
      weight: g.weight,
      explanation: g.explanation,
      ...(g.withOnly ? { withOnly: true } : {}),
      ...(g.scored === false ? { scored: false } : {}),
      ...(g.judgeVotes ? { judgeVotes: g.judgeVotes } : {}),
    })),
    calls: calls ?? "no grader of this run judged mock_calls, so its calls aren't in the report",
  };
}

/** Every string in `v` past `max` characters cut to it, saying how long it was. */
function clip(v: unknown, max: number): unknown {
  if (typeof v === "string") return v.length > max ? `${v.slice(0, max)}… [${v.length} characters]` : v;
  if (Array.isArray(v)) return v.map((x) => clip(x, max));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x, max)]));
  return v;
}

/** The steps the summary is trimmed by, gentlest first: each call's output, then every string in its input. */
const OUTPUT_STEPS = [2_000, 500, 200, 0];
const INPUT_STEPS = [4_000, 2_000, 1_000, 500, 200];

/**
 * The report `run_eval` hands back: the text itself where it fits in `max`
 * characters, and otherwise the summary above, which parses. A text that is
 * not a report is cut as it always was.
 */
export function fitEvalReport(text: string, max: number): string | Record<string, unknown> {
  if (text.length <= max) return text;
  let report: Report;
  try {
    report = JSON.parse(text) as Report;
  } catch {
    report = {};
  }
  if (!report || typeof report !== "object" || !Array.isArray(report.cases)) return `${text.slice(0, max)}\n[cut at ${max} characters]`;
  const cases = report.cases.map((c) => ({
    name: c.name,
    runsPerCase: c.runsPerCase,
    graders: (c.graders ?? []).map((g) => ({ name: g.name, type: g.type, weight: g.weight })),
    arms: Object.fromEntries(Object.entries(c.arms ?? {}).filter(([, runs]) => Array.isArray(runs)).map(([arm, runs]) => [arm, (runs as Run[]).map(summariseRun)])),
    ...(c.advisories ? { advisories: c.advisories } : {}),
    aggregates: c.aggregates,
  }));
  const head = {
    summarised: `aggregate-result.json was ${text.length} characters, past the ${max} run_eval hands back, so this is every run's graders without their evidence, and its harness calls by tool and input, read from a mock_calls grader's evidence`,
    startedAt: report.startedAt,
    durationSeconds: report.durationSeconds,
    costUsd: report.costUsd,
    partial: report.partial,
    ...(report.partialReason ? { partialReason: report.partialReason } : {}),
    ablation: report.suite?.ablation,
    aggregates: report.aggregates,
  };
  const trimmed = (output: number, input: number | null) => ({
    ...head,
    trimmed: `each call's output cut at ${output} characters${input !== null ? `, and every string in its input at ${input}` : ""}`,
    cases: cases.map((c) => ({
      ...c,
      arms: Object.fromEntries(
        Object.entries(c.arms).map(([arm, runs]) => [
          arm,
          runs.map((r) =>
            typeof r.calls === "string"
              ? r
              : { ...r, calls: r.calls.map((call) => ({ tool: call.tool, input: input === null ? call.input : clip(call.input, input), ...(output > 0 && call.output !== undefined ? { output: clip(call.output, output) } : {}) })) },
          ),
        ]),
      ),
    })),
  });
  for (const output of OUTPUT_STEPS) {
    const s = trimmed(output, null);
    if (JSON.stringify(s).length <= max) return s;
  }
  for (const input of INPUT_STEPS) {
    const s = trimmed(0, input);
    if (JSON.stringify(s).length <= max) return s;
  }
  const s = JSON.stringify(trimmed(0, INPUT_STEPS[INPUT_STEPS.length - 1]));
  return `${s.slice(0, max)}\n[cut at ${max} characters]`;
}
