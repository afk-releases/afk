import { describe, expect, it } from "vitest";
import type { CheckRun, LandingGraphStep } from "./domain/chrome-status";
import { landingGraphSteps, pickOutput, runOf, stepsDone, timeLeft, withLiveSince, type UsualTime } from "./landing-graph";
import { shardWords } from "./landing-page-words";

/*
 * AFK-4951: a landing as its page draws it — each step's state, its wait
 * apart from its run, the steps done, the time left and the output the page
 * opens first.
 */

const MIN = 60_000;
const T0 = Date.parse("2026-11-04T10:00:00.000Z");
const at = (min: number) => new Date(T0 + min * MIN).toISOString();
const NOW = T0 + 20 * MIN;

let n = 0;
type Run = Parameters<typeof landingGraphSteps>[0]["runs"][number];
const run = (name: string, state: CheckRun["state"], startMin: number, endMin: number | null, extra: Partial<Run> = {}): Run => ({
  id: `r${++n}`,
  name,
  state,
  output: null,
  startedAt: at(startMin),
  endedAt: endMin === null ? null : at(endMin),
  ...extra,
});
const own = (endMin = 1) => ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"].map((c) => run(c, "passed", 0.5, endMin));

const running = { state: "running" as const, step: "checking: build, e2e", startedAt: at(0), endedAt: null, landedSha: null, result: null };
const steps = (runs: Run[], landing: Parameters<typeof landingGraphSteps>[0]["landing"] = running, usual = new Map<string, UsualTime>()) =>
  landingGraphSteps({ landing, runs, usual, pushTo: "GitHub", now: NOW });
const step = (all: LandingGraphStep[], id: string) => all.find((s) => s.id === id)!;

describe("a landing's steps", () => {
  it("gives each state a step can be in, with its stage and group", () => {
    const all = steps([
      ...own(),
      run("build", "passed", 2, 6, { needs: [] }),
      run("types", "running", 2, null),
      run("suite", "running", 2, null, { waitsFor: "room", waitingSince: at(2) }),
      run("e2e", "running", 2, null, { waitsFor: "needs", waitingSince: at(2), needs: ["build", "deploy"], output: "[afk] waiting for deploy" }),
      run("lint", "failed", 2, 4),
      run("docs", "skipped", 2, 2, { output: "the change touches none of its paths" }),
      run("cache", "passed", 2, 2, { reusedFrom: "abcdef1234567890" }),
    ]);
    expect(all.map((s) => [s.id, s.stage, s.group, s.state])).toEqual([
      ["rebase", "rebase", null, "passed"],
      ["every:secrets", "every", "every", "passed"],
      ["every:tests", "every", "every", "passed"],
      ["every:dependencies", "every", "every", "passed"],
      ["every:long-files", "every", "every", "passed"],
      ["every:shape", "every", "every", "passed"],
      ["every:code-health", "every", "every", "passed"],
      ["check:build", "checks", null, "passed"],
      ["check:types", "checks", null, "running"],
      ["check:suite", "checks", null, "room"],
      ["check:e2e", "checks", null, "need"],
      ["check:lint", "checks", null, "failed"],
      ["check:docs", "checks", null, "not_run"],
      ["check:cache", "checks", null, "reused"],
      ["fast-forward", "main", null, "pending"],
      ["push", "main", null, "pending"],
    ]);
    // A running check ticks from its start; a wait for room or a need is timed apart, with no run time.
    expect(step(all, "check:types")).toMatchObject({ startedAt: at(2), ms: 18 * MIN, waitingSince: null });
    expect(step(all, "check:suite")).toMatchObject({ startedAt: null, ms: null, waitingSince: at(2), waitedMs: 18 * MIN, detail: "waiting for room" });
    expect(step(all, "check:e2e")).toMatchObject({ ms: null, waitedMs: 18 * MIN, needs: ["check:build", "check:deploy"], detail: "waiting for deploy" });
    expect(step(all, "check:build")).toMatchObject({ ms: 4 * MIN });
    expect(step(all, "check:cache")).toMatchObject({ ms: null, detail: "reused from abcdef1" });
    expect(step(all, "rebase")).toMatchObject({ ms: 0.5 * MIN });
    expect(stepsDone(all)).toEqual({ done: 11, total: 16 });
  });

  it("times a check admitted after a wait for room from its admission, its wait apart", () => {
    const s = step(steps([...own(), run("suite", "passed", 9, 15, { waitingSince: at(2) })]), "check:suite");
    expect(s).toMatchObject({ state: "passed", startedAt: at(9), ms: 6 * MIN, waitingSince: at(2), waitedMs: 7 * MIN });
  });

  it("gives a check that ended still waiting for room no run time, and times its wait from its record", () => {
    const s = step(steps([...own(), run("suite", "timed_out", 1, 12, { waitsFor: "room", waitingSince: at(3) })]), "check:suite");
    expect(s).toMatchObject({ state: "failed", startedAt: null, ms: null, waitingSince: at(3), waitedMs: 9 * MIN });
  });

  it("reads a check stopped or interrupted while it waited for room as not run, its wait still apart (AFK-4953)", () => {
    const failed = { state: "failed" as const, step: null, startedAt: at(0), endedAt: at(12), landedSha: null, result: null };
    const all = steps([...own(), run("types", "failed", 2, 12), run("suite", "stopped", 1, 12, { waitsFor: "room", waitingSince: at(3) }), run("e2e", "interrupted", 1, 12, { waitsFor: "room", waitingSince: at(4) })], failed);
    expect(step(all, "check:types")).toMatchObject({ state: "failed" });
    expect(step(all, "check:suite")).toMatchObject({ state: "not_run", startedAt: null, ms: null, waitingSince: at(3), waitedMs: 9 * MIN, detail: "stopped: another check failed first" });
    expect(step(all, "check:e2e")).toMatchObject({ state: "not_run", waitingSince: at(4), waitedMs: 8 * MIN, detail: "interrupted" });
  });

  it("counts only the shards that failed where another shard was stopped waiting for room (AFK-4953)", () => {
    const failed = { state: "failed" as const, step: null, startedAt: at(0), endedAt: at(12), landedSha: null, result: null };
    const shard = (index: number, state: CheckRun["state"], extra: Partial<Run> = {}) => run("suite", state, 2, 12, { shard: { index, count: 2 }, ...extra });
    const all = steps([...own(), shard(1, "failed"), shard(2, "stopped", { waitsFor: "room", waitingSince: at(2) })], failed);
    expect(all.filter((s) => s.group === "check:suite").map((s) => s.state)).toEqual(["failed", "not_run"]);
    expect(shardWords(all.filter((s) => s.group === "check:suite"))).toBe("1 failed");
  });

  it("tells the lander's own checks from the repo's check of the same name", () => {
    const all = steps([...own(), run("tests", "running", 3, null)]);
    expect(step(all, "every:tests")).toMatchObject({ state: "passed", group: "every" });
    expect(step(all, "check:tests")).toMatchObject({ state: "running", group: null });
  });

  it("gives each shard of a sharded check a step of its own, grouped under the check, and a need on it a need on each shard (AFK-4129)", () => {
    const shard = (index: number, state: CheckRun["state"], end: number | null) => run("suite", state, 2, end, { shard: { index, count: 2 } });
    const all = steps([...own(), shard(2, "running", null), shard(1, "passed", 6), run("e2e", "running", 2, null, { waitsFor: "needs", needs: ["suite"] })]);
    expect(all.filter((s) => s.stage === "checks").map((s) => [s.id, s.label, s.group, s.state, s.needs])).toEqual([
      ["check:suite#1", "suite 1 of 2", "check:suite", "passed", []],
      ["check:suite#2", "suite 2 of 2", "check:suite", "running", []],
      ["check:e2e", "e2e", null, "need", ["check:suite#1", "check:suite#2"]],
    ]);
  });

  it("draws only the runs of the attempt a landing ended on, each lander check once, where an earlier one was set aside (AFK-8241)", () => {
    const LANDER = ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"];
    // Its first attempt, on a base that moved, failed `tests` (the lander's) and `lint` (the repo's); its last passed everything.
    const first = [...LANDER.map((c) => run(c, c === "tests" ? "failed" : "passed", 0.5, 1, { sha: "s1" })), run("lint", "failed", 2, 3, { sha: "s1" }), run("suite", "passed", 2, 4, { sha: "s1" })];
    const last = [...LANDER.map((c) => run(c, "passed", 5.5, 6, { sha: "s2" })), run("suite", "passed", 7, 9, { sha: "s2" })];
    const runs = [...first, ...last];
    const landed = { ...running, state: "landed" as const, endedAt: at(10), landedSha: "s3", result: { checkedOn: { sha: "s2" }, checkedAgain: [{ shas: ["s1"], carried: ["ahead"], moved: null }] } };
    const all = steps(runs, landed);
    expect(all.filter((s) => s.stage === "every" || s.stage === "checks").map((s) => [s.id, s.state])).toEqual([
      ...LANDER.map((c) => [`every:${c}`, "passed"]),
      ["check:suite", "passed"],
    ]);
    // Its rebase ended at the first run of any attempt.
    expect(step(all, "rebase").ms).toBe(0.5 * MIN);
    expect(pickOutput(landed, all, runs, null)).toBe("check:suite");
    for (const s of all.filter((s) => s.stage === "every" || s.stage === "checks")) expect(last).toContain(runOf(s, landed, runs));
  });

  it("shows the lander's scan of the commit a hand-back landed as its secrets step, in the shape of landing b0692431 (AFK-10645)", () => {
    const LANDER = ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"];
    // An attempt set aside on a base that moved: its checks, then its hand-back's scan, both recorded on the attempt.
    const first = [...LANDER.map((c) => run(c, "passed", 0.5, 1, { sha: "s1" })), run("copies", "passed", 1, 2, { sha: "s1" }), run("secrets", "passed", 3, 3.2, { sha: "s1b" })];
    // Its last attempt's checks, `copies` handing back a file; then the lander's scan of the commit it committed and landed.
    const last = [...LANDER.map((c) => run(c, "passed", 4, 4.2, { sha: "s2" })), run("copies", "passed", 4.5, 6, { sha: "s2" }), run("suite", "passed", 4.5, 9, { sha: "s2" })];
    const scan = run("secrets", "passed", 9.5, 9.7, { sha: "s3" });
    const runs = [...first, ...last, scan];
    const landed = { ...running, state: "landed" as const, endedAt: at(10), landedSha: "s3", result: { checkedOn: { sha: "s2" }, checkedAgain: [{ shas: ["s1", "s1b"], carried: ["ahead"], moved: "ahead" }] } };
    const all = steps(runs, landed);
    expect(all.filter((s) => s.stage === "every" || s.stage === "checks").map((s) => s.id)).toEqual([...LANDER.map((c) => `every:${c}`), "check:copies", "check:suite"]);
    expect(runOf(step(all, "every:secrets"), landed, runs)).toBe(scan);
    expect(step(all, "every:secrets").startedAt).toBe(at(9.5));
    expect(pickOutput(landed, all, runs, null)).toBe("every:secrets");
  });

  it("lists a queued landing's lander steps as pending, and none of the repo's checks", () => {
    const all = steps([], { ...running, state: "queued", step: null, startedAt: null });
    expect(all.map((s) => [s.id, s.state])).toEqual([
      ["rebase", "pending"],
      ["every:secrets", "pending"],
      ["every:tests", "pending"],
      ["every:dependencies", "pending"],
      ["every:long-files", "pending"],
      ["every:shape", "pending"],
      ["every:code-health", "pending"],
      ["fast-forward", "pending"],
      ["push", "pending"],
    ]);
  });

  it("reads a landing that ended short of its push as not run past where it ended, and one that landed as passed, with the deploy its record kept", () => {
    const failed = steps([...own(), run("lint", "failed", 2, 4)], { ...running, state: "failed", endedAt: at(4) });
    expect(["fast-forward", "push"].map((id) => step(failed, id).state)).toEqual(["not_run", "not_run"]);
    expect(failed.some((s) => s.id === "restart")).toBe(false);
    const landed = steps([...own(), run("lint", "passed", 2, 4)], { ...running, state: "landed", endedAt: at(5), landedSha: "abc", result: { restart: { state: "restarted", endedAt: at(6) } } });
    expect(["fast-forward", "push", "restart"].map((id) => step(landed, id).state)).toEqual(["passed", "passed", "passed"]);
    expect(step(landed, "restart").ms).toBe(MIN);
  });
});

/** A usual time as every run ran, with no kind's apart. */
const asRan = (ms: number): UsualTime => ({ ms, selected: null, whole: null });

describe("a landing's time left", () => {
  const usual = new Map([
    ["secrets", asRan(MIN)],
    ["tests", asRan(MIN)],
    ["dependencies", asRan(MIN)],
    ["long-files", asRan(MIN)],
    ["shape", asRan(MIN)],
    ["build", asRan(5 * MIN)],
    ["e2e", asRan(10 * MIN)],
    ["types", asRan(3 * MIN)],
  ]);

  it("is the latest expected end of the checks still to finish: a need's waiter after its need, an overdue check ending now", () => {
    // build started at 18 and usually takes 5: ends at 23; e2e waits for it and takes 10: ends at 33.
    const all = steps([...own(), run("build", "running", 18, null), run("e2e", "running", 2, null, { waitsFor: "needs", waitingSince: at(2), needs: ["build"] })], running, usual);
    expect(timeLeft(running, all, NOW)).toBe(13 * MIN);
    // types started at 2 and usually takes 3: overdue, so it ends now and adds nothing.
    const overdue = steps([...own(), run("types", "running", 2, null)], running, usual);
    expect(timeLeft(running, overdue, NOW)).toBe(0);
  });

  it("is absent while any check waits for room", () => {
    const all = steps([...own(), run("build", "running", 18, null), run("types", "running", 1, null, { waitsFor: "room", waitingSince: at(1) })], running, usual);
    expect(timeLeft(running, all, NOW)).toBeNull();
  });

  it("is absent while a check still to finish has no usual time", () => {
    const all = steps([...own(), run("build", "running", 18, null), run("new", "running", 19, null)], running, usual);
    expect(timeLeft(running, all, NOW)).toBeNull();
  });
});

describe("a step's usual time by its run's kind (AFK-11880)", () => {
  const usual = new Map([["suite", { ms: 6 * MIN, selected: 2 * MIN, whole: 8 * MIN }]]);
  const suite = (all: LandingGraphStep[]) => step(all, "check:suite").usualMs;

  it("reads selected runs for a run that said it selected, and whole runs for one that said it ran whole", () => {
    expect(suite(steps([...own(), run("suite", "running", 18, null, { selection: { selected: 120, of: 1988 } })], running, usual))).toBe(2 * MIN);
    expect(suite(steps([...own(), run("suite", "running", 18, null, { selection: { selected: null, of: 1988 } })], running, usual))).toBe(8 * MIN);
  });

  it("reads every run as they ran until its line says which, and where its own kind has no median", () => {
    expect(suite(steps([...own(), run("suite", "running", 18, null)], running, usual))).toBe(6 * MIN);
    const noSelected = new Map([["suite", { ms: 6 * MIN, selected: null, whole: 8 * MIN }]]);
    expect(suite(steps([...own(), run("suite", "running", 18, null, { selection: { selected: 120, of: 1988 } })], running, noSelected))).toBe(6 * MIN);
  });

  it("carries what the run said it ran to its step, with the path a whole line names (AFK-11886)", () => {
    expect(step(steps([...own(), run("suite", "running", 18, null, { selection: { selected: 120, of: 1988 } })], running, usual), "check:suite").selection).toEqual({ selected: 120, of: 1988, since: null });
    const whole = run("suite", "passed", 18, 19, { selection: { selected: null, of: 1988 }, output: "[afk] whole: 1,988 test files, since src/test-setup.ts (the test setup loads it)\n ✓ a" });
    expect(step(steps([...own(), whole], running, usual), "check:suite").selection).toEqual({ selected: null, of: 1988, since: "src/test-setup.ts" });
    expect(step(steps([...own(), run("suite", "running", 18, null)], running, usual), "check:suite").selection).toBeNull();
  });

  it("reads the shown running step's whole path from its live tail, its stored output being empty until it ends (AFK-11886)", () => {
    const all = steps([...own(), run("suite", "running", 18, null, { selection: { selected: null, of: 1988 } })], running, usual);
    const tail = "[afk] whole: 1,988 test files, since package.json (a package)\n";
    expect(step(withLiveSince(all, "check:suite", tail), "check:suite").selection).toEqual({ selected: null, of: 1988, since: "package.json" });
    expect(step(withLiveSince(all, "check:types", tail), "check:suite").selection?.since).toBeNull();
    expect(withLiveSince(all, "check:suite", null)).toBe(all);
  });

  it("gives the time left from the selected median once the run is marked selected", () => {
    // suite started at 18 and selected runs usually take 2: ends at 20, so 0 left at NOW (20); as they ran it would end at 24.
    const marked = steps([...own(), run("suite", "running", 18, null, { selection: { selected: 120, of: 1988 } })], running, usual);
    const unmarked = steps([...own(), run("suite", "running", 18, null)], running, usual);
    expect(timeLeft(running, unmarked, NOW)! - timeLeft(running, marked, NOW)!).toBe(4 * MIN);
  });
});

describe("which output a landing's page opens first", () => {
  it("is the step asked for, else the failed check, else the running check that started first, and once landed the check that ended last", () => {
    const runs = [...own(), run("types", "running", 5, null), run("suite", "running", 3, null), run("e2e", "running", 1, null, { waitsFor: "room" })];
    expect(pickOutput(running, steps(runs), runs, "check:types")).toBe("check:types");
    expect(pickOutput(running, steps(runs), runs, "check:nothing")).toBe("check:suite");
    const failing = [...runs, run("lint", "failed", 6, 7)];
    expect(pickOutput(running, steps(failing), failing, null)).toBe("check:lint");
    const landedRuns = [...own(1), run("types", "passed", 2, 9), run("suite", "passed", 2, 14), run("docs", "skipped", 2, 2)];
    const landed = { ...running, state: "landed" as const, endedAt: at(15), landedSha: "abc" };
    expect(pickOutput(landed, steps(landedRuns, landed), landedRuns, null)).toBe("check:suite");
    expect(pickOutput({ state: "queued" }, steps([], { ...running, state: "queued" }), [], null)).toBeNull();
  });
});
