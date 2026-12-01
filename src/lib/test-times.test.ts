import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseChecks } from "./checks";
import { explainsTest, judgeTimes, slowTestsRefusal, TEST_TIME_BOUND_MS, testFilesOf, testsChecks, testsRunCheck, timedTests, type TimedTest } from "./test-times";

/**
 * The test-time run's own rules (AFK-11679): the `tests:` a check declares,
 * the files a branch's run takes, how a report's tests are judged against
 * the base, and what explains a slow one.
 */

const FILE = (tests: string, extra = "    report: r.json\n") => `image: node:24\nchecks:\n  suite:\n    run: vitest run\n${extra}    tests:\n${tests}`;

describe("a check's tests:", () => {
  it("takes files: and run:, sized on its own where it says, small where it doesn't", () => {
    const file = parseChecks(FILE('      files: ["src/**/*.test.ts"]\n      run: vitest run $AFK_TEST_FILES\n'));
    expect(file.checks[0].tests).toEqual({ files: ["src/**/*.test.ts"], run: "vitest run $AFK_TEST_FILES", timeoutMs: 5 * 60_000, memoryBytes: 4 * 1024 ** 3, cpuMillis: 2000 });
    expect(parseChecks(FILE("      files: a.test.ts\n      run: x\n      timeout: 3m\n      memory: 2g\n      cpu: 1500m\n")).checks[0].tests).toMatchObject({ timeoutMs: 3 * 60_000, memoryBytes: 2 * 1024 ** 3, cpuMillis: 1500 });
    expect(parseChecks("image: node:24\nchecks:\n  suite: vitest run\n").checks[0].tests).toBeUndefined();
  });

  it("is refused on a check that needs another, one with no report, one on the Mac, and with a key it doesn't know or nothing to run", () => {
    expect(() => parseChecks(FILE("      files: a\n      run: x\n", "    report: r.json\n    needs: [pool]\n") + "  pool: echo\n")).toThrow(/needs other checks, which a tests: run, one pod before a Verify, never runs/);
    expect(() => parseChecks(FILE("      files: a\n      run: x\n", ""))).toThrow(/declares no report:/);
    expect(() => parseChecks("checks:\n  t:\n    where: mac\n    mac: { kind: test, scheme: App, steps: [x] }\n    tests: { files: a, run: x }\n")).toThrow(/runs on the Mac, so it takes no tests/);
    expect(() => parseChecks(FILE("      files: a\n      run: x\n      shards: 2\n"))).toThrow(/has shards:, which it doesn't know/);
    expect(() => parseChecks(FILE("      files: a\n"))).toThrow(/has nothing to run/);
  });

  it("runs as the check, its command, size and bound its own, with the files in AFK_TEST_FILES and nothing it needs, keeps or shards", () => {
    const [check] = testsChecks(parseChecks(FILE('      files: ["**/*.test.ts"]\n      run: vitest run $AFK_TEST_FILES\n', "    report: r.json\n    shards: 3\n    env: { NO_COLOR: '1' }\n")));
    const run = testsRunCheck(check, ["src/a.test.ts", "src/b.test.ts"]);
    expect(run).toMatchObject({ name: "suite", run: "vitest run $AFK_TEST_FILES", report: "r.json", env: { NO_COLOR: "1", AFK_TEST_FILES: "src/a.test.ts src/b.test.ts" }, memoryBytes: 4 * 1024 ** 3, cpuMillis: 2000, shards: null, needs: [], keep: [], paths: null });
  });

  it("takes only the paths its files: match, and none that would read as an option or need quoting", () => {
    expect(testFilesOf({ files: ["**/*.test.ts"] }, ["src/a.test.ts", "src/a.ts", "-rf.test.ts", "src/b c.test.ts", "src/$(x).test.ts", "src/@scope/d+e.test.ts"])).toEqual({
      files: ["src/a.test.ts", "src/@scope/d+e.test.ts"],
      unsafe: ["-rf.test.ts", "src/b c.test.ts", "src/$(x).test.ts"],
    });
  });

  it("takes a path under a bracketed route segment, but none that opens with a bracket or holds a glob's star", () => {
    expect(testFilesOf({ files: ["**/*.test.ts"] }, ["src/app/api/products/[id]/route.test.ts", "src/app/[[...slug]]/a.test.ts", "[id]/a.test.ts", "src/app/*/a.test.ts"])).toEqual({
      files: ["src/app/api/products/[id]/route.test.ts", "src/app/[[...slug]]/a.test.ts"],
      unsafe: ["[id]/a.test.ts", "src/app/*/a.test.ts"],
    });
  });

  it("passes a bracketed path so the shell's expansion of AFK_TEST_FILES gives back that path, never a sibling its brackets would match", () => {
    const [check] = testsChecks(parseChecks(FILE('      files: ["**/*.test.ts"]\n      run: vitest run $AFK_TEST_FILES\n')));
    const files = ["src/app/[id]/route.test.ts", "src/app/[[...slug]]/a.test.ts", "src/b.test.ts"];
    const run = testsRunCheck(check, files);
    expect(run.env.AFK_TEST_FILES).toBe("src/app/[[]id[]]/route.test.ts src/app/[[][[]...slug[]][]]/a.test.ts src/b.test.ts");
    const root = mkdtempSync(join(tmpdir(), "test-times-"));
    try {
      for (const f of [...files, "src/app/i/route.test.ts", "src/app/d/route.test.ts"]) {
        mkdirSync(join(root, f, ".."), { recursive: true });
        writeFileSync(join(root, f), "");
      }
      const words = execFileSync("sh", ["-c", 'printf "%s\\n" $AFK_TEST_FILES'], { cwd: root, env: { ...process.env, AFK_TEST_FILES: run.env.AFK_TEST_FILES }, encoding: "utf8" });
      expect(words.trim().split("\n")).toEqual(files);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const t = (title: string, ms: number, over: Partial<TimedTest> = {}): TimedTest => ({ file: "src/a.test.ts", title, name: `a › ${title}`, ms, state: "passed", ...over });

describe("a run's tests judged against the base", () => {
  it("reads each test of a vitest json report, its file under the checkout, a retried pass as flaky", () => {
    const report = JSON.stringify({
      testResults: [
        { name: "/work/src/a.test.ts", assertionResults: [{ title: "waits", ancestorTitles: ["a", "b"], status: "passed", duration: 1234.6 }, { title: "retried", ancestorTitles: [], status: "passed", duration: 5, retryReasons: ["x"] }, { title: "off", status: "skipped" }] },
      ],
    });
    expect(timedTests(report)).toEqual([
      { file: "src/a.test.ts", title: "waits", name: "a › b › waits", ms: 1235, state: "passed" },
      { file: "src/a.test.ts", title: "retried", name: "retried", ms: 5, state: "flaky" },
      { file: "src/a.test.ts", title: "off", name: "off", ms: 0, state: "skipped" },
    ]);
    expect(timedTests("not json")).toBeNull();
    expect(timedTests('{"suites":[]}')).toBeNull();
  });

  it("names a new test past the bound and not one under it, nor one the base's file holds, nor a file it didn't list", () => {
    const base = 'it("was here", () => {});\nit("wrapped\n  title", () => {});';
    const judged = judgeTimes(
      [t("past", TEST_TIME_BOUND_MS + 1), t("under", TEST_TIME_BOUND_MS), t("was here", 5_000), t("wrapped title", 5_000), t("elsewhere", 9_000, { file: "src/z.test.ts" }), t("flaky", 3_000, { state: "flaky" })],
      ["src/a.test.ts", "src/gone.test.ts"],
      (f) => (f === "src/a.test.ts" ? base : null),
    );
    expect(judged.slow.map((x) => x.title)).toEqual(["past"]);
    expect(judged.flaky.map((x) => x.title)).toEqual(["flaky"]);
    expect(judged.untimed).toEqual(["src/gone.test.ts"]);
    // A file new to the branch holds nothing at the base, so each of its tests past the bound is new.
    expect(judgeTimes([t("was here", 5_000)], ["src/a.test.ts"], () => null).slow).toHaveLength(1);
  });
});

describe("what explains a slow test", () => {
  const slow = t("waits out the 30 s poll in real time", 31_000);

  it("is one paragraph or list item naming its file, its own title and test time, a wrap read as a space and the limit's name in any case", () => {
    expect(explainsTest("src/a.test.ts's \"waits out the 30 s poll in real time\" keeps its test time: the poller's own edge.", slow)).toBe(true);
    expect(explainsTest("Test time:\n- src/a.test.ts, waits out the 30 s\n  poll in real time, is the edge's own test, so its Test time stays.", slow)).toBe(true);
  });

  it("is never a body that names the test without test time, or names it in another paragraph", () => {
    expect(explainsTest("src/a.test.ts adds \"waits out the 30 s poll in real time\".", slow)).toBe(false);
    expect(explainsTest("src/a.test.ts adds \"waits out the 30 s poll in real time\".\n\nIts test time is inherent.", slow)).toBe(false);
    expect(explainsTest("src/a.test.tsx's \"waits out the 30 s poll in real time\" keeps its test time.", slow)).toBe(false);
  });

  it("refuses with each test, its full name as the report gives it and its time, and how one is explained", () => {
    const words = slowTestsRefusal([slow, t("b", 1_500)]);
    expect(words).toBe(
      [
        "afk's test-time run found 2 tests this branch adds that run past 1.00 s, with no commit body explaining them. No Verify was asked for. Make each test set the intervals it waits on, or, where its time is inherent (an edge's own test, rule 5.3), name it in a commit body with why, for your Verify to judge: the test file's path, the test's own title and \"test time\", all in one paragraph or list item. Push again and ask for your Verify again. The run timed:",
        '`src/a.test.ts` "a › waits out the 30 s poll in real time": 31.0 s (bound 1.00 s)',
        '`src/a.test.ts` "a › b": 1.50 s (bound 1.00 s)',
      ].join("\n"),
    );
  });
});
