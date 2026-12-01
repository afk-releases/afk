import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyHandBack, ownedBy, readHandBack, writeHandBack } from "./hand-back";

/** What `.afk/checks.yaml`'s `copies` check owns. */
const COPIES = ["plugin/afk/evals", "!plugin/afk/evals/**/graders/**", "!plugin/afk/evals/**/results/**", "src/lib/tools/tool-inputs.baseline.json"];

function handedBack(files: Record<string, string>, removed?: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-handback-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, "files", p)), { recursive: true });
    writeFileSync(path.join(dir, "files", p), text);
  }
  if (removed) writeFileSync(path.join(dir, "removed"), `${removed.join("\n")}\n`);
  return dir;
}

describe("what a check's hands_back: owns (AFK-2564)", () => {
  it("owns what a glob names, but what a `!` one leaves out, at any depth", () => {
    const owned = ownedBy(COPIES);
    expect(owned("plugin/afk/evals/land/_tools.json")).toBe(true);
    expect(owned("src/lib/tools/tool-inputs.baseline.json")).toBe(true);
    expect(owned("plugin/afk/evals/land/graders/rubric.md")).toBe(false);
    expect(owned("plugin/afk/evals/graders/shared.md")).toBe(false);
    expect(owned("plugin/afk/evals/results/run.json")).toBe(false);
    expect(owned("plugin/afk/skills/do-todo/SKILL.md")).toBe(false);
    expect(owned("src/lib/lander.ts")).toBe(false);
  });
});

describe("reading a hand-back (AFK-2564)", () => {
  it("reads the files written and the paths the check listed as removed", () => {
    const dir = handedBack({ "plugin/afk/evals/land/_tools.json": "{}\n", "src/lib/tools/tool-inputs.baseline.json": "{}\n" }, ["plugin/afk/evals/gone/case.yaml", "plugin/afk/evals/gone/case.yaml"]);
    expect(readHandBack(dir, "copies", COPIES)).toEqual({
      check: "copies",
      written: ["plugin/afk/evals/land/_tools.json", "src/lib/tools/tool-inputs.baseline.json"],
      removed: ["plugin/afk/evals/gone/case.yaml"],
    });
  });

  it("refuses a file or a removal it doesn't own, a grader included", () => {
    expect(readHandBack(handedBack({ "src/lib/lander.ts": "x" }), "copies", COPIES)).toEqual({ error: expect.stringContaining("handed back src/lib/lander.ts, outside what its hands_back: owns") });
    expect(readHandBack(handedBack({}, ["plugin/afk/evals/land/graders/rubric.md"]), "copies", COPIES)).toEqual({ error: expect.stringContaining("plugin/afk/evals/land/graders/rubric.md") });
  });

  it("refuses a removal that climbs out of the repo, or names git's own directory", () => {
    const owned = ["**"];
    expect(readHandBack(handedBack({}, ["../outside"]), "x", owned)).toHaveProperty("error");
    expect(readHandBack(handedBack({}, ["/etc/passwd"]), "x", owned)).toHaveProperty("error");
    expect(readHandBack(handedBack({}, [".git/config"]), "x", owned)).toHaveProperty("error");
  });

  it("takes only plain files, never a link out of the directory", () => {
    const dir = handedBack({ "plugin/afk/evals/land/case.yaml": "x" });
    symlinkSync("/etc/hosts", path.join(dir, "files", "plugin/afk/evals/land/_tools.json"));
    expect(readHandBack(dir, "copies", COPIES)).toEqual({ error: expect.stringMatching(/plugin\/afk\/evals\/land\/_tools\.json, which is not a plain file/) });
  });

  it("reads an empty directory as nothing handed back", () => {
    expect(readHandBack(mkdtempSync(path.join(tmpdir(), "afk-handback-")), "copies", COPIES)).toEqual({ check: "copies", written: [], removed: [] });
  });
});

describe("writing a hand-back into a tree (AFK-2564)", () => {
  it("writes each file over its own, makes its directory, and removes what was listed, leaving the rest", () => {
    const tree = mkdtempSync(path.join(tmpdir(), "afk-handback-tree-"));
    mkdirSync(path.join(tree, "gen/keep"), { recursive: true });
    writeFileSync(path.join(tree, "gen/out.txt"), "stale\n");
    writeFileSync(path.join(tree, "gen/old.txt"), "old\n");
    writeFileSync(path.join(tree, "gen/keep/a.txt"), "kept\n");
    const dir = handedBack({ "gen/out.txt": "fresh\n", "gen/new/b.txt": "new\n" }, ["gen/old.txt", "gen/never.txt"]);
    const back = readHandBack(dir, "gen", ["gen"]);
    if ("error" in back) throw new Error(back.error);
    expect(applyHandBack(dir, tree, back)).toBeNull();
    expect(readFileSync(path.join(tree, "gen/out.txt"), "utf8")).toBe("fresh\n");
    expect(readFileSync(path.join(tree, "gen/new/b.txt"), "utf8")).toBe("new\n");
    expect(existsSync(path.join(tree, "gen/old.txt"))).toBe(false);
    expect(readFileSync(path.join(tree, "gen/keep/a.txt"), "utf8")).toBe("kept\n");
  });

  it("writes nothing through a link the change put in the tree, at the path or above it (AFK-2585)", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "afk-handback-outside-"));
    writeFileSync(path.join(outside, "secret.txt"), "untouched\n");
    for (const [link, target, handed] of [
      ["gen", outside, "gen/secret.txt"],
      ["gen/out.txt", path.join(outside, "secret.txt"), "gen/out.txt"],
    ]) {
      const tree = mkdtempSync(path.join(tmpdir(), "afk-handback-tree-"));
      mkdirSync(path.join(tree, path.dirname(link)), { recursive: true });
      symlinkSync(target, path.join(tree, link));
      writeFileSync(path.join(tree, "fine.txt"), "stale\n");
      const dir = handedBack({ "fine.txt": "fresh\n", [handed]: "overwritten\n" });
      const back = readHandBack(dir, "gen", ["gen", "fine.txt"]);
      if ("error" in back) throw new Error(back.error);
      expect(applyHandBack(dir, tree, back)).toEqual({ error: `the check gen handed back ${handed} (through ${link}), which runs through a link in the change, so nothing it handed back lands` });
      expect(readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("untouched\n");
      expect(readFileSync(path.join(tree, "fine.txt"), "utf8")).toBe("stale\n");
    }
  });

  it("removes nothing through a link either", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "afk-handback-outside-"));
    writeFileSync(path.join(outside, "keep.txt"), "kept\n");
    const tree = mkdtempSync(path.join(tmpdir(), "afk-handback-tree-"));
    symlinkSync(outside, path.join(tree, "gen"));
    const dir = handedBack({}, ["gen/keep.txt"]);
    const back = readHandBack(dir, "gen", ["gen"]);
    if ("error" in back) throw new Error(back.error);
    expect(applyHandBack(dir, tree, back)).toEqual({ error: expect.stringContaining("which runs through a link in the change") });
    expect(existsSync(path.join(outside, "keep.txt"))).toBe(true);
  });
});

describe("writing a cell pod's hand-back for the lander (AFK-2585)", () => {
  const b64 = (t: string) => Buffer.from(t).toString("base64");
  const fresh = () => mkdtempSync(path.join(tmpdir(), "afk-handback-"));

  it("writes the layout Colima's container leaves, which the lander reads as it reads that", () => {
    const dir = fresh();
    const back = { files: [{ path: "plugin/afk/evals/land/_tools.json", content: b64("{}\n") }], removed: ["plugin/afk/evals/gone/case.yaml"], odd: [] };
    expect(writeHandBack(dir, "copies", COPIES, back)).toBeNull();
    expect(readFileSync(path.join(dir, "files/plugin/afk/evals/land/_tools.json"), "utf8")).toBe("{}\n");
    expect(readHandBack(dir, "copies", COPIES)).toEqual({ check: "copies", written: ["plugin/afk/evals/land/_tools.json"], removed: ["plugin/afk/evals/gone/case.yaml"] });
  });

  it("leaves a path it doesn't own for the lander to refuse, as it refuses Colima's", () => {
    const dir = fresh();
    expect(writeHandBack(dir, "copies", COPIES, { files: [{ path: "src/lib/lander.ts", content: b64("x") }], removed: [], odd: [] })).toBeNull();
    expect(readHandBack(dir, "copies", COPIES)).toEqual({ error: expect.stringContaining("handed back src/lib/lander.ts, outside what its hands_back: owns") });
  });

  it("refuses, and writes nothing of, a path out of the repo or anything not a plain file", () => {
    for (const back of [
      { files: [{ path: "plugin/afk/evals/a.json", content: b64("a") }, { path: "../../escaped", content: b64("x") }], removed: [], odd: [] },
      { files: [{ path: "plugin/afk/evals/a.json", content: b64("a") }], removed: ["/etc/passwd"], odd: [] },
      { files: [{ path: "plugin/afk/evals/a.json", content: b64("a") }], removed: [], odd: ["plugin/afk/evals/link"] },
    ]) {
      const dir = fresh();
      expect(writeHandBack(dir, "copies", COPIES, back)).toEqual({ error: expect.stringMatching(/^the check copies handed back .*(outside what its hands_back: owns|not a plain file)/) });
      expect(existsSync(path.join(dir, "files"))).toBe(false);
      expect(existsSync(path.join(dir, "removed"))).toBe(false);
    }
  });
});
