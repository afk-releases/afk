import { describe, expect, it } from "vitest";
import { callsIn, fitEvalReport } from "./eval-summary";

/**
 * `run_eval`'s report past its cap (AFK-6026). The shapes are the CLI's own,
 * as one run per arm of `do-todo-loose-end` wrote them on 12 Nov 2026: a
 * `mock_calls` grader's evidence is one JSON line per mocked call, and a
 * `focus: trace` grader's is the trace, tens of thousands of characters.
 */

const call = (tool: string, input: unknown, output: string) => JSON.stringify({ tool: `mcp__harness__${tool}`, input, output });

function run(n: number) {
  const calls = [
    call("read_todo", { todo_id: "DOVE-8" }, "x".repeat(6_000)),
    call("ask_questions", { questions: [{ question: `run ${n}: sections() drops every note past the 20th`, loose_end: true, draft: { title: `Digest drops notes past the 20th (run ${n})` } }] }, '{"answers":[]}'),
    call("close_todo", { todo_id: "DOVE-8", outcome: "done" }, "{}"),
  ].join("\n");
  return {
    score: 0.86,
    passed: false,
    turns: 40,
    costUsd: 0.5,
    judgeCostUsd: 0.01,
    error: null,
    tracePath: "/tmp/claude-eval/out/trace.jsonl",
    skippedPaidGraders: false,
    mocks: { servers: [{ server: "harness", kind: "standalone", tools: [] }], warnings: [], calls: { total: 3, errors: 0, unmocked: [] } },
    graders: [
      { name: "accounts-for-the-loose-end", passed: true, weight: 2, explanation: "judge votes: PASS PASS PASS", withOnly: false, judgeVotes: [true, true, true], evidence: calls },
      { name: "titles-the-defect-by-what-is-wrong", passed: true, weight: 1, explanation: "judge votes: PASS PASS PASS", withOnly: false, judgeVotes: [true, true, true], evidence: calls },
      { name: "closes-the-todo-last", passed: true, weight: 1, explanation: "judge votes: PASS PASS PASS", withOnly: false, judgeVotes: [true, true, true], evidence: `{"type":"system","subtype":"init"}\n${"t".repeat(50_000)}` },
      { name: "grills-before-building", passed: false, weight: 1, explanation: "pattern found (expected absent)", withOnly: false },
    ],
  };
}

function report(perArm: number) {
  return {
    schemaVersion: 1,
    startedAt: "2026-11-12T08:02:42.000Z",
    durationSeconds: 150,
    costUsd: 3,
    partial: false,
    suite: { ablation: "with-without", plugins: [{ name: "afk" }] },
    cases: [
      {
        name: "do-todo-loose-end",
        runsPerCase: perArm,
        promptMarkdown: "Use the afk:do-todo skill to do DOVE-8.",
        graders: [{ name: "accounts-for-the-loose-end", type: "llm", weight: 2, graderMarkdown: "g".repeat(2_000), config: { focus: "mock_calls" } }],
        arms: { with: Array.from({ length: perArm }, (_, i) => run(i + 1)), without: Array.from({ length: perArm }, (_, i) => run(perArm + i + 1)) },
        aggregates: { score: 0.86, passRate: 0, scoreWithout: 0.79, delta: 0.07 },
      },
    ],
    aggregates: { casesTotal: 1, casesPassed: 0, overallScore: 0.86, overallPassRate: 0, meanDelta: 0.07 },
  };
}

type Summary = { summarised: string; cases: { arms: Record<string, { graders: { name: string; evidence?: string }[]; calls: { tool: string; input: { questions?: { draft: { title: string } }[] }; output?: string }[] }[]> }[] };

describe("run_eval's report", () => {
  it("comes back whole where it fits", () => {
    const text = JSON.stringify(report(1));
    expect(fitEvalReport(text, 1_000_000)).toBe(text);
  });

  /* Three runs per arm is about 350k here, as a real 3-per-arm run is past the cap. */
  it("past the cap, keeps every run's graders and harness calls, and parses", () => {
    const text = JSON.stringify(report(3));
    expect(text.length).toBeGreaterThan(200_000);
    const got = fitEvalReport(text, 200_000);
    expect(typeof got).toBe("object");
    expect(JSON.stringify(got).length).toBeLessThanOrEqual(200_000);
    const s = got as unknown as Summary;
    expect(s.summarised).toContain(`${text.length} characters`);
    const runs = [...s.cases[0].arms.with, ...s.cases[0].arms.without];
    expect(runs).toHaveLength(6);
    runs.forEach((r, i) => {
      expect(r.graders.map((g) => g.name)).toEqual(["accounts-for-the-loose-end", "titles-the-defect-by-what-is-wrong", "closes-the-todo-last", "grills-before-building"]);
      expect(r.graders.every((g) => g.evidence === undefined)).toBe(true);
      expect(r.calls.map((c) => c.tool)).toEqual(["mcp__harness__read_todo", "mcp__harness__ask_questions", "mcp__harness__close_todo"]);
      expect(r.calls[1].input.questions?.[0].draft.title).toBe(`Digest drops notes past the 20th (run ${i + 1})`);
    });
  });

  /* The last run gives up nothing the first keeps: every run is trimmed alike. */
  it("trims every run alike, outputs first, where the summary is still too long", () => {
    const got = fitEvalReport(JSON.stringify(report(3)), 8_000) as unknown as Summary & { trimmed: string };
    expect(typeof got).toBe("object");
    expect(got.trimmed).toMatch(/output cut at \d+ characters/);
    const runs = [...got.cases[0].arms.with, ...got.cases[0].arms.without];
    expect(runs).toHaveLength(6);
    expect(new Set(runs.map((r) => r.calls[0].output ?? ""))).toHaveLength(1);
    expect(runs[5].calls[1].input.questions?.[0].draft.title).toBe("Digest drops notes past the 20th (run 6)");
  });

  it("says so where no grader of a run judged its mocked calls", () => {
    const r = report(3);
    for (const arm of Object.values(r.cases[0].arms)) for (const x of arm) x.graders = x.graders.filter((g) => !g.evidence?.startsWith('{"tool"'));
    const got = fitEvalReport(JSON.stringify(r), 50_000) as unknown as { cases: { arms: { with: { calls: unknown }[] } }[] };
    expect(got.cases[0].arms.with[0].calls).toMatch(/no grader of this run judged mock_calls/);
  });

  it("cuts a text that is not a report as before", () => {
    expect(fitEvalReport("x".repeat(30), 10)).toBe("xxxxxxxxxx\n[cut at 10 characters]");
  });
});

describe("the mocked calls in a grader's evidence", () => {
  it("reads one call a line, and skips a line the judge's excerpt cut", () => {
    const evidence = [call("read_todo", { todo_id: "DOVE-8" }, "{}"), '{"tool":"mcp__harness__add_todo","input":{"title":"Dig', call("close_todo", { todo_id: "DOVE-8" }, "{}")].join("\n");
    expect(callsIn(evidence).map((c) => c.tool)).toEqual(["mcp__harness__read_todo", "mcp__harness__close_todo"]);
  });

  it("finds none in a trace", () => {
    expect(callsIn('{"type":"system","subtype":"init"}\n{"type":"assistant"}')).toEqual([]);
  });
});
