import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitGraphs } from "./graph.mts";
import { judgeFile } from "./replay-judge.mts";
import { checksAt, FAIL_LINE, failingOf, holds, movedAt, queries, replayFailed, replayLandings, rowsOf, selectAt, shareOf, summaryOf, withHead, type FailedRun, type Inputs, type Landing } from "./replay.mts";

/** A run's stored output, as the lander keeps it: its head cut, the failed tests and summary at its tail. */
const OUTPUT = [
  "…(cut)… ✓ |app| src/lib/one.test.ts (3 tests) 812ms",
  " ❯ |app| src/lib/two.test.ts (4 tests | 1 failed) 912ms",
  "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯",
  "",
  " FAIL  |app| src/lib/two.test.ts > a case > fails",
  "AssertionError: expected 1 to be 2",
  " FAIL  |app| src/lib/two.test.ts > a case > fails",
  " FAIL  |app| scripts/three.test.ts > another",
  " FAIL  |app| src/app/api/todos/[id]/route.test.ts > a route",
  " ❯ src/lib/four.test.ts:115:98",
  'This error originated in "src/lib/five.test.ts" test file.',
  " ❯ src/lib/helper.ts:3:1",
  "",
  " Test Files  2 failed | 1184 passed | 36 skipped (1222)",
].join("\n");

describe("what the replay reads of a run's stored output", () => {
  it("takes each failing test file once, from its FAIL line, its own ❯ line, a stack frame in it or an unhandled error it began, and the count the summary gives", () => {
    expect(failingOf(OUTPUT)).toEqual({ files: ["scripts/three.test.ts", "src/app/api/todos/[id]/route.test.ts", "src/lib/five.test.ts", "src/lib/four.test.ts", "src/lib/two.test.ts"], count: 2 });
  });

  it("gives no count where the summary went with a cut tail", () => {
    expect(failingOf(OUTPUT.split("\n").slice(0, 5).join("\n"))).toEqual({ files: ["src/lib/two.test.ts"], count: null });
  });

  it("reads query_history's answer as rows by its columns", () => {
    expect(rowsOf({ columns: ["a", "b"], rows: [[1, "x"]] })).toEqual([{ a: 1, b: "x" }]);
    expect(rowsOf([{ a: 1 }])).toEqual([{ a: 1 }]);
  });

  it("prints the two reads of the store for the window it is given", () => {
    const [failed, landings] = queries("2026-11-15", "2026-11-30");
    expect(failed).toContain("c.started_at >= '2026-11-15' and c.started_at < '2026-11-30'");
    expect(failed).toContain(`regexp_matches(c.output, '${FAIL_LINE.source.replace(" {2}", "  ")}', 'g')`);
    expect(failed).toContain("l.request::jsonb->'confirm'->'paths' paths");
    expect(landings).toContain("l.created_at >= '2026-11-15'");
  });
});

const landing = (over: Partial<Landing>): Landing => ({ id: "l1", ref: "AFK-1", created_at: "2026-11-15T10:00:00Z", state: "failed", landed_sha: null, paths: ["src/a.ts"], suite: ["failed@2026-11-15 10:01:00+00"], base: "b", ...over });
const run = (over: Partial<FailedRun>): FailedRun => ({ run: "r1", landing: "l1", ref: "AFK-1", started_at: "2026-11-15T10:01:00Z", files: ["src/a.test.ts"], nfailed: "1", paths: ["src/a.ts"], base: "b", later: null, ...over });

describe("how a failing file is judged", () => {
  it("is a flake where the same landing's suite passed when it ran again", () => {
    const l = landing({ suite: ["failed@2026-11-15 10:01:00+00", "passed@2026-11-15 10:20:00+00"] });
    expect(judgeFile(run({}), "src/a.test.ts", [run({})], [l]).judgement).toBe("flake");
  });

  it("is a flake where another run of the todo's same paths didn't fail it", () => {
    const other = run({ run: "r0", started_at: "2026-11-15T09:40:00Z", files: ["src/b.test.ts"] });
    expect(judgeFile(run({}), "src/a.test.ts", [other, run({})], [landing({})])).toEqual({ judgement: "flake", how: "another run of the todo's same paths didn't fail it" });
    expect(judgeFile(run({}), "src/a.test.ts", [{ ...other, paths: ["src/other.ts"] }, run({})], [landing({})]).judgement).toBe("unjudged");
  });

  it("is a flake or main's break where two other todos' runs failed it within a day", () => {
    const others = [run({ run: "r2", ref: "AFK-2", started_at: "2026-11-15T12:00:00Z" }), run({ run: "r3", ref: "AFK-3", started_at: "2026-11-16T09:00:00Z" })];
    expect(judgeFile(run({}), "src/a.test.ts", [run({}), ...others], [landing({})])).toEqual({ judgement: "flake or main's break", how: "it failed in 2 other todos' landing runs within a day" });
    const late = [others[0]!, run({ run: "r3", ref: "AFK-3", started_at: "2026-11-17T09:00:00Z" })];
    expect(judgeFile(run({}), "src/a.test.ts", [run({}), ...late], [landing({})]).judgement).toBe("unjudged");
  });

  it("is a flake where the todo's next passing landing changed the same paths, and a real break where it changed more", () => {
    const same = landing({ id: "l2", created_at: "2026-11-15T11:00:00Z", paths: ["src/a.ts"], suite: ["passed@2026-11-15 11:01:00+00"] });
    expect(judgeFile(run({}), "src/a.test.ts", [run({})], [landing({}), same]).judgement).toBe("flake");
    const more = { ...same, paths: ["src/a.ts", "src/a.test.ts"] };
    expect(judgeFile(run({}), "src/a.test.ts", [run({})], [landing({}), more])).toEqual({ judgement: "real break", how: "the todo's next passing landing changed 1 more paths" });
  });
});

describe("the share of the suite's time a selection runs", () => {
  const times = new Map([["a", 10], ["b", 30], ["c", 60]]);
  it("is the selected files' time over every file's, a file with no time at the median, and 1 for a whole run", () => {
    expect(shareOf({ whole: null, files: ["b"], by: {} }, ["a", "b", "c"], times)).toBe(0.3);
    expect(shareOf({ whole: null, files: ["d"], by: {} }, ["a", "b", "c", "d"], times)).toBeCloseTo(30 / 130);
    expect(shareOf({ whole: { path: null, why: "no list" }, files: [], by: {} }, ["a"], times)).toBe(1);
  });
});

describe("the base's graph with the head's", () => {
  it("takes a changed module's own imports and an added module's importers from the head", () => {
    const base = { load: new Map([["a.ts", ["b.ts"]], ["b.ts", []], ["t.test.ts", ["a.ts"]]]), run: new Map([["a.ts", ["b.ts"]], ["b.ts", []], ["t.test.ts", ["a.ts"]]]) };
    const head = { load: new Map([["a.ts", ["n.ts"]], ["n.ts", []], ["u.test.ts", ["n.ts"]]]), run: new Map([["a.ts", ["n.ts"]], ["n.ts", []], ["u.test.ts", ["n.ts"]]]) };
    const merged = withHead(base, head, ["a.ts", "n.ts"]);
    expect(merged.run.get("a.ts")).toEqual(["n.ts"]);
    expect(merged.run.get("n.ts")).toEqual([]);
    expect(merged.run.get("u.test.ts")).toEqual(["n.ts"]);
    expect(merged.run.get("t.test.ts")).toEqual(["a.ts"]);
    expect(withHead(base, null, ["a.ts"])).toBe(base);
  });
});

describe("the replay over fixture landings", () => {
  let root: string;
  let base: string;
  let later: string;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, encoding: "utf8" }).trim();
  const write = (p: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), text);
  };

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "afk-11877-replay-"));
    write("src/a.ts", "export const a = 1;\n");
    write("src/a.test.ts", 'import "./a";\n');
    write("src/b.test.ts", "\n");
    write("src/c.test.ts", "\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "base");
    base = git("rev-parse", "HEAD");
    write("src/new.ts", "export {};\n");
    write("src/a.ts", 'import "./new";\n');
    git("add", ".");
    git("commit", "-qm", "landed");
    later = git("rev-parse", "HEAD");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const inputs: Inputs = {
    reads: { reads: { "k8s/x.yaml": ["src/c.test.ts"] }, untraced: {} },
    edges: { tests: {}, setup: {} },
    fallback: { setup: [], paths: [{ glob: "package.json", why: "a package" }] },
    times: new Map([["src/a.test.ts", 1], ["src/b.test.ts", 2], ["src/c.test.ts", 1]]),
    app: new Set(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"]),
    known: new Set(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"]),
  };

  it("names each failing file selected or missed, with the reason or the judgement, and a run that lost its files", () => {
    const graphs = new GitGraphs(root);
    const failed = [
      run({ run: "r1", landing: "l1", files: ["src/a.test.ts", "src/b.test.ts"], nfailed: "3", paths: ["src/new.ts"], base, later }),
      run({ run: "r2", landing: "l2", ref: "AFK-2", files: ["src/c.test.ts"], nfailed: "1", paths: ["k8s/x.yaml"], base, later: null }),
      run({ run: "r3", landing: "l3", ref: "AFK-3", files: ["src/a.test.ts"], nfailed: "1", paths: ["package.json"], base, later: null }),
    ];
    const [one, two, three] = replayFailed(graphs, inputs, failed, [landing({ base }), landing({ id: "l2", ref: "AFK-2", base }), landing({ id: "l3", ref: "AFK-3", base })]);
    expect(one).toMatchObject({ lost: true, failedCount: 3, whole: null });
    expect(one!.files).toEqual([
      { file: "src/a.test.ts", selected: true, by: "imports", reached: "imports", judgement: "unjudged", how: "no later landing of the todo passed its suite" },
      { file: "src/b.test.ts", selected: false, by: null, reached: null, judgement: "unjudged", how: "no later landing of the todo passed its suite" },
    ]);
    expect(two!.files[0]).toMatchObject({ selected: true, by: "reads" });
    expect(three).toMatchObject({ lost: false, whole: { path: "package.json", why: "a package" } });
    expect(three!.files[0]).toMatchObject({ selected: true, by: "whole", reached: null });
  });

  it("diffs a landing's change to the read map, its base's against its head's, as the check diffs main's (AFK-13110)", () => {
    const MAP = "scripts/suite-select/reads.json";
    const withMap: Inputs = { ...inputs, fallback: { ...inputs.fallback, map: { path: MAP, why: "the read map", readers: ["src/b.test.ts"] } } };
    const maps: Record<string, { tests: string[]; reads: Record<string, string[]>; untraced: Record<string, string[]> }> = {
      [base]: { tests: ["src/a.test.ts"], reads: {}, untraced: {} },
      [later]: { tests: ["src/a.test.ts", "src/c.test.ts"], reads: {}, untraced: {} },
    };
    const git = new GitGraphs(root);
    const graphs = { at: (commit: string) => git.at(commit), map: (commit: string) => maps[commit] ?? null };
    expect(movedAt(graphs, withMap, { changed: [MAP], base, head: later })).toEqual(["src/c.test.ts"]);
    expect(movedAt(graphs, withMap, { changed: [MAP], base, head: null })).toBeNull();
    expect(movedAt(graphs, inputs, { changed: [MAP], base, head: later })).toBeNull();
    const [one] = replayLandings(graphs, withMap, [landing({ id: "l1", base, landed_sha: later, state: "landed", paths: [MAP] })]);
    expect(one).toMatchObject({ whole: null, files: 2 });
  });

  it("diffs a landing's change to the checks file, its base's against its head's, as the check diffs main's (AFK-13496)", () => {
    const CHECKS = ".afk/checks.yaml";
    const withChecks: Inputs = { ...inputs, reads: { reads: { ...inputs.reads.reads, [CHECKS]: ["src/b.test.ts"] }, untraced: {} }, fallback: { ...inputs.fallback, checks: { path: CHECKS, why: "the checks file" } } };
    const text = (image: string, timeout: string) => `image: ${image}\nchecks:\n  suite:\n    run: x\n  types:\n    run: y\n    timeout: ${timeout}\n`;
    const files: Record<string, string> = { [base]: text("node:1", "5m"), [later]: text("node:1", "6m") };
    const git = new GitGraphs(root);
    const graphs = { at: (commit: string) => git.at(commit), text: (commit: string) => files[commit] ?? null };
    expect(checksAt(graphs, withChecks, { changed: [CHECKS], base, head: later })).toBeNull();
    expect(checksAt(graphs, withChecks, { changed: [CHECKS], base, head: null })).toBeUndefined();
    expect(checksAt(graphs, inputs, { changed: [CHECKS], base, head: later })).toBeUndefined();
    expect(checksAt(graphs, withChecks, { changed: ["src/a.ts"], base, head: later })).toBeUndefined();
    const [one] = replayLandings(graphs, withChecks, [landing({ id: "l1", base, landed_sha: later, state: "landed", paths: [CHECKS] })]);
    expect(one).toMatchObject({ whole: null, files: 1 });
    files[later] = text("node:2", "6m");
    expect(checksAt(graphs, withChecks, { changed: [CHECKS], base, head: later })).toBe("its image differs from main's");
    const [two] = replayLandings(graphs, withChecks, [landing({ id: "l1", base, landed_sha: later, state: "landed", paths: [CHECKS] })]);
    expect(two).toMatchObject({ whole: { path: CHECKS, why: "its image differs from main's" }, files: 3 });
  });

  it("gives every landing its share, and the figures over them", () => {
    const graphs = new GitGraphs(root);
    const landings = [landing({ id: "l1", base, landed_sha: later, state: "landed", paths: ["src/new.ts"] }), landing({ id: "l2", ref: "AFK-2", base, paths: ["package.json"] }), landing({ id: "l3", ref: "AFK-3", base, paths: ["src/zzz.ts"] })];
    const shares = replayLandings(graphs, inputs, landings);
    expect(shares.map((s) => [s.share, s.files, s.of, s.whole?.why ?? null])).toEqual([
      [0.25, 1, 3, null],
      [1, 3, 3, "a package"],
      [0, 0, 3, null],
    ]);
    expect(summaryOf({ failed: [], landings: shares })).toMatchObject({ landings: 3, whole: 1, wholeBy: { "a package": 1 }, narrowedShare: { median: 0, p90: 0.25 }, meanShareWithWhole: 1.25 / 3 });
  });
});

describe("a commit's files read as a tree (AFK-13913)", () => {
  it("holds each file and every directory above one, and nothing else", () => {
    const files = new Set(["a/b/c.json", "top.json"]);
    expect(["a/b/c.json", "top.json", "a", "a/b"].map((p) => holds(files, p))).toEqual([true, true, true, true]);
    expect(["a/c", "a/b/c", "b", ""].map((p) => holds(files, p))).toEqual([false, false, false, false]);
  });

  it("answers a listing's entries from each commit's directories, every file's, where the replay has them", () => {
    const tests = new Set(["src/x.test.ts"]);
    const inputs: Inputs = { reads: { reads: { "a/*": ["src/x.test.ts"], "a/**": ["src/elsewhere.test.ts"] }, untraced: {} }, edges: { tests: {}, setup: {} }, fallback: { setup: [], paths: [] }, times: new Map(), app: tests, known: tests };
    const at = () => ({ readings: { load: new Map(), run: new Map() }, files: tests });
    const dirs = (commit: string) => new Set(commit === "head" ? ["a", "a/new", "src"] : ["a", "src"]);
    const landing = { changed: ["a/new/b.json"], base: "base", head: "head" };
    expect(selectAt({ at, dirs }, inputs, landing).selection.files).toEqual(["src/x.test.ts"]);
    expect(selectAt({ at, dirs: () => new Set(["a", "a/new", "src"]) }, inputs, landing).selection.files).toEqual([]);
    const module = { at: () => ({ readings: { load: new Map(), run: new Map() }, files: new Set(["src/x.test.ts", "src/y.ts"]) }), dirs };
    expect(selectAt(module, inputs, { changed: ["src/y.ts"], base: "base", head: "head" }).selection.whole).toBeNull();
  });
});
