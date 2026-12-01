/**
 * e2e/playwright.config.ts's reporter beside the JSON one (AFK-8213): drops
 * the body of each attachment a test made with `testInfo.attach(..., { body })`,
 * as every still does with its screenshot, so `test-results/e2e.json` names
 * the attachment without carrying it. The JSON reporter writes a body as
 * base64, and a PNG barely shrinks under gzip, so the stills alone took the
 * lander's report past the 8 MiB, gzipped, a cell hands back
 * (`REPORT_PACKED_MAX_BYTES`). Nothing reads a body from that report: a
 * still's Accept and a journey's record read a blob report of a run of their
 * own, whose `--reporter=list,blob` replaces this config's reporters, so this
 * one never runs there. An attachment saved as a file (a trace) keeps its path.
 */
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";

export default class ReportBodies implements Reporter {
  onTestEnd(_test: TestCase, result: TestResult): void {
    // The JSON reporter writes its file at the run's end, from these same results.
    for (const a of result.attachments) delete a.body;
  }

  printsToStdio(): boolean {
    return false;
  }
}
