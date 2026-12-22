import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { startsOf } from "../exec-relay-testing";
import { findingsOf } from "./findings";
import { runLocally } from "./local-pod.fixture";
import { readingCheck } from "./reading";
import { readReport } from "./report";
import { leftOut, readingTree, TOOL_FILES, TREE } from "./tree";

/** The tree the hub builds for a code-health reading (AFK-10364), over a git fixture, read as its pod reads it. */

// Every execFile goes through the server's exec relay, as on the hub and in the lander's tests (AFK-13152).
vi.mock("node:child_process", async (actual) => (await import("../exec-relay-testing")).execFileStandIn(await actual()));

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-health-tree-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

function commit(dir: string, files: Record<string, string | Buffer | null>, message: string): string {
  for (const [f, text] of Object.entries(files)) {
    const p = path.join(dir, f);
    if (text === null) rmSync(p);
    else {
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
  }
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

/** A function with `n` ifs in a row, complexity n + 1, under `name`. */
const ifs = (name: string, n: number) => `export function ${name}(a: number) {\n${Array.from({ length: n }, (_, i) => `  if (a === ${i}) return ${i};`).join("\n")}\n  return -1;\n}\n`;

const entries0 = (dir: string, tree: string) => git(dir, "ls-tree", "-r", "--name-only", tree).split("\n");
const listOf = (dir: string, tree: string) => git(dir, "cat-file", "blob", `${tree}:${TREE.list}`).split("\0").filter(Boolean);

describe("the reading's tree", () => {
  it("holds each changed file at the head and, where it had one, at the merge base, renames followed, beside afk's own tool, its git run by the exec relay", async () => {
    const dir = repo();
    const base = commit(dir, { "src/a.ts": ifs("a", 3), "src/old.ts": ifs("moved", 3), "src/gone.ts": ifs("gone", 2), "README.md": "hi\n" }, "base");
    git(dir, "checkout", "-q", "-b", "work");
    git(dir, "mv", "src/old.ts", "src/new.ts");
    const head = commit(dir, { "src/a.ts": ifs("a", 12), "src/new.ts": ifs("moved", 3) + "export const x = 1;\n", "src/added.ts": ifs("fresh", 10), "src/gone.ts": null, "README.md": "changed\n" }, "work");
    const { result: built, forked, relayed } = await startsOf("git", () => readingTree(dir, head, base));
    // git with input (check-attr, hash-object, update-index) is relayed too, so no git forks from this thread (AFK-13152).
    expect(forked).toBe(0);
    expect(relayed).toBeGreaterThan(0);
    expect(built?.changed.map(({ path, was }) => ({ path, was })).sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: "src/a.ts", was: "src/a.ts" },
      { path: "src/added.ts", was: null },
      { path: "src/new.ts", was: "src/old.ts" },
    ]);
    const tree = built!.tree;
    const list = listOf(dir, tree);
    expect(list.join(" ")).toContain("head src/new.ts base src/old.ts");
    // A file the change deletes is read at the base alone, for a function moved out of it.
    expect(list.join(" ")).toContain("base src/gone.ts");
    expect(entries0(dir, built!.tree)).not.toContain("head/src/gone.ts");
    expect(list).not.toContain("README.md");
    const entries = git(dir, "ls-tree", "-r", "--name-only", tree).split("\n");
    for (const f of TOOL_FILES) expect(entries).toContain(`${TREE.tool}/${path.basename(f)}`);
    expect(entries).toContain("base/src/a.ts");
    expect(entries).not.toContain("base/src/added.ts");
    // The tool comes from this install's own tree, byte for byte, never the branch's: each file, written in one git with the list (AFK-13130).
    for (const f of TOOL_FILES) {
      const blob = git(dir, "ls-tree", tree, `${TREE.tool}/${path.basename(f)}`).split(/\s+/)[2];
      expect([f, blob]).toEqual([f, execFileSync("git", ["hash-object", path.join(process.cwd(), f)], { cwd: tmpdir(), encoding: "utf8" }).trim()]);
    }
  });

  it("gives each file with a base the hunks a diff of its two blobs gives, a pure rename none, from one git diff however many files change", async () => {
    const dir = repo();
    const files = (n: number, k: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/f${i}.ts`, ifs(`f${i}`, 2 + k * (i % 3))]));
    const base = commit(dir, { ...files(8, 0), "src/same.ts": ifs("same", 4) }, "base");
    git(dir, "checkout", "-q", "-b", "two");
    // A pure rename sorts between changed files, so its pair's empty hunks sit in the middle.
    git(dir, "mv", "src/same.ts", "src/f1b.ts");
    const two = commit(dir, { "src/f0.ts": ifs("f0", 5), "src/f1.ts": "// one\n" + ifs("f1", 1) + "// two\n" }, "two");
    git(dir, "checkout", "-q", "-b", "eight", base);
    const eight = commit(dir, files(8, 3), "eight");
    const blob = (rev: string, p: string) => git(dir, "rev-parse", `${rev}:${p}`);
    const perBlob = (from: string, to: string) =>
      [...git(dir, "diff", "-U0", "--no-color", from, to).matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({
        base: Number(m[1]),
        baseLines: m[2] === undefined ? 1 : Number(m[2]),
        head: Number(m[3]),
        headLines: m[4] === undefined ? 1 : Number(m[4]),
      }));
    const twoRead = await startsOf("git", () => readingTree(dir, two, base));
    expect(twoRead.result?.changed).toEqual([
      { path: "src/f0.ts", was: "src/f0.ts", hunks: perBlob(blob(base, "src/f0.ts"), blob(two, "src/f0.ts")) },
      { path: "src/f1.ts", was: "src/f1.ts", hunks: perBlob(blob(base, "src/f1.ts"), blob(two, "src/f1.ts")) },
      { path: "src/f1b.ts", was: "src/same.ts", hunks: [] },
    ]);
    expect(twoRead.result?.changed[1].hunks).toHaveLength(3);
    const eightRead = await startsOf("git", () => readingTree(dir, eight, base));
    expect(eightRead.result?.changed.map((c) => [c.path, c.hunks])).toEqual(
      Array.from({ length: 8 }, (_, i) => [`src/f${i}.ts`, perBlob(blob(base, `src/f${i}.ts`), blob(eight, `src/f${i}.ts`))]).filter(([, h]) => (h as unknown[]).length),
    );
    expect(eightRead.relayed).toBe(twoRead.relayed);
  });

  it("reads hunks past a repo's textconv, external diff, binary attribute, prefixes and colour on any path", async () => {
    const dir = repo();
    const base = commit(dir, { "a.ts": ifs("a", 2), "b.ts": ifs("b", 2) }, "base");
    const head = commit(dir, { "a.ts": ifs("a", 4), "b.ts": "// top\n" + ifs("b", 2) }, "head");
    const plain = (await readingTree(dir, head, base))!.changed;
    expect(plain.map((c) => c.hunks?.length)).toEqual([1, 1]);
    git(dir, "config", "color.diff", "always");
    git(dir, "config", "color.ui", "always");
    git(dir, "config", "diff.external", "false");
    git(dir, "config", "diff.noprefix", "true");
    git(dir, "config", "diff.upper.textconv", "sed 1d");
    // Every path but the real ones, so the files are still read: the scratch tree's own names are what these meet.
    for (const attrs of ["[!ab]* diff=upper\n", "[!ab]* binary\n", "[!ab]* -diff\n"]) {
      writeFileSync(path.join(dir, ".git", "info", "attributes"), attrs);
      expect((await readingTree(dir, head, base))!.changed, attrs).toEqual(plain);
    }
  });

  it("leaves out what .gitattributes marks generated or vendored, lockfiles, links, binaries and files with no code, and lists one past its size", async () => {
    const dir = repo();
    const base = commit(dir, { "keep.ts": "export const a = 1;\n" }, "base");
    git(dir, "checkout", "-q", "-b", "work");
    symlinkSync("keep.ts", path.join(dir, "link.ts"));
    const head = commit(
      dir,
      {
        ".gitattributes": "gen/** linguist-generated\nthird/** linguist-vendored=true\nblob.* -diff\n",
        "gen/out.ts": ifs("gen", 20),
        "third/lib.ts": ifs("lib", 20),
        "blob.dat.ts": ifs("dat", 2),
        "pnpm-lock.yaml": "lockfileVersion: 9\n",
        "Cargo.lock": "x\n",
        "Makefile": "all:\n",
        "img.ts": Buffer.from([0, 1, 2, 3, 0, 255]),
        "big.py": `x = 1\n${"#".repeat(1024 * 1024)}\n`,
        "run.sh": "echo hi\n",
        "keep.ts": ifs("keep", 2),
      },
      "work",
    );
    const built = await readingTree(dir, head, base);
    // run.sh goes to the pod, which lists it as not read: no reader of lizard's reads shell.
    expect(built?.changed.map((c) => c.path).sort()).toEqual(["keep.ts", "run.sh"]);
    expect(built?.unread).toEqual([{ path: "big.py", why: "larger than 1 MiB" }]);
    expect(leftOut("docs/x.md")).toBe(true);
    expect(leftOut("Dockerfile")).toBe(true);
    expect(leftOut("a/b.ts")).toBe(false);
  });

  it("is null where nothing is left to read", async () => {
    const dir = repo();
    const base = commit(dir, { "a.md": "x\n" }, "base");
    const head = commit(dir, { "a.md": "y\n" }, "head");
    expect(await readingTree(dir, head, base)).toBeNull();
  });

  it("reads the repo whole with no base, every file at the head", async () => {
    const dir = repo();
    const head = commit(dir, { "a.ts": ifs("a", 2), "b/c.go": "package c\nfunc C() int { return 1 }\n", "d.md": "x\n" }, "one");
    const built = await readingTree(dir, head, null);
    expect(built?.changed).toEqual([
      { path: "a.ts", was: null },
      { path: "b/c.go", was: null },
    ]);
    expect(listOf(dir, built!.tree)).toEqual(["head", "a.ts", "head", "b/c.go"]);
    // git that fails as it takes its input is said as before the move to execFile (AFK-13152): update-index, since afk's own files are no longer written from stdin (AFK-13130).
    const bin = mkdtempSync(path.join(tmpdir(), "afk-health-bin-"));
    dirs.push(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { cwd: tmpdir(), encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *"update-index -z --index-info"*) cat >/dev/null; echo "fatal: disk gone" >&2; exit 3;; esac\nexec ${real} "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    const was = process.env.PATH;
    process.env.PATH = `${bin}:${was}`;
    try {
      await expect(readingTree(dir, head, null)).rejects.toThrow(/^git update-index exited 3: fatal: disk gone$/);
    } finally {
      process.env.PATH = was;
    }
  });
});

describe("a reading, the tree run as its pod runs it", () => {
  it("finds a function made worse, a new one past its limits, one moved between the changed files and nothing in what it left alone", async () => {
    const dir = repo();
    const base = commit(dir, { "src/a.ts": ifs("worse", 10) + ifs("same", 10), "src/b.ts": ifs("travels", 10) + ifs("stays", 1) }, "base");
    git(dir, "checkout", "-q", "-b", "work");
    // fresh's lines are its own: lines the base held would pair it with where they were (AFK-10594).
    const head = commit(dir, { "src/a.ts": ifs("worse", 12) + ifs("same", 10) + ifs("travels", 10), "src/b.ts": ifs("stays", 1), "src/c.ts": ifs("fresh", 9).replaceAll("a ===", "a >") }, "work");
    const built = (await readingTree(dir, head, base))!;
    const { check } = readingCheck("change");
    const out = await runLocally(dir, built.tree, check);
    expect(out.state, out.output).toBe("passed");
    const report = await readReport((out.report as { text: string }).text);
    if ("garbled" in report) throw new Error(report.garbled);
    const f = await findingsOf(report, "change", built.changed);
    expect(f.functions.map((x) => [x.path, x.name, x.isNew, x.figures.map((g) => [g.key, g.before, g.after])])).toEqual([
      ["src/a.ts", "worse", false, [["complexity", 11, 13], ["returns", 11, 13]]],
      ["src/c.ts", "fresh", true, [["complexity", null, 10], ["returns", null, 10]]],
    ]);
    // New or changed (AFK-11276): worse and fresh; travels moved whole, and git's hunks write none of same's or stays' lines.
    expect(f.read).toEqual({ files: 3, functions: 5, newOrChanged: 2, alreadyPast: 0 });
  });
});
