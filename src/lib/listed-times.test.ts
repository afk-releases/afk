import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Check } from "./checks";
import { dearer, explainsListed, LISTED_BASE_ROOT, LISTED_ENV, LISTED_RUN, listedLine, listedLinesOf, listedNotes, listedRefusal, listedRunCheck, listedTimes, readEnd, reportEnds, unexplainedListed } from "./listed-times";
import type { ListedTime } from "./test-times";
import { parseTestReport } from "./test-report";

/** A vitest json report of `files`, each its tests (title to state) and its whole time, under `root`. */
function report(root: string, files: Record<string, { ms: number; tests: Record<string, string> }>): string {
  const testResults = Object.entries(files).map(([f, { ms, tests }]) => ({
    name: `${root}/${f}`,
    startTime: 0,
    endTime: ms,
    assertionResults: Object.entries(tests).map(([title, status]) => ({ title, ancestorTitles: [], status, duration: 1, ...(status === "flaky" ? { status: "passed", retryReasons: ["boom"] } : {}) })),
  }));
  return JSON.stringify({ testResults, fileTimes: "whole" });
}

const A = { path: "src/a.test.ts", headPath: "src/a.test.ts" };
const timed = (base: [number, number] | null, head: [number, number] | null): ListedTime => ({ ...A, base: base && { ms: base[0], tests: base[1] }, head: head && { ms: head[0], tests: head[1] }, unjudged: base && head ? null : "why" });

describe("a listed file's ends, read from the joined report (AFK-14731)", () => {
  it("reads each end at its own root, keeping them apart, and names an end it can't judge", () => {
    const head = report("/work", { "src/a.test.ts": { ms: 2_700, tests: { a: "passed", b: "passed", c: "passed", d: "skipped" } }, "src/b.test.ts": { ms: 10, tests: { x: "flaky" } } });
    const base = report(LISTED_BASE_ROOT, { "src/a.test.ts": { ms: 500, tests: { a: "passed" } }, "src/b.test.ts": { ms: 10, tests: { x: "failed" } } });
    const ends = reportEnds(`{"afkHead":${head},"afkBase":${base}}`);
    const both = listedTimes([A, { path: "src/b.test.ts", headPath: "src/b.test.ts" }, { path: "src/c.test.ts", headPath: "src/c.test.ts" }], parseTestReport(ends.head), readEnd(ends.base, LISTED_BASE_ROOT));
    expect(both).toEqual([
      { ...A, base: { ms: 500, tests: 1 }, head: { ms: 2_700, tests: 3 }, unjudged: null },
      { path: "src/b.test.ts", headPath: "src/b.test.ts", base: null, head: null, unjudged: "a test of it failed or was retried at the merge base" },
      { path: "src/c.test.ts", headPath: "src/c.test.ts", base: null, head: null, unjudged: "it ran no test of it at the merge base" },
    ]);
    // A base that wrote no report, and a report that isn't joined, which is the head's alone.
    expect(reportEnds(`{"afkHead":${head},"afkBase":null}`).base).toBeNull();
    expect(reportEnds(head)).toEqual({ head, base: null });
    expect(listedTimes([A], parseTestReport(head), readEnd(null, LISTED_BASE_ROOT))[0].unjudged).toBe("the run at the merge base wrote no report");
    expect(readEnd("nope", LISTED_BASE_ROOT)).toEqual({ why: "its report at the merge base can't be read: it is neither XML nor JSON" });
  });

  it("calls a file dearer only past both the fifth and the second over its base's time a test times the head's count", () => {
    // 0.5 s a test at the base, three tests at the head: 1.5 s expected.
    expect([timed([500, 1], [1_500, 3]), timed([500, 1], [2_499, 3]), timed([500, 1], [2_501, 3])].map(dearer)).toEqual([false, false, true]);
    // A fifth over but under a second, and a second over but under a fifth.
    expect([timed([4_000, 4], [4_900, 4]), timed([10_000, 1], [11_500, 1]), timed(null, [9_000, 1])].map(dearer)).toEqual([false, false, false]);
  });

  it("is explained by one paragraph or list item naming the whole path and test time, never by a longer path", () => {
    const t = timed([500, 1], [2_700, 3]);
    expect(explainsListed("Fixtures\n\n- src/a.test.ts: its Test time rises with the store it seeds.", t)).toBe(true);
    expect(explainsListed("src/a.test.ts grows.\n\nIts test time rises.", t)).toBe(false);
    expect(explainsListed("lib/src/a.test.ts: its test time rises.", t)).toBe(false);
    expect(unexplainedListed([t, timed([500, 1], [600, 1])], ["nothing"])).toEqual([t]);
  });

  it("writes each file's line for the brief to read back by its path, and refuses and notes in words the Do can act on", () => {
    const t = timed([500, 1], [2_700, 3]);
    const out = ["no test this branch adds runs past 1.00 s", listedLine(t), listedLine({ ...A, path: "src/b.test.ts", headPath: "src/b.test.ts", base: null, head: null, unjudged: "it ran no test of it at the head" })].join("\n");
    const read = listedLinesOf(out);
    expect(read.rest).toBe("no test this branch adds runs past 1.00 s");
    expect(Object.fromEntries(read.figures)).toEqual({
      "src/a.test.ts": "1 test in 0.50 s (0.50 s a test) at the merge base and 3 tests in 2.70 s (0.90 s a test) at the head, against 1.50 s expected at the base's time a test, dearer",
      "src/b.test.ts": "unjudged, as it ran no test of it at the head: take its time and count of tests at both ends by hand",
    });
    const refused = listedRefusal([t]);
    expect(refused).toMatch(/^afk's test-time run found a file the Test shape files list names made dearer by this branch/);
    expect(refused).toContain("- `src/a.test.ts`: 1 test in 0.50 s");
    expect(refused).toContain('one paragraph or list item naming the file\'s whole path and "test time", with why, for your Verify to judge. Push again and ask for your Verify again.');
    expect(listedNotes([t])).toBeUndefined();
    expect(listedNotes([{ ...t, unjudged: "the run at the merge base wrote no report" }])).toBe("afk's test-time run couldn't judge `src/a.test.ts` (the run at the merge base wrote no report), which the Test shape files list names: give your Verify each one's time and count of tests at the merge base and the head (rule 5.7).");
  });
});

describe("the pod's command at both ends (AFK-14731)", () => {
  const RUN = { name: "suite", run: "vitest run $AFK_TEST_FILES", report: "out/r.json", env: { AFK_TEST_FILES: "src/a.test.ts src/b.test.ts" }, repos: [{ name: "app", ref: "main" }, { name: "other", ref: "main" }] } as unknown as Check;

  it("mounts the base for the repo itself in place of its own mount, keeps every other, and passes the base's paths", () => {
    const check = listedRunCheck(RUN, { files: [], run: "vitest run $AFK_TEST_FILES", timeoutMs: 1, memoryBytes: 1, cpuMillis: 1 }, { repo: "app", base: "abc123", files: [{ path: "src/[id]/a.test.ts", headPath: "src/b.test.ts" }] });
    expect(check.repos).toEqual([{ name: "other", ref: "main" }, { name: "app", ref: "abc123" }]);
    expect(check.run).toBe(LISTED_RUN);
    expect(check.env).toEqual({ AFK_TEST_FILES: "src/a.test.ts src/b.test.ts", [LISTED_ENV.run]: "vitest run $AFK_TEST_FILES", [LISTED_ENV.report]: "out/r.json", [LISTED_ENV.tree]: "/repos/app", [LISTED_ENV.root]: LISTED_BASE_ROOT, [LISTED_ENV.files]: "src/[[]id[]]/a.test.ts" });
  });

  /** A checkout, a base tree and a base root of their own, with a stand-in command that writes its report from what it was given. */
  function places() {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-listed-run-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const [work, tree, root] = ["work", "tree", "root"].map((d) => path.join(dir, d));
    for (const [d, side] of [[work, "head"], [tree, "base"]]) {
      mkdirSync(path.join(d, "src"), { recursive: true });
      writeFileSync(path.join(d, "src", "side"), side);
    }
    mkdirSync(path.join(work, "node_modules"));
    writeFileSync(path.join(work, "node_modules", "dep"), "installed");
    // The stand-in reads its tree's side and setup's install, and writes them with its files as its report.
    const run = `mkdir -p out && printf '{"side":"%s","dep":"%s","files":"%s","pwd":"%s"}' "$(cat src/side)" "$(cat node_modules/dep 2>/dev/null)" "$AFK_TEST_FILES" "$(pwd -P)" > out/r.json; exit 3`;
    const env = { ...process.env, AFK_TEST_FILES: "src/a.test.ts", [LISTED_ENV.run]: run, [LISTED_ENV.report]: "out/r.json", [LISTED_ENV.tree]: tree, [LISTED_ENV.root]: root, [LISTED_ENV.files]: "src/old.test.ts" };
    const sh = (envOver: Record<string, string> = {}) => {
      try {
        execFileSync("sh", ["-c", LISTED_RUN], { cwd: work, env: { ...env, ...envOver }, stdio: "pipe" });
        return 0;
      } catch (e) {
        return (e as { status: number }).status;
      }
    };
    return { work, root, sh, run };
  }

  it("runs the head, then the base in a copy with the checkout's install linked in, and joins both reports where the head's was, exiting as the head did", () => {
    const { work, root, sh } = places();
    expect(sh()).toBe(3);
    const joined = JSON.parse(readFileSync(path.join(work, "out/r.json"), "utf8"));
    expect(joined).toEqual({ afkHead: { side: "head", dep: "installed", files: "src/a.test.ts", pwd: work }, afkBase: { side: "base", dep: "installed", files: "src/old.test.ts", pwd: root } });
  });

  it("joins a null base where the base wrote no report, and leaves no report where the head wrote none", () => {
    const { work, sh, run } = places();
    expect(sh({ [LISTED_ENV.tree]: path.join(work, "missing") })).toBe(3);
    expect(JSON.parse(readFileSync(path.join(work, "out/r.json"), "utf8")).afkBase).toBeNull();
    rmSync(path.join(work, "out"), { recursive: true });
    expect(sh({ [LISTED_ENV.run]: run.replace("> out/r.json", "> /dev/null") })).toBe(3);
    expect(() => readFileSync(path.join(work, "out/r.json"))).toThrow();
  });
});
