import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WHOLE_FILES as REPORTER_MARK } from "../../scripts/vitest-json-report.mts";
import { flakyTests, parseTestReport, STEP_TITLE_MAX, STEPS_MAX, testsRan, WHOLE_FILES } from "./test-report";

// Each fixture is the shape its runner writes, cut to what the lander reads.

const PLAYWRIGHT = JSON.stringify({
  config: { rootDir: "/work/e2e" },
  suites: [
    {
      title: "checkout.spec.ts",
      file: "checkout.spec.ts",
      specs: [
        {
          title: "pays by card",
          file: "checkout.spec.ts",
          tests: [
            {
              projectName: "chromium",
              status: "flaky",
              results: [
                { retry: 0, status: "failed", error: { message: "\u001b[31mError: expect(locator).toBeVisible() failed\u001b[39m\n\nLocator: getByRole('button')" } },
                { retry: 1, status: "passed" },
              ],
            },
            { projectName: "webkit", status: "expected", results: [{ retry: 0, status: "passed" }] },
          ],
        },
      ],
      suites: [
        {
          title: "refunds",
          file: "checkout.spec.ts",
          specs: [
            { title: "refunds in full", file: "checkout.spec.ts", tests: [{ projectName: "", status: "unexpected", results: [{ status: "failed", error: { message: "Timeout 5000ms exceeded" } }, { status: "failed" }] }] },
            { title: "is off", file: "checkout.spec.ts", tests: [{ status: "skipped", results: [] }] },
          ],
        },
      ],
    },
  ],
});

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Surefire writes a rerun's failure inside the testcase it passed -->
<testsuites>
  <testsuite name="com.example.PaymentTest" tests="4" failures="1">
    <testcase classname="com.example.PaymentTest" name="paysByCard" time="0.2">
      <flakyFailure message="expected &lt;200&gt; but was &lt;500&gt;" type="AssertionError"><stackTrace><![CDATA[at com.example.PaymentTest.paysByCard(PaymentTest.java:12) <here>]]></stackTrace></flakyFailure>
    </testcase>
    <testcase classname="com.example.PaymentTest" name="refunds" time="0.1">
      <failure message="" type="AssertionError">refund was 0
at line 3</failure>
      <rerunFailure message="refund was 0" type="AssertionError"/>
    </testcase>
    <testcase classname="com.example.PaymentTest" name="isOff"><skipped/></testcase>
    <testcase classname="com.example.PaymentTest" name="passes"/>
  </testsuite>
  <testsuite name="src/lib/memo.test.ts">
    <testcase classname="src/lib/memo.test.ts" name="a memo &gt; reads once" time="0.01">
      <flakyError message="TypeError: x is undefined"/>
    </testcase>
  </testsuite>
</testsuites>
`;

const JEST = JSON.stringify({
  numTotalTests: 4,
  testResults: [
    {
      name: "/work/src/lib/read-memo.test.ts",
      assertionResults: [
        { ancestorTitles: ["an unchanged read"], title: "answers with a 304", fullName: "an unchanged read answers with a 304", status: "passed", failureMessages: ["AssertionError: expected 45 to be +0 // Object.is equality\n    at read-memo.test.ts:179:19"] },
        { ancestorTitles: ["an unchanged read"], title: "stands until a write", status: "passed", failureMessages: [] },
        { ancestorTitles: [], title: "fails", status: "failed", failureMessages: ["Error: boom"] },
        { ancestorTitles: [], title: "later", status: "todo", failureMessages: [] },
      ],
    },
    {
      name: "/elsewhere/jest.test.js",
      assertionResults: [{ ancestorTitles: ["jest"], title: "retried", status: "passed", failureMessages: [], retryReasons: ["Error: first try"] }],
    },
  ],
});

describe("a check's test report (AFK-3086)", () => {
  it("reads Playwright's JSON: its describe blocks and project in the name, and its own flaky status", () => {
    const r = parseTestReport(PLAYWRIGHT);
    expect(r.format).toBe("playwright");
    expect(r.tests).toEqual([
      { file: "e2e/checkout.spec.ts", name: "pays by card [chromium]", state: "flaky", message: "Error: expect(locator).toBeVisible() failed" },
      { file: "e2e/checkout.spec.ts", name: "pays by card [webkit]", state: "passed", message: null },
      { file: "e2e/checkout.spec.ts", name: "refunds › refunds in full", state: "failed", message: "Timeout 5000ms exceeded" },
      { file: "e2e/checkout.spec.ts", name: "refunds › is off", state: "skipped", message: null },
    ]);
  });

  it("reads JUnit XML: Surefire's flakyFailure and flakyError are flaky, a failure with reruns failed, and a class names no file", () => {
    const r = parseTestReport(JUNIT);
    expect(r.format).toBe("junit");
    expect(r.tests).toEqual([
      { file: null, name: "paysByCard", state: "flaky", message: "expected <200> but was <500>" },
      { file: null, name: "refunds", state: "failed", message: "refund was 0" },
      { file: null, name: "isOff", state: "skipped", message: null },
      { file: null, name: "passes", state: "passed", message: null },
      { file: "src/lib/memo.test.ts", name: "a memo > reads once", state: "flaky", message: "TypeError: x is undefined" },
    ]);
  });

  it("takes a testcase's file attribute, or its suite's, over its classname", () => {
    const r = parseTestReport('<testsuite file="/work/a/b.test.ts"><testcase classname="B" name="one"/><testcase classname="C" file="c.test.ts" name="two"></testcase></testsuite>');
    expect(r.tests.map((t) => [t.file, t.name])).toEqual([
      ["a/b.test.ts", "B › one"],
      ["c.test.ts", "C › two"],
    ]);
  });

  it("reads Jest-format JSON, as vitest and Jest write it: a pass that kept a failure message or a retry reason is flaky", () => {
    const r = parseTestReport(JEST);
    expect(r.format).toBe("jest");
    expect(r.tests).toEqual([
      { file: "src/lib/read-memo.test.ts", name: "an unchanged read › answers with a 304", state: "flaky", message: "AssertionError: expected 45 to be +0 // Object.is equality" },
      { file: "src/lib/read-memo.test.ts", name: "an unchanged read › stands until a write", state: "passed", message: null },
      { file: "src/lib/read-memo.test.ts", name: "fails", state: "failed", message: "Error: boom" },
      { file: "src/lib/read-memo.test.ts", name: "later", state: "skipped", message: null },
      { file: "/elsewhere/jest.test.js", name: "jest › retried", state: "flaky", message: "Error: first try" },
    ]);
  });

  it("counts the tests that ran, leaving out skipped ones, and none where it names none (AFK-3328)", () => {
    expect([PLAYWRIGHT, JUNIT, JEST].map((r) => testsRan(parseTestReport(r)))).toEqual([3, 4, 4]);
    expect(testsRan(parseTestReport('<testsuites><testsuite name="x"></testsuite></testsuites>'))).toBeNull();
  });

  it("gives the flaky tests alone", () => {
    expect(flakyTests(parseTestReport(JEST)).map((t) => t.name)).toEqual(["an unchanged read › answers with a 304", "jest › retried"]);
    expect(flakyTests(parseTestReport(JUNIT)).map((t) => t.name)).toEqual(["paysByCard", "a memo > reads once"]);
  });

  it("cuts a long message to its first line, at 300 characters", () => {
    const long = JSON.stringify({ testResults: [{ name: "a.test.ts", assertionResults: [{ title: "t", status: "passed", failureMessages: [`\n\n${"x".repeat(400)}\nsecond`] }] }] });
    const [t] = parseTestReport(long).tests;
    expect(t.message).toHaveLength(300);
    expect(t.message!.endsWith("…")).toBe(true);
  });

  it("refuses what it can't read, saying why", () => {
    expect(() => parseTestReport("not a report")).toThrow("neither XML nor JSON");
    expect(() => parseTestReport('{"stats": {}}')).toThrow("neither Playwright's (suites) nor Jest's (testResults)");
    expect(() => parseTestReport("<html><body/></html>")).toThrow("holds no <testsuite> or <testcase>");
  });

  it("reads what vitest 4's own json reporter writes for a test that fails once and passes on its retry", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = (await import("node:path")).default;
    // Outside the checkout, so no check walking the tree meets it; with
    // globals, the test imports nothing it would have to resolve from there.
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-test-report-")));
    try {
      writeFileSync(path.join(dir, "once.test.js"), 'let n = 0;\ntest("fails once", () => { n++; expect(n).toBe(2); });\ntest("holds", () => { expect(1).toBe(1); });\n');
      writeFileSync(path.join(dir, "vitest.config.mjs"), "export default { test: { include: ['once.test.js'], globals: true, retry: 1 } };\n");
      const out = path.join(dir, "report.json");
      const env = { ...process.env };
      for (const k of Object.keys(env)) if (k.startsWith("VITEST") || k === "NODE_OPTIONS") delete env[k];
      execFileSync(process.execPath, [path.join(process.cwd(), "node_modules/vitest/vitest.mjs"), "run", "--root", dir, "-c", path.join(dir, "vitest.config.mjs"), "--reporter=json", `--outputFile.json=${out}`], { cwd: dir, env, stdio: "pipe" });
      const r = parseTestReport(readFileSync(out, "utf8"), dir);
      expect(r.tests.map((t) => [t.file, t.name, t.state])).toEqual([
        ["once.test.js", "fails once", "flaky"],
        ["once.test.js", "holds", "passed"],
      ]);
      expect(r.tests[0].message).toContain("expected 1 to be 2");
      expect(r.files.map((f) => f.file)).toEqual(["once.test.js"]);
      expect(r.files[0].ms).toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("each test file's time in a report (AFK-2361)", () => {
  it("sums every attempt of a Playwright file's tests, across its projects and nested suites", () => {
    const r = parseTestReport(
      JSON.stringify({
        suites: [
          {
            title: "checkout.spec.ts",
            file: "checkout.spec.ts",
            specs: [{ title: "pays", file: "checkout.spec.ts", tests: [{ projectName: "chromium", status: "flaky", results: [{ duration: 1200 }, { duration: 800.4 }] }, { projectName: "webkit", status: "expected", results: [{ duration: 1000 }] }] }],
            suites: [{ title: "refunds", file: "checkout.spec.ts", specs: [{ title: "in full", file: "checkout.spec.ts", tests: [{ status: "expected", results: [{ duration: 500 }] }] }] }],
          },
          { title: "login.spec.ts", file: "login.spec.ts", specs: [{ title: "signs in", file: "login.spec.ts", tests: [{ status: "skipped", results: [] }] }] },
        ],
      }),
    );
    expect(r.files).toEqual([
      { file: "checkout.spec.ts", ms: 3500 },
      { file: "login.spec.ts", ms: 0 },
    ]);
  });

  it("takes a JUnit suite's own time where its testcases all name one file, and sums them where they don't", () => {
    const r = parseTestReport(`<testsuites>
      <testsuite name="src/a.test.ts" time="2.5">
        <testcase classname="src/a.test.ts" name="one" time="1.0"/>
        <testcase classname="src/a.test.ts" name="two" time="0.5"><failure message="no"/></testcase>
      </testsuite>
      <testsuite name="mixed" time="9">
        <testcase classname="x" file="/work/src/b.test.ts" name="b" time="0.25"/>
        <testcase classname="y" file="src/c.test.ts" name="c" time="0.125"/>
      </testsuite>
      <testsuite name="src/a.test.ts" time="1">
        <testcase classname="src/a.test.ts" name="three"/>
      </testsuite>
      <testsuite name="com.example.PaymentTest" time="3"><testcase classname="com.example.PaymentTest" name="pays" time="3"/></testsuite>
    </testsuites>`);
    expect(r.files).toEqual([
      { file: "src/a.test.ts", ms: 3500 },
      { file: "src/b.test.ts", ms: 250 },
      { file: "src/c.test.ts", ms: 125 },
    ]);
  });

  it("times a JUnit testcase outside any suite, or in one with no time, by its own", () => {
    expect(parseTestReport('<testsuites><testcase classname="src/d.test.ts" name="d" time="0.75"/></testsuites>').files).toEqual([{ file: "src/d.test.ts", ms: 750 }]);
    expect(parseTestReport('<testsuite><testcase classname="src/e.test.ts" name="e" time="0.5"/><testcase classname="src/e.test.ts" name="f" time="bad"/></testsuite>').files).toEqual([{ file: "src/e.test.ts", ms: 500 }]);
  });

  it("takes a Jest-format file's span from its start to its end, else its tests' durations summed", () => {
    const r = parseTestReport(
      JSON.stringify({
        testResults: [
          { name: "/work/src/slow.test.ts", startTime: 1_700_000_000_000, endTime: 1_700_000_004_250, assertionResults: [{ title: "a", status: "passed", duration: 100 }] },
          { name: "/work/src/nospan.test.ts", assertionResults: [{ title: "a", status: "passed", duration: 40.6 }, { title: "b", status: "failed", duration: 60 }, { title: "c", status: "skipped" }] },
          { name: "/work/src/backwards.test.ts", startTime: 10, endTime: 5, assertionResults: [{ title: "a", status: "passed", duration: 7 }] },
        ],
      }),
    );
    expect(r.files).toEqual([
      { file: "src/slow.test.ts", ms: 4250 },
      { file: "src/nospan.test.ts", ms: 101 },
      { file: "src/backwards.test.ts", ms: 7 },
    ]);
    expect(r.wholeFiles).toBe(false);
  });

  it("says a report marked as timing whole files does (AFK-3897), and no other", () => {
    const results = [{ name: "/work/src/a.test.ts", startTime: 0, endTime: 900, assertionResults: [] }];
    expect(parseTestReport(JSON.stringify({ testResults: results, fileTimes: WHOLE_FILES })).wholeFiles).toBe(true);
    expect(parseTestReport(JSON.stringify({ testResults: results, fileTimes: "other" })).wholeFiles).toBe(false);
    expect(parseTestReport('<testsuite name="a" time="1"><testcase classname="src/a.test.ts" name="a"/></testsuite>').wholeFiles).toBe(false);
    expect(parseTestReport(JSON.stringify({ suites: [] })).wholeFiles).toBe(false);
  });

  it("reads the mark afk's json reporter writes, which keeps its own copy as a guardrail file (AFK-9262)", () => {
    expect(REPORTER_MARK).toBe(WHOLE_FILES);
  });
});

describe("a Playwright test's named steps (AFK-3504)", () => {
  // A whole report Playwright 1.64 wrote, its paths moved under /work: a
  // test of four top-level steps, one nested, that failed on its second
  // step and passed on its retry.
  const REAL = readFileSync(new URL("./fixtures/playwright-flaky-steps.json", import.meta.url), "utf8");

  it("keeps its last attempt's top-level steps, in order", () => {
    const [test] = parseTestReport(REAL).tests;
    expect(test).toMatchObject({ file: "tests/reset-password.spec.ts", name: "Reset password › an admin resets a visitor's password", state: "flaky" });
    expect(test.steps).toEqual([
      "Admin: opens the visitor's account from Visitors",
      "Admin: sends a reset link",
      "Visitor: follows the link and sets a new password",
      "Visitor: signs in with the new password",
    ]);
  });

  it("has none where the test ran no step, or the report isn't Playwright's", () => {
    expect(parseTestReport(PLAYWRIGHT).tests.every((t) => t.steps === undefined)).toBe(true);
    expect(parseTestReport(JEST).tests.every((t) => t.steps === undefined)).toBe(true);
  });

  it("reads control characters as spaces, and cuts a long title and a long list", () => {
    const steps = [{ title: "a\u0000b\nc" }, { title: "x".repeat(STEP_TITLE_MAX + 50) }, ...Array.from({ length: STEPS_MAX }, (_, i) => ({ title: `step ${i}` }))];
    const text = JSON.stringify({ suites: [{ title: "a.spec.ts", file: "a.spec.ts", specs: [{ title: "t", file: "a.spec.ts", tests: [{ status: "expected", results: [{ status: "passed", steps }] }] }] }] });
    const [test] = parseTestReport(text).tests;
    expect(test.steps).toHaveLength(STEPS_MAX);
    expect(test.steps![0]).toBe("a b c");
    expect(test.steps![1]).toHaveLength(STEP_TITLE_MAX);
  });
});

describe("a Playwright report's files from the checkout's root (AFK-7010)", () => {
  const report = (config: unknown, file: string) =>
    JSON.stringify({
      ...(config === undefined ? {} : { config }),
      suites: [{ title: file, file, specs: [{ title: "a guest pays", file, tests: [{ status: "expected", results: [{ duration: 400 }] }] }] }],
    });

  it("joins a file to the report's rootDir, a subdirectory of the checkout, so tests and file times name its repo path", () => {
    const r = parseTestReport(report({ rootDir: "/work/packages/web/e2e" }, "pay.spec.ts"));
    expect(r.tests.map((t) => t.file)).toEqual(["packages/web/e2e/pay.spec.ts"]);
    expect(r.files).toEqual([{ file: "packages/web/e2e/pay.spec.ts", ms: 400 }]);
    expect(parseTestReport(report({ rootDir: "/work/journeys/" }, "nested/pay.spec.ts")).files[0].file).toBe("journeys/nested/pay.spec.ts");
  });

  it("reads a report with no config, or no rootDir, as it is written", () => {
    expect(parseTestReport(report(undefined, "pay.spec.ts")).files[0].file).toBe("pay.spec.ts");
    expect(parseTestReport(report({}, "pay.spec.ts")).files[0].file).toBe("pay.spec.ts");
  });

  it("strips the checkout from an absolute file whatever the rootDir, and leaves a file under a rootDir outside the checkout as written", () => {
    expect(parseTestReport(report({ rootDir: "/work/e2e" }, "/work/e2e/pay.spec.ts")).files[0].file).toBe("e2e/pay.spec.ts");
    expect(parseTestReport(report({ rootDir: "/Users/ci/builds/7/work/e2e" }, "pay.spec.ts")).files[0].file).toBe("pay.spec.ts");
    expect(parseTestReport(report({ rootDir: "e2e" }, "pay.spec.ts")).files[0].file).toBe("pay.spec.ts");
  });
});
