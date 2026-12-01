import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseTestReport } from "../src/lib/test-report";

/*
 * afk's own json reporter (AFK-3897), run as the suite runs it: a real
 * vitest over a file whose work is all in its beforeAll, beside vitest's own
 * json reporter over the same file.
 */
const run = promisify(execFile);
const VITEST = path.resolve("node_modules/vitest/vitest.mjs");
const REPORTER = path.resolve("scripts/vitest-json-report.mts");

let root: string;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "vitest-json-report-"));
  // globals, so the fixture imports nothing a directory outside the repo can't resolve.
  writeFileSync(
    path.join(root, "setup.test.js"),
    `beforeAll(async () => { await new Promise((r) => setTimeout(r, 600)); });
it("asserts", () => { expect(1).toBe(1); });
afterAll(async () => { await new Promise((r) => setTimeout(r, 300)); });
`,
  );
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The report a vitest run over the fixture writes with `reporter`, parsed as the lander parses it. */
async function report(reporter: string, out: string) {
  await run(process.execPath, [VITEST, "run", "--root", root, "--globals", "--watch=false", `--reporter=${reporter}`, `--outputFile.json=${out}`], { cwd: root, env: { ...process.env, CI: "1" } });
  const text = readFileSync(path.join(root, out), "utf8");
  return { raw: JSON.parse(text) as Record<string, unknown>, parsed: parseTestReport(text, root) };
}

describe("vitest's json report with each file timed whole (AFK-3897)", () => {
  it("times a file whose work is all in its hooks at that work, where vitest's own times it at its test alone", async () => {
    const [whole, own] = await Promise.all([report(REPORTER, "whole.json"), report("json", "own.json")]);
    expect(whole.parsed.wholeFiles).toBe(true);
    expect(whole.raw.fileTimes).toBe("whole");
    expect(whole.parsed.files).toHaveLength(1);
    expect(whole.parsed.files[0].file).toBe("setup.test.js");
    expect(whole.parsed.files[0].ms).toBeGreaterThanOrEqual(850);
    // vitest's own: the test's span, without the 0.9 s of hooks.
    expect(own.parsed.wholeFiles).toBe(false);
    expect(own.parsed.files[0].ms).toBeLessThan(300);
    // Everything else is vitest's report as it wrote it.
    expect(whole.parsed.tests).toEqual(own.parsed.tests);
  }, 60_000);
});
