// First, so git-head.ts's `promisify(execFile)` is of the counted one.
import { countOutside } from "./outside-count";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutHead, headFromFiles, upstreamFromFiles } from "./git-head";

/**
 * A checkout's HEAD read from its files (AFK-2270): each way git keeps it,
 * with no fork, and `git rev-parse HEAD` only where the files don't say.
 */
const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repo(...init: string[]): { dir: string; commit: () => string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afk-git-head-"));
  git(dir, "init", "-q", "-b", "main", ...init);
  let n = 0;
  const commit = () => {
    writeFileSync(path.join(dir, "f.txt"), `${++n}`);
    git(dir, "add", "f.txt");
    git(dir, ...AUTHOR, "commit", "-qm", `change ${n}`);
    return git(dir, "rev-parse", "HEAD");
  };
  return { dir, commit };
}

/** Whether this git keeps refs in a reftable (2.45 on): the lander's image may be older. */
const reftable = (() => {
  try {
    git(mkdtempSync(path.join(os.tmpdir(), "afk-git-head-probe-")), "init", "-q", "--ref-format=reftable");
    return true;
  } catch {
    return false;
  }
})();

/** The head as read, and the processes the read forked. */
async function read(cwd: string) {
  const { value, spawned } = await countOutside(() => checkoutHead(cwd));
  return { head: value, spawned };
}

describe("checkoutHead", () => {
  it("reads a branch's loose ref, and follows it as main moves", async () => {
    const r = repo();
    const first = r.commit();
    expect(await read(r.dir)).toEqual({ head: first, spawned: [] });
    const second = r.commit();
    expect(await read(r.dir)).toEqual({ head: second, spawned: [] });
  });

  it("reads a ref git gc packed", async () => {
    const r = repo();
    const sha = r.commit();
    git(r.dir, "pack-refs", "--all");
    expect(git(r.dir, "for-each-ref", "--format=%(refname)")).toContain("refs/heads/main");
    expect(await read(r.dir)).toEqual({ head: sha, spawned: [] });
  });

  it("takes a detached HEAD's commit", async () => {
    const r = repo();
    const first = r.commit();
    r.commit();
    git(r.dir, "checkout", "-q", "--detach", first);
    expect(await read(r.dir)).toEqual({ head: first, spawned: [] });
  });

  it("follows a linked worktree's .git file to its gitdir, and its refs to the common one", async () => {
    const r = repo();
    r.commit();
    const wt = path.join(mkdtempSync(path.join(os.tmpdir(), "afk-git-head-wt-")), "wt");
    git(r.dir, "worktree", "add", "-q", "-b", "side", wt);
    writeFileSync(path.join(wt, "g.txt"), "side");
    git(wt, "add", "g.txt");
    git(wt, ...AUTHOR, "commit", "-qm", "side");
    const side = git(wt, "rev-parse", "HEAD");
    expect(await read(wt)).toEqual({ head: side, spawned: [] });
    // A packed branch is in the common directory's packed-refs.
    git(r.dir, "pack-refs", "--all");
    expect(await read(wt)).toEqual({ head: side, spawned: [] });
  });

  it.skipIf(!reftable)("asks git where the files don't say, as a reftable repo keeps its refs", async () => {
    const r = repo("--ref-format=reftable");
    const sha = r.commit();
    expect(await headFromFiles(r.dir)).toBeNull();
    const { head, spawned } = await read(r.dir);
    expect(head).toBe(sha);
    expect(spawned).toEqual(["git rev-parse HEAD"]);
  });

  it("is null where there is no checkout, or nothing committed", async () => {
    const none = mkdtempSync(path.join(os.tmpdir(), "afk-git-head-none-"));
    expect(await checkoutHead(none)).toBeNull();
    expect(await checkoutHead(path.join(none, "missing"))).toBeNull();
    expect(await checkoutHead(repo().dir)).toBeNull();
  });
});

/** A checkout's upstream read from its files (AFK-2962): what keeps the unpushed counts, with no fork. */
describe("upstreamFromFiles", () => {
  it("reads the tracked branch's remote ref, loose and packed, and moves with a push", async () => {
    const origin = repo();
    origin.commit();
    const dir = mkdtempSync(path.join(os.tmpdir(), "afk-git-head-clone-"));
    execFileSync("git", ["clone", "-q", origin.dir, dir], { cwd: os.tmpdir() });
    const tracked = () => git(dir, "rev-parse", "@{u}");
    const read = await countOutside(() => upstreamFromFiles(dir));
    expect(read.value).toBe(tracked());
    expect(read.spawned).toEqual([]);
    git(dir, "pack-refs", "--all");
    expect(await upstreamFromFiles(dir)).toBe(tracked());
    writeFileSync(path.join(dir, "g.txt"), "local");
    git(dir, "add", "g.txt");
    git(dir, ...AUTHOR, "commit", "-qm", "local");
    git(origin.dir, "config", "receive.denyCurrentBranch", "ignore");
    git(dir, "push", "-q", "origin", "HEAD");
    expect(await upstreamFromFiles(dir)).toBe(git(dir, "rev-parse", "HEAD"));
  });

  it("is null with no upstream, a detached HEAD or no checkout", async () => {
    const { dir, commit } = repo();
    const sha = commit();
    expect(await upstreamFromFiles(dir)).toBeNull();
    git(dir, "checkout", "-q", sha);
    expect(await upstreamFromFiles(dir)).toBeNull();
    expect(await upstreamFromFiles(mkdtempSync(path.join(os.tmpdir(), "afk-git-head-none-")))).toBeNull();
  });
});
