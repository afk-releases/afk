import { tmpdir } from "node:os";
import type { TestCase, TestResult } from "@playwright/test/reporter";
import { afterEach, describe, expect, it, vi } from "vitest";
import ReportBodies from "../../e2e/report-bodies";

/**
 * e2e/playwright.config.ts's report-bodies reporter (AFK-8213, AFK-8235):
 * listed ahead of the JSON one, it drops each attachment's body, so
 * `test-results/e2e.json` stays inside the 8 MiB, gzipped, a cell hands back.
 * Dropped or moved after `json`, nothing else would notice until the report
 * outgrew that cap and refused someone else's landing.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The name each reporter entry gives, as the config lists them. */
async function reporters(): Promise<string[]> {
  // Set first, so the config's import makes no board directory of its own.
  vi.stubEnv("E2E_HOME", tmpdir());
  const { default: config } = await import("../../e2e/playwright.config");
  const list = config.reporter;
  if (!Array.isArray(list)) throw new Error(`reporter is not a list: ${String(list)}`);
  return list.map((entry) => String(Array.isArray(entry) ? entry[0] : entry));
}

describe("e2e's reporters", () => {
  it("list report-bodies ahead of json", async () => {
    const names = await reporters();
    const bodies = names.findIndex((name) => name.endsWith("report-bodies.ts"));
    const json = names.indexOf("json");
    expect(bodies, `report-bodies in ${names.join(", ")}`).toBeGreaterThanOrEqual(0);
    expect(json, `json in ${names.join(", ")}`).toBeGreaterThanOrEqual(0);
    expect(bodies).toBeLessThan(json);
  });
});

describe("report-bodies", () => {
  it("drops an attachment's body and keeps one saved as a file", () => {
    const result = {
      attachments: [
        { name: "still", contentType: "image/png", body: Buffer.from("png bytes") },
        { name: "trace", contentType: "application/zip", path: "/tmp/trace.zip" },
      ],
    } as unknown as TestResult;
    new ReportBodies().onTestEnd({} as TestCase, result);
    expect(result.attachments).toEqual([
      { name: "still", contentType: "image/png" },
      { name: "trace", contentType: "application/zip", path: "/tmp/trace.zip" },
    ]);
  });
});
