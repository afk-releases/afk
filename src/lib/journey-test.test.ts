import { describe, expect, it } from "vitest";
import { declaredTestIds, isDeclaredTest, sameTestFile } from "./journey-test";
import { parseTestReport } from "./test-report";

/** Which reported test is a journey's (AFK-3754): one rule for a landing's report and a recording's or a still's blob. */
describe("which reported test is a journey's", () => {
  const declared = { file: "e2e/pay.spec.ts", name: "a guest pays" };

  it("matches the declared file, with a directory in front either way, and the name after a describe block, in any project", () => {
    expect(isDeclaredTest({ file: "e2e/pay.spec.ts", name: "a guest pays" }, declared)).toBe(true);
    expect(isDeclaredTest({ file: "pay.spec.ts", name: "the till › a guest pays [chromium]" }, declared)).toBe(true);
    expect(isDeclaredTest({ file: "/work/e2e/pay.spec.ts", name: "a guest pays" }, declared)).toBe(true);
  });

  it("matches a Playwright report's file under a testDir in a subdirectory by equality, now the report names it from the checkout (AFK-7010)", () => {
    const declaredFile = "packages/web/e2e/pay.spec.ts";
    const report = parseTestReport(
      JSON.stringify({
        config: { rootDir: "/work/packages/web/e2e" },
        suites: [{ title: "pay.spec.ts", file: "pay.spec.ts", specs: [{ title: "a guest pays", file: "pay.spec.ts", tests: [{ status: "expected", results: [] }] }] }],
      }),
    );
    expect(report.tests[0].file).toBe(declaredFile);
    expect(sameTestFile(report.tests[0].file, declaredFile)).toBe(true);
  });

  it("matches no other file, no file named, and no name it merely ends", () => {
    expect(isDeclaredTest({ file: "e2e/repay.spec.ts", name: "a guest pays" }, declared)).toBe(false);
    expect(isDeclaredTest({ file: null, name: "a guest pays" }, declared)).toBe(false);
    expect(isDeclaredTest({ file: "e2e/pay.spec.ts", name: "not a guest pays" }, declared)).toBe(false);
  });

  it("finds a blob report's test under its describe blocks, reading the file from its location or its file's suite", () => {
    const projects = [
      {
        suites: [
          {
            title: "pay.spec.ts",
            location: { file: "/work/e2e/pay.spec.ts" },
            entries: [
              { title: "the till", entries: [{ testId: "t1", title: "a guest pays" }, { testId: "t2", title: "a guest tips" }] },
              { testId: "t3", title: "a guest pays", location: { file: "/work/e2e/pay.spec.ts" } },
            ],
          },
          { title: "other.spec.ts", location: { file: "/work/e2e/other.spec.ts" }, entries: [{ testId: "t4", title: "a guest pays" }] },
        ],
      },
    ];
    expect([...declaredTestIds(projects, declared)].sort()).toEqual(["t1", "t3"]);
    expect([...declaredTestIds(projects, { file: "e2e/pay.spec.ts", name: "the till › a guest pays" })]).toEqual(["t1"]);
  });
});
