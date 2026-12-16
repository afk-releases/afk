import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestCase, TestResult } from "@playwright/test/reporter";
import { afterEach, describe, expect, it, vi } from "vitest";
import BuildPeak from "../../e2e/build-peak";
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

describe("build-peak (AFK-13041)", () => {
  it("is the last reporter, so its line ends the output", async () => {
    const names = await reporters();
    expect(names.at(-1)!.endsWith("build-peak.ts"), names.join(", ")).toBe(true);
  });

  it("prints the build's peak line from E2E_HOME as the run exits, and nothing where no build wrote one", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "afk-build-peak-"));
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.stubEnv("E2E_HOME", home);
    await new BuildPeak().onExit();
    expect(write.mock.calls.length).toBe(0);
    writeFileSync(path.join(home, "build-memory-peak"), "afk build memory peak: build 5.15 GiB at 1m17s (compiling)\n");
    await new BuildPeak().onExit();
    expect(write.mock.calls).toEqual([["afk build memory peak: build 5.15 GiB at 1m17s (compiling)\n"]]);
    vi.stubEnv("E2E_HOME", "");
    await new BuildPeak().onExit();
    expect(write.mock.calls.length).toBe(1);
    write.mockRestore();
  });
});

describe("server-lines (AFK-14330)", () => {
  it("follows list and comes before build-peak, so it prints past the summary and the peak line still ends the output", async () => {
    const names = await reporters();
    const lines = names.findIndex((name) => name.endsWith("server-lines.ts"));
    expect(lines, names.join(", ")).toBeGreaterThan(names.indexOf("list"));
    expect(lines).toBeLessThan(names.findIndex((name) => name.endsWith("build-peak.ts")));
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
