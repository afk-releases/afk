import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { byCommandOnlyAt, caseDigest, caseDigests, casesAt, changedCases, withDigests } from "./digest";

/**
 * A case's digest (AFK-12226): what a run of the case reads of the suite,
 * the same from `scripts/eval.ts` and from the generator at a Verify ask.
 */
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "afk-digest-"));
  roots.push(root);
  for (const [f, text] of Object.entries(files)) write(root, f, text);
  return root;
}

function write(root: string, f: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
  writeFileSync(path.join(root, f), text);
}

const SUITE = {
  "plugin/afk/evals/a/case.yaml": "a\n",
  "plugin/afk/evals/a/tools-overlay.json": "{}\n",
  "plugin/afk/evals/a/mocks/harness/_tools.json": "[]\n",
  "plugin/afk/evals/b/case.yaml": "b\n",
  "plugin/afk/evals/mocks/harness/_tools.json": "[]\n",
  "plugin/afk/evals/results/run/aggregate-result.json": "{}\n",
  "plugin/afk/evals-by-command/a/case.yaml": "a twin\n",
  "plugin/afk/evals-by-command/c/case.yaml": "c twin\n",
  "plugin/afk/skills/do-todo/SKILL.md": "do\n",
};

describe("a case's digest", () => {
  it("moves with the case's own files, its twin's, the shared mocks and the skills, and with nothing else", () => {
    const root = tree(SUITE);
    const before = caseDigest(root, "a");
    expect(caseDigests(root, ["a", "b"])).toEqual({ a: before, b: caseDigest(root, "b") });
    // A run's reports and another case are read by no run of this one.
    write(root, "plugin/afk/evals/results/run/aggregate-result.json", "{ \"other\": 1 }\n");
    write(root, "plugin/afk/evals/a/results/x.json", "{}\n");
    write(root, "plugin/afk/evals/b/case.yaml", "b changed\n");
    // Nor the case's assembled catalogue, which git ignores (AFK-12919).
    write(root, "plugin/afk/evals/a/mocks/harness/_tools.json", "[\"assembled\"]\n");
    expect(caseDigest(root, "a")).toBe(before);
    for (const f of ["plugin/afk/evals/a/case.yaml", "plugin/afk/evals/a/tools-overlay.json", "plugin/afk/evals/a/mocks/browser/page.json", "plugin/afk/evals-by-command/a/case.yaml", "plugin/afk/evals/mocks/harness/_tools.json", "plugin/afk/skills/do-todo/SKILL.md"]) {
      const again = tree(SUITE);
      write(again, f, "changed\n");
      expect(caseDigest(again, "a"), f).not.toBe(before);
    }
    // The same files in another tree read the same.
    expect(caseDigest(tree(SUITE), "a")).toBe(before);
  });

  it("lists every case of the suite and its twins, and takes a changed case from a rewritten case.yaml alone", () => {
    expect(casesAt(tree(SUITE))).toEqual(["a", "b", "c"]);
    // c is only a twin, which a run reaches only with --tag by-command (AFK-14004); a has its original too.
    expect(byCommandOnlyAt(tree(SUITE))).toEqual(["c"]);
    expect(changedCases([{ stale: ["a/mocks/harness/_tools.json", "mocks/harness/_tools.json", "b/case.yaml"] }, { stale: ["c/case.yaml", "b/case.yaml"] }])).toEqual(["b", "c"]);
    expect(changedCases([{ stale: ["a/mocks/harness/_tools.json"] }])).toEqual([]);
  });

  it("writes each case the report holds into it, and nothing into a report that isn't JSON", () => {
    const report = JSON.stringify({ costUsd: 1, cases: [{ name: "a" }, { name: "z" }] });
    expect(JSON.parse(withDigests(report, { a: "d-a", b: "d-b" })!)).toEqual({ costUsd: 1, cases: [{ name: "a" }, { name: "z" }], afkCaseDigests: { a: "d-a" } });
    expect(withDigests("not json", { a: "d-a" })).toBeNull();
  });
});
