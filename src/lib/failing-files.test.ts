import { describe, expect, it } from "vitest";
import { failingFiles } from "./failing-files";

describe("the test files a run's output says failed (AFK-12919)", () => {
  it("reads Playwright's closing list of failures, and not its flaky ones", () => {
    const output = [
      "  2) e2e/role-default-kiro.still.spec.ts:11:5 › A standing role's default ",
      "    Error: expect(locator).toBeVisible() failed",
      "  2 failed",
      "    e2e/held-account.still.spec.ts:92:5 › The Held pill ",
      "    [chromium] › e2e/role-default-kiro.still.spec.ts:11:5 › A standing role's default ",
      "  1 flaky",
      "    e2e/install-now-no-prepare.still.spec.ts:98:5 › Settings' Version card ",
      "  8 skipped",
      "  80 passed (7.9m)",
      " ELIFECYCLE  Command failed with exit code 1.",
    ].join("\n");
    expect(failingFiles(output)).toEqual(["e2e/held-account.still.spec.ts", "e2e/role-default-kiro.still.spec.ts"]);
  });

  it("reads vitest's closing failure list, never the lines it streams", () => {
    const output = [
      " ❯ src/lib/streamed.test.ts (3 tests | 1 failed) 40ms",
      " FAIL  src/lib/before-the-rule.test.ts > reads nothing above the rule",
      "⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯",
      " FAIL  |lib| src/lib/broken.test.ts [ src/lib/broken.test.ts ]",
      "⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯",
      " FAIL  |lib| src/lib/streamed.test.ts > a case",
      " FAIL  src/lib/streamed.test.ts > another case",
      " Test Files  2 failed | 10 passed (12)",
    ].join("\n");
    expect(failingFiles(output)).toEqual(["src/lib/broken.test.ts", "src/lib/streamed.test.ts"]);
  });

  it("names none where the tail was cut before the summary, or there was no output", () => {
    expect(failingFiles("…ttachment #2: trace (application/zip)\n ELIFECYCLE  Command failed with exit code 1.")).toEqual([]);
    expect(failingFiles(null)).toEqual([]);
  });
});
