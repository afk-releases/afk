import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { changeOf, patchOf, pathsOf, readChange, sectionsOf, splitCombined } from "./landing-change";

/** A landing's change, read once (AFK-2557), over a git fixture and from text. */

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

function repo(files: Record<string, string | Buffer>): { dir: string; base: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-change-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD").trim() };
}

function write(dir: string, files: Record<string, string | Buffer>): void {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), text);
  }
}

function commitAll(dir: string): string {
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "change");
  return git(dir, "rev-parse", "HEAD").trim();
}

describe("readChange", () => {
  it("lists both sides of a rename, and counts each path's lines", async () => {
    const { dir, base } = repo({ "fence/rule.txt": "deny\nall\n", "keep.txt": "one\n" });
    git(dir, "mv", "fence/rule.txt", "rule.txt");
    write(dir, { "keep.txt": "one\ntwo\n" });
    const head = commitAll(dir);
    // git's own reading, with its rename detection, names only the new path.
    expect(git(dir, "diff", "--name-only", base, head).trim().split("\n")).toEqual(["keep.txt", "rule.txt"]);

    const change = await readChange(dir, base, head);
    expect(change.files.map((f) => [f.status, f.path, f.added, f.deleted])).toEqual([
      ["D", "fence/rule.txt", 0, 2],
      ["M", "keep.txt", 1, 0],
      ["A", "rule.txt", 2, 0],
    ]);
    expect(pathsOf(change)).toEqual(["fence/rule.txt", "keep.txt", "rule.txt"]);
    expect(change.files[0].patch.removed).toEqual([
      { line: 1, text: "deny" },
      { line: 2, text: "all" },
    ]);
    expect(change.files[1].patch.added).toEqual([{ line: 2, text: "two" }]);
  });

  it("hands back a path's patch exactly as `git diff --no-renames -- <path>` prints it, which the guardrail hold digests", async () => {
    const { dir, base } = repo({ "a b.txt": "x\n", "café.txt": "1\n2\n3\n4\n5\n6\n7\n8\n", "img.bin": Buffer.from([0, 1, 2, 0]), "z.txt": "z\n" });
    write(dir, { "a b.txt": "y\n", "café.txt": "1\n2\n3\nfour\n5\n6\n7\n8\n", "img.bin": Buffer.from([0, 9, 2, 0]) });
    unlinkSync(path.join(dir, "z.txt"));
    const head = commitAll(dir);
    const change = await readChange(dir, base, head);
    for (const paths of [["a b.txt"], ["café.txt", "img.bin"], ["z.txt", "a b.txt"], pathsOf(change)]) {
      expect(patchOf(change, paths).trim()).toBe(git(dir, "diff", "--no-renames", "--no-color", base, head, "--", ...paths).trim());
    }
    const bin = change.files.find((f) => f.path === "img.bin")!;
    expect([bin.added, bin.deleted, bin.patch.added]).toEqual([null, null, []]);
    expect(change.files.find((f) => f.path === "café.txt")!.patch.added).toEqual([{ line: 4, text: "four" }]);
  });

  it("keeps both of the sections git prints for a type change", async () => {
    const { dir, base } = repo({ "target.txt": "t\n" });
    symlinkSync("target.txt", path.join(dir, "link"));
    const mid = commitAll(dir);
    unlinkSync(path.join(dir, "link"));
    write(dir, { link: "now a file\n" });
    const head = commitAll(dir);
    const change = await readChange(dir, mid, head);
    expect(change.files.map((f) => [f.status, f.path])).toEqual([["M", "link"]]);
    expect(change.files[0].patch.added).toEqual([{ line: 1, text: "now a file" }]);
    expect(patchOf(change, ["link"]).trim()).toBe(git(dir, "diff", "--no-renames", "--no-color", mid, head, "--", "link").trim());
  });
});

describe("readChange in one git process (AFK-13130)", () => {
  /** The change as the three separate reads before AFK-13130 gave it to changeOf. */
  const threeReads = (dir: string, base: string, head: string) =>
    changeOf(
      base,
      head,
      git(dir, "diff", "--name-status", "-z", "--no-renames", base, head),
      git(dir, "diff", "--numstat", "-z", "--no-renames", base, head),
      git(dir, "diff", "--no-renames", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", base, head),
    );

  it("reads every shape of path as the three separate reads did", async () => {
    const { dir, base } = repo({
      "gone.txt": "bye\n",
      "moved/from.txt": "a\nb\n",
      "mode.sh": "echo\n",
      "img.bin": Buffer.from([0, 1, 2]),
      "target.txt": "t\n",
      "edit.txt": "1\n2\n3\n",
    });
    symlinkSync("target.txt", path.join(dir, "link"));
    const mid = commitAll(dir);
    unlinkSync(path.join(dir, "gone.txt"));
    git(dir, "mv", "moved/from.txt", "to.txt");
    chmodSync(path.join(dir, "mode.sh"), 0o755);
    unlinkSync(path.join(dir, "link"));
    write(dir, {
      link: "a file now\n",
      "img.bin": Buffer.from([0, 9, 2]),
      "edit.txt": "1\ntwo\n3\n",
      "new.txt": "fresh\n",
      "empty.txt": "",
      "a b.txt": "space\n",
      "tab\there.txt": "tab\n",
      "café.txt": "accent\n",
      'q"uote.txt': "quote\n",
    });
    const head = commitAll(dir);
    for (const [from, to] of [[base, head], [mid, head], [base, mid]]) {
      expect(await readChange(dir, from, to)).toEqual(threeReads(dir, from, to));
    }
    const statuses = Object.fromEntries((await readChange(dir, mid, head)).files.map((f) => [f.path, [f.status, f.added, f.deleted]]));
    expect(statuses).toMatchObject({
      "gone.txt": ["D", 0, 1],
      "moved/from.txt": ["D", 0, 2],
      "to.txt": ["A", 2, 0],
      "mode.sh": ["M", 0, 0],
      "img.bin": ["M", null, null],
      link: ["M", 1, 1],
      "empty.txt": ["A", 0, 0],
      "tab\there.txt": ["A", 1, 0],
      'q"uote.txt': ["A", 1, 0],
    });
  });

  it("reads an empty range, and a tree as the head, as the three separate reads did", async () => {
    const { dir, base } = repo({ "a.txt": "a\n" });
    expect(await readChange(dir, base, base)).toEqual({ base, head: base, files: [] });
    write(dir, { "b.txt": "b\n" });
    const head = commitAll(dir);
    const tree = git(dir, "rev-parse", `${head}^{tree}`).trim();
    expect(await readChange(dir, base, tree)).toEqual(threeReads(dir, base, tree));
  });

  it("splits git's combined output at the empty record before the patch, and reads nothing as no change", () => {
    expect(splitCombined("")).toEqual(["", "", ""]);
    const out = ":100644 000000 aaa 000 D\0x.txt\0:000000 100644 000 bbb A\0:odd\0" + "0\t1\tx.txt\0" + "1\t0\t:odd\0\0" + "diff --git a/x.txt b/x.txt\n";
    expect(splitCombined(out)).toEqual(["D\0x.txt\0A\0:odd\0", "0\t1\tx.txt\0" + "1\t0\t:odd\0", "diff --git a/x.txt b/x.txt\n"]);
  });
});

describe("changeOf", () => {
  it("refuses a change whose patch and paths don't agree, rather than reading part of it", () => {
    const patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";
    expect(() => changeOf("a", "b", "M\0x\0M\0y\0", "1\t1\tx\0", patch)).toThrow("has no part for y");
    expect(() => changeOf("a", "b", "", "", patch)).toThrow("has parts for x");
  });
});

describe("sectionsOf", () => {
  it("reads a patch by its structure: header-like lines inside a hunk are lines", () => {
    const patch = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -3,2 +3,2 @@", "--- a/y", " same", "+++ b/z", "diff --git a/w b/w", "--- a/w", "+++ /dev/null", "@@ -1 +0,0 @@", "-gone", ""].join("\n");
    const [x, w] = sectionsOf(patch);
    expect(x).toMatchObject({ path: "x", newPath: "x", removed: [{ line: 3, text: "-- a/y" }], added: [{ line: 4, text: "++ b/z" }] });
    expect(x.text).toBe(patch.split("diff --git a/w")[0]);
    expect(w).toMatchObject({ path: "w", newPath: null, removed: [{ line: 1, text: "gone" }], added: [] });
    expect(() => sectionsOf("diff --git a/x b/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+one\n")).toThrow("can't be read safely");
  });
});
