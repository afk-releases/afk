import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { selectionOf } from "../../src/lib/domain/check-selection.ts";
import { changedOf, chosen, lineOf, reportOf, runFor, runSelection, whyOf } from "./run.mts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const dir = mkdtempSync(path.join(tmpdir(), "afk-11886-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A changed-paths file of the paths given, a line each, as the lander writes it. */
function listOf(name: string, paths: string[]): string {
  const file = path.join(dir, name);
  writeFileSync(file, paths.map((p) => `${p}\n`).join(""));
  return file;
}

describe("what afk's suite reads of the landing (AFK-11886, criterion 1)", () => {
  it("has no list where the variable is unset or names no file, and an empty one where the file is empty", () => {
    expect(changedOf(undefined)).toBeNull();
    expect(changedOf(path.join(dir, "missing"))).toBeNull();
    expect(changedOf(listOf("empty", []))).toEqual([]);
    expect(changedOf(listOf("two", ["a.ts", "b c.ts"]))).toEqual(["a.ts", "b c.ts"]);
  });

  it("runs the whole project with no list or an empty one", () => {
    const tests = ["src/a.test.ts", "src/b.test.ts"];
    expect(chosen(null, tests)).toEqual({ whole: { path: null, why: "no list" }, files: tests, by: {} });
    expect(chosen([], tests).whole).toEqual({ path: null, why: "no list" });
  });
});

describe("a module the landing deletes or renames (criterion 2)", () => {
  it("runs the whole project, read from the landed tree, which no longer holds it", () => {
    // A landed tree of its own, outside the repo: `old.ts` renamed to `renamed.ts`, which a test imports.
    const tree = path.join(dir, "tree");
    mkdirSync(path.join(tree, "src"), { recursive: true });
    writeFileSync(path.join(tree, "src/renamed.ts"), "export const a = 1;\n");
    writeFileSync(path.join(tree, "src/renamed.test.ts"), 'import { a } from "./renamed";\nvoid a;\n');
    const selection = chosen(["src/old.ts", "src/renamed.ts"], ["src/renamed.test.ts"], tree);
    expect(selection.whole).toEqual({ path: "src/old.ts", why: "a module deleted or renamed" });
    expect(lineOf({ selected: null, of: 1, why: whyOf(selection) })).toBe("[afk] whole: 1 test files, since src/old.ts (a module deleted or renamed)");
    expect(chosen(["src/renamed.ts"], ["src/renamed.test.ts"], tree)).toMatchObject({ whole: null, files: ["src/renamed.test.ts"] });
  });
});

describe("the line it prints first and last (criterion 5)", () => {
  it("says the selected count of the project's files, or that it runs them all and why, as afk reads it", () => {
    const selected = lineOf({ selected: 1050, of: 1988, why: null });
    const whole = lineOf({ selected: null, of: 1988, why: whyOf({ whole: { path: "package.json", why: "a package" }, files: [], by: {} }) });
    expect(selected).toBe("[afk] selected: 1,050 of 1,988 test files");
    expect(whole).toBe("[afk] whole: 1,988 test files, since package.json (a package)");
    expect(lineOf({ selected: null, of: 12, why: "no list" })).toBe("[afk] whole: 12 test files, no list");
    expect(selectionOf(selected)).toEqual({ selected: 1050, of: 1988 });
    expect(selectionOf(whole)).toEqual({ selected: null, of: 1988 });
  });

  it("counts every file vitest runs for a chosen one, which it matches by the start of its path", () => {
    expect(runFor(["src/a.test.ts"], ["src/a.test.ts", "src/a.test.tsx", "src/b.test.ts"])).toEqual(["src/a.test.ts", "src/a.test.tsx"]);
    expect(reportOf(["--maxWorkers=10", "--outputFile.json=test-results/vitest.json"])).toBe("test-results/vitest.json");
    expect(reportOf(["--maxWorkers=10"])).toBeNull();
  });
});

describe("a landing no test file reaches (criterion 4)", () => {
  it("runs no vitest, says so first and last, writes the line into the report, and passes", async () => {
    const report = path.join(dir, "vitest.json");
    const said: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => void said.push(line));
    let ran = false;
    try {
      const code = await runSelection([`--outputFile.json=${report}`], ["src/a.test.ts", "src/b.test.ts"], { whole: null, files: [], by: {} }, async () => ((ran = true), 1));
      expect(code).toBe(0);
    } finally {
      log.mockRestore();
    }
    expect(ran).toBe(false);
    expect(said).toEqual(["[afk] selected: 0 of 2 test files", "[afk] no test file reaches this change, so none runs; every release runs them all", "[afk] selected: 0 of 2 test files"]);
    expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({ success: true, testResults: [], selection: { selected: 0, of: 2, why: null } });
  });

  it("runs vitest on the chosen files alone, or on the whole project, and adds the line to its report", async () => {
    const report = path.join(dir, "vitest2.json");
    const given: string[][] = [];
    const vitest = async (args: string[]) => (given.push(args), writeFileSync(report, JSON.stringify({ success: false, testResults: [{ name: "x" }] })), 1);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await runSelection([`--outputFile.json=${report}`], ["src/a.test.ts", "src/b.test.ts"], { whole: null, files: ["src/a.test.ts"], by: {} }, vitest)).toBe(1);
      expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({ success: false, selection: { selected: 1, of: 2, why: null } });
      await runSelection([], ["src/a.test.ts"], { whole: { path: null, why: "no list" }, files: ["src/a.test.ts"], by: {} }, vitest);
    } finally {
      log.mockRestore();
    }
    expect(given).toEqual([
      ["run", "--project", "app", `--outputFile.json=${report}`, path.join(ROOT, "src/a.test.ts")],
      ["run", "--project", "app"],
    ]);
  });
});
