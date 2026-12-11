import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { selectionOf } from "../../src/lib/domain/check-selection.ts";
import { changedOf, chosen, lineOf, reportOf, runFor, runSelection, whyOf } from "./run.mts";
import type { MapFile } from "./select.mts";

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

describe("a listing whose entry the change adds, against main's mounted copy (AFK-13913)", () => {
  it("runs the listing's readers where main's tree lacks the entry or nothing is mounted, and not where it holds it", () => {
    const tree = path.join(dir, "listing-tree");
    mkdirSync(path.join(tree, "examples/zz"), { recursive: true });
    writeFileSync(path.join(tree, "examples/zz/a.ts"), "export const a = 1;\n");
    const [without, holding] = [path.join(dir, "listing-main"), path.join(dir, "listing-main-zz")];
    mkdirSync(path.join(without, "examples/aws"), { recursive: true });
    mkdirSync(path.join(holding, "examples/zz"), { recursive: true });
    const tests = ["scripts/check-reach.test.ts", "src/lib/cells/sample-budgets.test.ts", "src/test-shards.test.ts"];
    expect(chosen(["examples/zz/a.ts"], tests, tree, without)).toMatchObject({ whole: null, files: tests });
    expect(chosen(["examples/zz/a.ts"], tests, tree, path.join(dir, "unmounted"))).toMatchObject({ whole: null, files: tests });
    expect(chosen(["examples/zz/a.ts"], tests, tree, holding)).toMatchObject({ whole: null, files: [] });
  });

  it("runs them for the last file deleted under an entry, with main's tree mounted and without", () => {
    // `cell-agent/gone` only in main's tree. roles-anywhere-ca.test.ts lists `cell-agent` and not the root,
    // and fence-probe.test.ts holds `cell-agent` as an untraced root, so the path runs narrowed.
    const tree = path.join(dir, "gone-tree");
    const main = path.join(dir, "gone-main");
    mkdirSync(path.join(tree, "cell-agent"), { recursive: true });
    writeFileSync(path.join(tree, "cell-agent/a.ts"), "export const a = 1;\n");
    mkdirSync(path.join(main, "cell-agent/gone"), { recursive: true });
    const tests = ["cell-agent/fence-probe.test.ts", "src/lib/gateway/roles-anywhere-ca.test.ts"];
    expect(chosen(["cell-agent/gone/x.yaml"], tests, tree, main)).toMatchObject({ whole: null, files: tests });
    expect(chosen(["cell-agent/gone/x.yaml"], tests, tree, path.join(dir, "unmounted"))).toMatchObject({ whole: null, files: tests });
  });
});

describe("a change to the read map, diffed against main's mounted copy (AFK-13110)", () => {
  const MAP = "scripts/suite-select/reads.json";
  const shipped = JSON.parse(readFileSync(path.join(ROOT, MAP), "utf8")) as MapFile;
  const dropped = shipped.tests![0]!;
  // Main's tree as the check mounts it, outside the repo: the shipped map without one test file.
  const main = path.join(dir, "main");
  mkdirSync(path.join(main, "scripts/suite-select"), { recursive: true });
  writeFileSync(path.join(main, MAP), JSON.stringify({ ...shipped, tests: shipped.tests!.slice(1) }));
  const tree = path.join(dir, "map-tree");
  mkdirSync(path.join(tree, "src"), { recursive: true });
  writeFileSync(path.join(tree, "src/a.ts"), "export const a = 1;\n");

  it("runs the files the map's change moved against main's copy, and the map's readers, and says so in the line", () => {
    const selection = chosen([MAP], shipped.tests!, tree, main);
    expect(selection.whole).toBeNull();
    expect(selection.by[dropped]).toBe("map");
    expect(selection.by["scripts/suite-select/select.test.ts"]).toBe("map");
    const line = lineOf({ selected: 3, of: 1993, why: null, map: ["a", "b"] });
    expect(line).toBe("[afk] selected: 3 of 1,993 test files, 2 for the read map's change against main's");
    expect(selectionOf(line)).toEqual({ selected: 3, of: 1993 });
  });

  it("names the files it runs for the map's change in the report's selection", async () => {
    const report = path.join(dir, "vitest-map.json");
    const said: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => void said.push(line));
    try {
      const by = { "src/a.test.ts": "changed", "src/b.test.ts": "map" } as const;
      await runSelection([`--outputFile.json=${report}`], ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"], { whole: null, files: ["src/a.test.ts", "src/b.test.ts"], by }, async () => 0);
    } finally {
      log.mockRestore();
    }
    expect(said[0]).toBe("[afk] selected: 2 of 3 test files, 1 for the read map's change against main's");
    expect(JSON.parse(readFileSync(report, "utf8")).selection).toEqual({ selected: 2, of: 3, why: null, map: ["src/b.test.ts"] });
  });

  it("runs whole, with the map's own why, where nothing is mounted", () => {
    expect(whyOf(chosen([MAP], shipped.tests!, tree, path.join(dir, "unmounted")))).toBe(`since ${MAP} (the read map, with no copy of main's at /repos/afk to diff it against)`);
  });
});

describe("a change to the checks file, diffed against main's mounted copy (AFK-13496)", () => {
  const CHECKS = ".afk/checks.yaml";
  const text = readFileSync(path.join(ROOT, CHECKS), "utf8");
  const tests = JSON.parse(readFileSync(path.join(ROOT, "scripts/suite-select/reads.json"), "utf8")).tests as string[];
  // Main's tree as the check mounts it, and the landed tree, each outside the repo with a checks file of its own.
  const main = path.join(dir, "checks-main");
  mkdirSync(path.join(main, ".afk"), { recursive: true });
  writeFileSync(path.join(main, CHECKS), text);
  const treeOf = (name: string, checks: string) => {
    const tree = path.join(dir, name);
    mkdirSync(path.join(tree, ".afk"), { recursive: true });
    mkdirSync(path.join(tree, "src"), { recursive: true });
    writeFileSync(path.join(tree, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(tree, CHECKS), checks);
    return tree;
  };

  it("prints selected for a change that leaves the hands_back: globs, image, env, setup, keep and suite alone", () => {
    const tree = treeOf("checks-comment", `${text}\n# a comment the change adds\n`);
    const selection = chosen([CHECKS], tests, tree, main);
    expect(selection.whole).toBeNull();
    expect(selection.by["src/lib/checks.test.ts"]).toBe("reads");
    expect(lineOf({ selected: selection.files.length, of: tests.length, why: whyOf(selection) })).toMatch(/^\[afk\] selected: [\d,]+ of [\d,]+ test files$/);
  });

  it("prints whole for a change that moves the hands_back: globs", () => {
    expect(text).toContain("hands_back: [plugin/afk/evals, ");
    const tree = treeOf("checks-hands-back", text.replace("hands_back: [plugin/afk/evals, ", "hands_back: [plugin/afk/evals, plugin/afk/more, "));
    const selection = chosen([CHECKS], tests, tree, main);
    expect(lineOf({ selected: null, of: tests.length, why: whyOf(selection) })).toBe(`[afk] whole: ${tests.length.toLocaleString("en-US")} test files, since ${CHECKS} (its hands_back: globs differ from main's)`);
  });

  it("runs whole, with the checks file's own why, where nothing is mounted", () => {
    const tree = treeOf("checks-unmounted", `${text}\n# a comment\n`);
    expect(whyOf(chosen([CHECKS], tests, tree, path.join(dir, "unmounted")))).toBe(`since ${CHECKS} (the checks file, with no copy of main's at /repos/afk to diff it against)`);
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
