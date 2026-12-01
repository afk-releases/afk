/**
 * vitest's json report with each file timed whole (AFK-3897), for a check
 * to write in place of vitest's own `json` reporter, as afk's `suite` does.
 *
 * vitest's JsonReporter writes a file's `startTime` as its first test's start
 * and its `endTime` as its last test's end, so a file's `beforeAll` and
 * `afterAll` fall outside the span, and a file whose work is all in
 * `beforeAll` reads as nothing. This one keeps `startTime` and writes each
 * file's `endTime` as `startTime` plus the file's whole run
 * (`diagnostic().duration`): its hooks and its tests, as Jest's json spans a
 * file, and the duration vitest's `tests` figure sums. A file's import is
 * still outside it, as it is outside that figure.
 *
 * It marks the report `"fileTimes": "whole"`, so the lander keeps whole-file
 * times apart from the spans a report without the mark gives
 * (`parseTestReport`). Everything else is vitest's report as it writes it.
 *
 * It runs inside every vitest check's process, so it is a guardrail file
 * (.afk/guardrails.yaml, AFK-9262) and imports nothing of the repo: its mark
 * is written here, and test-report.test.ts holds it to `WHOLE_FILES` in
 * src/lib/test-report.ts.
 *
 *   vitest run --reporter=./scripts/vitest-json-report.mts --outputFile.json=<path>
 */
import type { TestModule } from "vitest/node";
import { JsonReporter } from "vitest/reporters";

/** The mark `WHOLE_FILES` in src/lib/test-report.ts reads. */
export const WHOLE_FILES = "whole";

export default class WholeFileJsonReporter extends JsonReporter {
  private durations = new Map<string, number>();

  override async onTestRunEnd(testModules: ReadonlyArray<TestModule>): Promise<void> {
    this.durations = new Map(testModules.map((m) => [m.moduleId, m.diagnostic().duration]));
    await super.onTestRunEnd(testModules);
  }

  override async writeReport(report: string): Promise<void> {
    const doc = JSON.parse(report) as { testResults?: { name: string; startTime: number; endTime: number }[] };
    for (const f of doc.testResults ?? []) {
      const ms = this.durations.get(f.name);
      if (ms !== undefined) f.endTime = f.startTime + ms;
    }
    await super.writeReport(JSON.stringify({ ...doc, fileTimes: WHOLE_FILES }));
  }
}
