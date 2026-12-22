import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { closedNamespaces } from "./git-remote";
import { changedFiles, previewOf, sharesNoHistory, tryRebase } from "./lander";

/**
 * The git a landing's ask reads once and hands on (AFK-13130): each read
 * given what its caller already read, or reading it in one process, answers
 * as the reads it replaced did, on real git.
 */

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const MAIN = "refs/heads/main";

function repo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-ask-reads-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

function commit(dir: string, files: Record<string, string>, message = "c"): string {
  for (const [p, text] of Object.entries(files)) writeFileSync(path.join(dir, p), text);
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

/** The merge-base as the ask reads it, null where git finds none. */
function mergeBase(dir: string, sha: string): string | null {
  try {
    return git(dir, "merge-base", MAIN, sha);
  } catch {
    return null;
  }
}

/** The files a branch changes as two reads found them before AFK-13130: the merge-base, then a diff from it. */
function filesByTwoReads(dir: string, sha: string): string[] {
  const base = mergeBase(dir, sha);
  if (!base || base === sha) return [];
  const out = git(dir, "diff", "--name-only", base, sha);
  return out ? out.split("\n") : [];
}

/** A repo whose main and `branch` (left checked out) share `base`, with a file each. */
function forked(): { dir: string; base: string; branch: string } {
  const dir = repo();
  const base = commit(dir, { "a.txt": "a\n", "b.txt": "b\n" });
  git(dir, "checkout", "-q", "-b", "topic");
  const branch = commit(dir, { "b.txt": "b2\n", "c.txt": "c\n" });
  git(dir, "checkout", "-q", "main");
  commit(dir, { "a.txt": "a2\n" });
  return { dir, base, branch };
}

/** A branch cut from a history main doesn't share. */
function unrelated(dir: string): string {
  git(dir, "checkout", "-q", "--orphan", "other");
  git(dir, "rm", "-rqf", ".");
  const sha = commit(dir, { "z.txt": "z\n" });
  git(dir, "checkout", "-q", "main");
  return sha;
}

describe("changedFiles in one `diff main...sha`", () => {
  it("lists what a branch changes since it left main", async () => {
    const { dir, branch } = forked();
    expect(await changedFiles(dir, MAIN, branch)).toEqual(["b.txt", "c.txt"]);
    expect(await changedFiles(dir, MAIN, branch)).toEqual(filesByTwoReads(dir, branch));
  });

  it("lists nothing for a branch main already carries", async () => {
    const { dir, branch } = forked();
    git(dir, ...AUTHOR, "merge", "-q", "--no-edit", branch);
    commit(dir, { "d.txt": "d\n" });
    expect(await changedFiles(dir, MAIN, branch)).toEqual([]);
    expect(filesByTwoReads(dir, branch)).toEqual([]);
  });

  it("lists nothing for a branch with no history in common", async () => {
    const { dir } = forked();
    const other = unrelated(dir);
    expect(await changedFiles(dir, MAIN, other)).toEqual([]);
    expect(filesByTwoReads(dir, other)).toEqual([]);
  });

  it("reads a branch that carries a merge commit as the two reads did", async () => {
    const { dir, branch } = forked();
    git(dir, "checkout", "-q", "topic");
    git(dir, ...AUTHOR, "merge", "-q", "--no-edit", "main");
    const merged = commit(dir, { "e.txt": "e\n" });
    git(dir, "checkout", "-q", "main");
    commit(dir, { "f.txt": "f\n" });
    expect(branch).not.toBe(merged);
    expect(await changedFiles(dir, MAIN, merged)).toEqual(filesByTwoReads(dir, merged));
    expect(await changedFiles(dir, MAIN, merged)).toEqual(["b.txt", "c.txt", "e.txt"]);
  });

  it("reads a criss-cross merge, with two merge-bases, as the two reads did", async () => {
    const dir = repo();
    commit(dir, { "a.txt": "a\n" });
    git(dir, "branch", "topic");
    const m1 = commit(dir, { "m.txt": "m1\n" });
    git(dir, "checkout", "-q", "topic");
    const t1 = commit(dir, { "t.txt": "t1\n" });
    git(dir, ...AUTHOR, "merge", "-q", "--no-edit", m1);
    const tip = commit(dir, { "t.txt": "t2\n", "x.txt": "x\n" });
    git(dir, "checkout", "-q", "main");
    git(dir, ...AUTHOR, "merge", "-q", "--no-edit", t1);
    commit(dir, { "m.txt": "m2\n" });
    expect(git(dir, "merge-base", "--all", MAIN, tip).split("\n")).toHaveLength(2);
    expect(await changedFiles(dir, MAIN, tip)).toEqual(filesByTwoReads(dir, tip));
  });

  it("takes the merge-base its caller read: none where there is none, nothing once main carries the branch", async () => {
    const { dir, base, branch } = forked();
    expect(await changedFiles(dir, MAIN, branch, base)).toEqual(["b.txt", "c.txt"]);
    expect(await changedFiles(dir, MAIN, branch, null)).toEqual([]);
    expect(await changedFiles(dir, MAIN, branch, branch)).toEqual([]);
  });
});

describe("sharesNoHistory given the merge-base", () => {
  it("answers as it does reading the merge-base itself", async () => {
    const { dir, branch } = forked();
    const other = unrelated(dir);
    // A branch that merged an unrelated history carries a root among the commits it would land.
    git(dir, "checkout", "-q", "-b", "recut", branch);
    git(dir, ...AUTHOR, "merge", "-q", "--no-edit", "--allow-unrelated-histories", other);
    const recut = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "main");
    const cases: [string, boolean][] = [
      [branch, false],
      [other, true],
      [recut, true],
      [git(dir, "rev-parse", "main~1"), false],
    ];
    for (const [sha, shares] of cases) {
      expect([sha, await sharesNoHistory(dir, MAIN, sha)]).toEqual([sha, shares]);
      expect([sha, await sharesNoHistory(dir, MAIN, sha, mergeBase(dir, sha))]).toEqual([sha, shares]);
    }
  });

  it("shares with any branch while main is unborn, given no merge-base", async () => {
    const dir = repo();
    git(dir, "checkout", "-q", "-b", "topic");
    const sha = commit(dir, { "a.txt": "a\n" });
    expect(await sharesNoHistory(dir, MAIN, sha)).toBe(false);
    expect(await sharesNoHistory(dir, MAIN, sha, null)).toBe(false);
  });
});

describe("previewOf and tryRebase given the merge-base", () => {
  it("preview the same change, and none once main carries the branch or shares no history", async () => {
    const { dir, base, branch } = forked();
    const preview = await previewOf(dir, MAIN, branch);
    expect(preview).toEqual({ head: branch, paths: ["b.txt", "c.txt"], diff: "+1 -1 b.txt\n+1 -0 c.txt" });
    expect(await previewOf(dir, MAIN, branch, base)).toEqual(preview);
    const none = { head: branch, paths: [], diff: "" };
    expect(await previewOf(dir, MAIN, branch, null)).toEqual(none);
    expect(await previewOf(dir, MAIN, branch, branch)).toEqual(none);
    const other = unrelated(dir);
    expect(await previewOf(dir, MAIN, other)).toEqual({ head: other, paths: [], diff: "" });
  });

  it("tryRebase tries the same rebase from the merge-base it is given: clean, conflicting, or nothing to say with none", async () => {
    const { dir, base, branch } = forked();
    // The tree is in the try's own object store, gone once the try ends, so it is read inside.
    const trees: string[][] = [];
    const read = async (tree: string, env: Record<string, string>) => {
      trees.push(execFileSync("git", ["ls-tree", "--name-only", tree], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } }).trim().split("\n"));
    };
    expect(await tryRebase(dir, MAIN, branch, { base: mergeBase(dir, branch), read })).toBeNull();
    expect(await tryRebase(dir, MAIN, branch, { base, read })).toBeNull();
    // Both made the tree the rebase would: main's a.txt with the branch's b.txt and c.txt.
    expect(trees).toEqual([
      ["a.txt", "b.txt", "c.txt"],
      ["a.txt", "b.txt", "c.txt"],
    ]);

    git(dir, "checkout", "-q", "-b", "clash", base);
    const clash = commit(dir, { "a.txt": "theirs\n" }, "clash");
    git(dir, "checkout", "-q", "main");
    const conflict = await tryRebase(dir, MAIN, clash, { base: mergeBase(dir, clash) });
    expect(conflict).toMatchObject({ files: ["a.txt"], applying: { sha: clash, subject: "clash" } });
    expect(await tryRebase(dir, MAIN, clash, { base })).toEqual(conflict);

    const other = unrelated(dir);
    expect(mergeBase(dir, other)).toBeNull();
    expect(await tryRebase(dir, MAIN, other, { base: null })).toBeNull();
  });
});

describe("tryRebase's commits from one read with the roots (AFK-14743)", () => {
  it("drops a patch main already has, as the rebase does, so its replay meets nothing main changed since", async () => {
    const { dir, base } = forked();
    git(dir, "checkout", "-q", "main");
    const picked = commit(dir, { "b.txt": "MAIN\n" }, "picked");
    commit(dir, { "b.txt": "LATER\n" }, "later");
    git(dir, "checkout", "-q", "-b", "carries", base);
    git(dir, ...AUTHOR, "cherry-pick", picked);
    const head = commit(dir, { "d.txt": "d\n" }, "own");
    git(dir, "checkout", "-q", "main");
    const trees: string[][] = [];
    const read = async (tree: string, env: Record<string, string>) => {
      trees.push(execFileSync("git", ["ls-tree", "--name-only", tree], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } }).trim().split("\n"));
    };
    // Replayed, the picked patch would meet main's later change to b.txt.
    expect(await tryRebase(dir, MAIN, head, { base: mergeBase(dir, head), read })).toBeNull();
    expect(trees).toEqual([["a.txt", "b.txt", "d.txt"]]);
  });
});

describe("closedNamespaces given the branches its caller listed", () => {
  it("finds the same closed namespaces in a listing with each branch's tip", async () => {
    const { dir, branch } = forked();
    for (const name of ["s/AFK-1/a", "s/AFK-1/b", "s/AFK-2/a", "s/odd/a"]) git(dir, "update-ref", `refs/heads/${name}`, branch);
    const todoOf = async (ref: string) => ({ state: ref === "AFK-1" ? ("closed" as const) : ("open" as const) });
    const listing = git(dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/s/");
    expect(await closedNamespaces(dir, todoOf)).toEqual(["refs/heads/s/AFK-1/"]);
    expect(await closedNamespaces(dir, todoOf, listing)).toEqual(["refs/heads/s/AFK-1/"]);
    expect(await closedNamespaces(dir, todoOf, "")).toEqual([]);
  });
});
