import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { startsOf } from "./exec-relay-testing";
import { branchesUnder, commitsIn, gitDirsOf, headCommitIn, headCommitOf, headOf, heldGit, keepAsk, keptAsk, tipOf } from "./lander-git";

/**
 * The lander's reads of git that start no process, or one for many
 * (AFK-14743), each answering as the git it stands for, on real git.
 */

// Every execFile goes through the server's exec relay, as on the hub (AFK-13152), so a test counts what it starts.
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));
// keptGit runs git in the shell's environment, which here is this process's own.
vi.mock("./shell-env", () => ({ shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }) }));

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-lander-git-"));
  dirs.push(dir);
  return dir;
}

function repo(...init: string[]): string {
  const dir = scratch();
  git(dir, "init", "-q", "-b", "main", ...init);
  return dir;
}

function commit(dir: string, file: string, text: string, message = "c"): string {
  writeFileSync(path.join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

/** A bare copy of `work` with branches under s/, some loose, some packed, one packed and then moved loose. */
function bareWithBranches(): { work: string; bare: string } {
  const work = repo();
  const one = commit(work, "a.txt", "1\n");
  const two = commit(work, "a.txt", "2\n");
  const three = commit(work, "a.txt", "3\n");
  const bare = scratch();
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(bare, "fetch", "-q", work, "+refs/heads/main:refs/heads/main");
  git(bare, "update-ref", "refs/heads/s/AFK-1/b", one);
  git(bare, "update-ref", "refs/heads/s/AFK-2/a", two);
  git(bare, "update-ref", "refs/heads/s/AFK-10/x/y", three);
  git(bare, "update-ref", "refs/heads/other", one);
  git(bare, "pack-refs", "--all");
  git(bare, "update-ref", "refs/heads/s/AFK-2/a", three);
  git(bare, "update-ref", "refs/heads/s/AFK-3/new", one);
  writeFileSync(path.join(bare, "refs", "heads", "s", "AFK-3", "half.lock"), `${two}\n`);
  return { work, bare };
}

const forEachRef = (bare: string) => git(bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/s/");

describe("HEAD and branch tips from git's files", () => {
  it("say what symbolic-ref and rev-parse say, starting no git, loose or packed", async () => {
    const { bare } = bareWithBranches();
    const { result, forked, relayed } = await startsOf("git", async () => ({
      head: await headOf(bare),
      packed: await tipOf(bare, "refs/heads/s/AFK-1/b"),
      loose: await tipOf(bare, "refs/heads/s/AFK-2/a"),
      at: await headCommitOf(bare),
    }));
    expect(forked + relayed).toBe(0);
    expect(result.head).toEqual({ ok: true, stdout: git(bare, "symbolic-ref", "--quiet", "HEAD"), stderr: "" });
    expect(result.packed.stdout).toBe(git(bare, "rev-parse", "--verify", "--quiet", "refs/heads/s/AFK-1/b"));
    expect(result.loose.stdout).toBe(git(bare, "rev-parse", "--verify", "--quiet", "refs/heads/s/AFK-2/a"));
    expect(result.at).toBe(git(bare, "rev-parse", "HEAD"));
  });

  it("ask git where the files say nothing: a branch that isn't there, or a reftable repo", async () => {
    const { bare } = bareWithBranches();
    const { result, relayed } = await startsOf("git", () => tipOf(bare, "refs/heads/s/AFK-9/none"));
    expect([result.ok, relayed]).toEqual([false, 1]);
    const table = repo("--ref-format=reftable");
    const sha = commit(table, "a.txt", "a\n");
    expect(await headOf(table, path.join(table, ".git"))).toEqual({ ok: true, stdout: "refs/heads/main", stderr: "" });
    expect((await tipOf(table, "refs/heads/main", path.join(table, ".git"))).stdout).toBe(sha);
    expect(await headCommitOf(path.join(table, ".git"))).toBeNull();
  });

  it("read a clone's HEAD, and a linked worktree's, as rev-parse HEAD does", async () => {
    const work = repo();
    commit(work, "a.txt", "1\n");
    const wt = path.join(scratch(), "wt");
    git(work, "worktree", "add", "-q", "--detach", wt);
    git(wt, "checkout", "-q", "-B", "afk-landing-1");
    commit(wt, "b.txt", "wt\n");
    git(work, "pack-refs", "--all");
    for (const checkout of [work, wt]) {
      const { result, forked, relayed } = await startsOf("git", () => headCommitIn(checkout));
      expect([result.stdout, forked + relayed]).toEqual([git(checkout, "rev-parse", "HEAD"), 0]);
      const dirs = await gitDirsOf(checkout);
      expect(dirs).toEqual({ gitDir: path.resolve(git(checkout, "rev-parse", "--absolute-git-dir")), commonDir: path.resolve(checkout, git(checkout, "rev-parse", "--git-common-dir")) });
      expect(path.join(dirs!.gitDir, "afk-stamped")).toBe(path.resolve(checkout, git(checkout, "rev-parse", "--git-path", "afk-stamped")));
    }
  });
});

describe("branchesUnder", () => {
  it("lists what for-each-ref lists, loose over packed and in its order, a lock left out, starting no git", async () => {
    const { bare } = bareWithBranches();
    const { result, forked, relayed } = await startsOf("git", () => branchesUnder(bare, "refs/heads/s/"));
    expect(forked + relayed).toBe(0);
    expect(result).toEqual({ ok: true, stdout: forEachRef(bare), stderr: "" });
    expect(result.stdout.split("\n")).toHaveLength(4);
  });

  it("lists nothing where there are no branches, as for-each-ref does", async () => {
    const bare = scratch();
    git(bare, "init", "-q", "--bare", "-b", "main");
    expect(await branchesUnder(bare, "refs/heads/s/")).toEqual({ ok: true, stdout: forEachRef(bare), stderr: "" });
  });

  it("asks git in a reftable repo, whose files say nothing", async () => {
    const table = repo("--ref-format=reftable");
    const sha = commit(table, "a.txt", "a\n");
    git(table, "update-ref", "refs/heads/s/AFK-1/a", sha);
    const { result, relayed } = await startsOf("git", () => branchesUnder(path.join(table, ".git"), "refs/heads/s/"));
    expect([result.stdout, relayed]).toEqual([`refs/heads/s/AFK-1/a ${sha}`, 1]);
  });
});

describe("heldGit and commitsIn", () => {
  it("keep an answer about full commits, and ask again one git couldn't give, so a commit that arrives later is read", async () => {
    const work = repo();
    const base = commit(work, "a.txt", "1\n");
    const ahead = scratch();
    git(ahead, "clone", "-q", work, ".");
    const head = commit(ahead, "a.txt", "2\n");
    const args = ["log", "--format=%s", `${base}..${head}`];
    const missing = await startsOf("git", () => heldGit(work, args, [base, head]));
    expect([missing.result.ok, missing.relayed]).toEqual([false, 1]);
    git(work, "fetch", "-q", ahead, "HEAD");
    const read = await startsOf("git", () => heldGit(work, args, [base, head]));
    expect([read.result, read.relayed]).toEqual([{ ok: true, stdout: "c", stderr: "" }, 1]);
    const again = await startsOf("git", () => heldGit(work, args, [base, head]));
    expect([again.result, again.relayed]).toEqual([read.result, 0]);
    // A ref is no full commit: asked every time.
    const byRef = await startsOf("git", async () => [await heldGit(work, ["rev-parse", "main"], ["main"]), await heldGit(work, ["rev-parse", "main"], ["main"])]);
    expect(byRef.relayed).toBe(2);
  });

  it("reads each commit's message as `log -1 --format=%B` prints it, less its last newline, with its parents", async () => {
    const work = repo();
    const base = commit(work, "a.txt", "1\n");
    git(work, "checkout", "-q", "-b", "side");
    const side = commit(work, "b.txt", "b\n", "Side\n\nWith a body\n\nAnd a trailer: x");
    git(work, "checkout", "-q", "main");
    commit(work, "a.txt", "2\n", "Main");
    git(work, ...AUTHOR, "merge", "-q", "--no-edit", side);
    const head = git(work, "rev-parse", "HEAD");
    const read = await commitsIn(work, base, head);
    expect(read!.map((c) => c.sha)).toEqual(git(work, "log", "--format=%H", `${base}..${head}`).split("\n"));
    for (const c of read!) {
      expect(`${c.message}\n`).toBe(execFileSync("git", ["log", "-1", "--format=%B", c.sha], { cwd: work, encoding: "utf8" }));
      expect(c.parents.join(" ")).toBe(git(work, "log", "-1", "--format=%P", c.sha));
    }
    expect(read!.filter((c) => c.parents.length > 1)).toHaveLength(1);
    expect(await commitsIn(work, base, "0".repeat(40))).toBeNull();
  });
});

describe("the asks kept for their confirming call", () => {
  it("keeps what an ask read until the bytes kept pass the bound, the least recently read dropped first", () => {
    const mib = 1024 * 1024;
    keepAsk("ask-a", "a", 6 * mib);
    keepAsk("ask-b", "b", 6 * mib);
    expect(keptAsk("ask-a")).toBe("a");
    keepAsk("ask-c", "c", 6 * mib);
    expect([keptAsk("ask-a"), keptAsk("ask-b"), keptAsk("ask-c")]).toEqual(["a", undefined, "c"]);
    keepAsk("ask-huge", "h", 17 * mib);
    expect(keptAsk("ask-huge")).toBeUndefined();
    expect(keptAsk("ask-c")).toBe("c");
  });
});
