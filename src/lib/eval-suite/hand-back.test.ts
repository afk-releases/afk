import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HAND_BACK_BY_HAND } from "../eval-token";
import { generatedOnDisk, handBackSuite, readRoots } from "./hand-back";

/**
 * The generator's reading of the tree and its hand-back (AFK-13378), shared
 * by `gen-eval-suite.mts --hand-back` and the `copies` check's
 * `eval-suite.test.ts`: what the lander lands is exactly what is stale and
 * what is orphaned, in both roots.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "afk-hand-back-"));
  dirs.push(root);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  }
  return root;
}

/** Every file under a hand-back directory, by its path there. */
function handedBack(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const full = path.join(f.parentPath, f.name);
    out[path.relative(dir, full)] = readFileSync(full, "utf8");
  }
  return out;
}

const SUITE = "plugin/afk/evals";
const TWINS = "plugin/afk/evals-by-command";

describe("generatedOnDisk", () => {
  it("reads what the generator owns, leaving out graders, run reports and a case's whole catalogue", () => {
    const repo = tree({
      [`${SUITE}/a/case.yaml`]: "a\n",
      [`${SUITE}/a/graders/g.md`]: "by hand\n",
      [`${SUITE}/a/results/r.json`]: "{}\n",
      [`${SUITE}/a/mocks/harness/_tools.json`]: "{}\n",
      [`${SUITE}/mocks/harness/_tools.json`]: "shared\n",
      [`${TWINS}/a/graders/g.md`]: "generated\n",
      [`${TWINS}/a/results/r.json`]: "{}\n",
    });
    expect(Object.fromEntries(generatedOnDisk(path.join(repo, SUITE), "graders"))).toEqual({
      "a/case.yaml": "a\n",
      "mocks/harness/_tools.json": "shared\n",
    });
    expect(Object.fromEntries(generatedOnDisk(path.join(repo, TWINS), null))).toEqual({ "a/graders/g.md": "generated\n" });
  });

  it("reads a root the tree lacks as empty", () => {
    expect(generatedOnDisk(path.join(tree({}), SUITE), "graders").size).toBe(0);
  });
});

describe("handBackSuite", () => {
  it("hands back each stale file under files/ and each orphan in removed, in both roots, and says so", () => {
    const repo = tree({
      [`${SUITE}/a/case.yaml`]: "old\n",
      [`${SUITE}/a/scaffold.sh`]: "same\n",
      [`${SUITE}/gone/case.yaml`]: "gone\n",
      [`${SUITE}/a/mocks/harness/_tools.json`]: "assembled\n",
      [`${TWINS}/a/case.yaml`]: "twin\n",
      [`${TWINS}/old/case.yaml`]: "orphan\n",
    });
    const roots = readRoots(repo, [
      { dir: SUITE, wanted: new Map([["a/case.yaml", "new\n"], ["a/scaffold.sh", "same\n"], ["b/case.yaml", "added\n"]]), authored: "graders" },
      { dir: TWINS, wanted: new Map([["a/case.yaml", "twin\n"]]), authored: null },
    ]);
    const out = tree({});
    expect(handBackSuite(out, roots)).toEqual([
      `${SUITE}: handed back 2 stale files, and 1 removed`,
      `${TWINS}: handed back 0 stale files, and 1 removed`,
      HAND_BACK_BY_HAND,
    ]);
    expect(handedBack(out)).toEqual({
      [`files/${SUITE}/a/case.yaml`]: "new\n",
      [`files/${SUITE}/b/case.yaml`]: "added\n",
      removed: `${SUITE}/gone/case.yaml\n${TWINS}/old/case.yaml\n`,
    });
  });

  it("writes nothing where the tree holds what the generator writes", () => {
    const repo = tree({ [`${SUITE}/a/case.yaml`]: "a\n" });
    const out = tree({});
    const lines = handBackSuite(out, readRoots(repo, [{ dir: SUITE, wanted: new Map([["a/case.yaml", "a\n"]]), authored: "graders" }]));
    expect(lines).toEqual([`${SUITE}: handed back 0 stale files`]);
    expect(handedBack(out)).toEqual({});
    expect(existsSync(path.join(out, "removed"))).toBe(false);
  });
});
