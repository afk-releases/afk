import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, rmSync, statSync, readFileSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { refusedPushes } from "./close-on-main";
import { MOST_BLOB_BYTES, PRE_RECEIVE_HOOK, pushEnv, pushPrefix, putHook, writePushHook } from "./push-hook";

const scratch = mkdtempSync(path.join(tmpdir(), "afk-push-hook-"));
// Retried, should a detached git maintenance still be writing in it (AFK-14449).
afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

// Every git this file starts writes its trace2 events here, so the push tests
// can read that none of them left a maintenance run behind (AFK-14449).
const events = path.join(scratch, "trace2.events");
const traced = { ...process.env, GIT_TRACE2_EVENT: events };

// A commit starts `git maintenance run --auto --detach`, which outlives it,
// so the work repos' commits run with it off.
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", "-c", "maintenance.auto=false", ...args], {
    cwd,
    encoding: "utf8",
    env: traced,
  }).trim();
}

// A bare repo a test pushes into, with receive-pack's maintenance run off in
// its own config, since a local push takes no -c or GIT_CONFIG_* to it.
function pushedInto(bare: string) {
  execFileSync("git", ["init", "-q", "--bare", bare], { cwd: scratch });
  execFileSync("git", ["config", "transfer.unpackLimit", "1"], { cwd: bare });
  execFileSync("git", ["config", "maintenance.auto", "false"], { cwd: bare });
}

// The argv of each git child started since the trace began that runs maintenance.
const maintenanceRuns = () =>
  readFileSync(events, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
    .filter((e) => e.event === "child_start" && e.argv?.includes("maintenance"))
    .map((e) => e.argv!.join(" "));

describe("the pre-receive hook", () => {
  const z = "0".repeat(40);
  // A bare repo holding one commit no ref names yet, as a push's is while the hook runs.
  const repo = path.join(scratch, "hooked.git");
  execFileSync("git", ["init", "-q", "--bare", repo], { cwd: scratch });
  const tree = execFileSync("git", ["mktree"], { cwd: repo, input: "", encoding: "utf8" }).trim();
  const commit = git(repo, "commit-tree", tree, "-m", "pushed");
  const run = (prefix: string | undefined, refs: string[]) =>
    spawnSync("sh", ["-c", PRE_RECEIVE_HOOK], {
      input: refs.map((r) => `${z} ${commit} ${r}\n`).join(""),
      env: { PATH: process.env.PATH, ...(prefix === undefined ? {} : { AFK_PUSH_PREFIX: prefix }) } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      cwd: repo,
    });

  it("lets a branch under the session's namespace through", () => {
    expect(run(pushPrefix("AFK-650"), ["refs/heads/s/AFK-650/work"]).status).toBe(0);
  });
  it("refuses main, another session's namespace and the bare prefix", () => {
    for (const ref of ["refs/heads/main", "refs/heads/s/AFK-651/work", "refs/heads/s/AFK-650/", "refs/tags/v1"]) {
      const r = run(pushPrefix("AFK-650"), [ref]);
      expect(r.status, ref).toBe(1);
      expect(r.stderr).toContain("not yours to push");
    }
  });
  it("refuses one bad ref among good ones", () => {
    expect(run(pushPrefix("AFK-650"), ["refs/heads/s/AFK-650/a", "refs/heads/main"]).status).toBe(1);
  });
  it("notes each refused commit under the namespace that pushed it, and no deletion (AFK-1557)", async () => {
    const dir = mkdtempSync(path.join(scratch, "refused-"));
    const r = spawnSync("sh", ["-c", PRE_RECEIVE_HOOK], {
      input: `${z} ${"1".repeat(40)} refs/heads/main\n${"2".repeat(40)} ${z} refs/heads/release\n`,
      env: { PATH: process.env.PATH, AFK_PUSH_PREFIX: pushPrefix("AFK-650"), GIT_DIR: dir } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      cwd: dir,
    });
    expect(r.status).toBe(1);
    expect(await refusedPushes(dir, pushPrefix("AFK-650"))).toEqual([{ at: expect.any(Date), ref: "refs/heads/main", sha: "1".repeat(40) }]);
    expect(await refusedPushes(dir, pushPrefix("AFK-651"))).toEqual([]);
  });
  it("holds a namespace to its own ref: AFK-1's never matches AFK-10's (AFK-2257)", () => {
    expect(pushPrefix("AFK-1")).toBe("refs/heads/s/AFK-1/");
    expect(run(pushPrefix("AFK-1"), ["refs/heads/s/AFK-10/work"]).status).toBe(1);
    expect(run(pushPrefix("AFK-1"), ["refs/heads/s/AFK-1/work"]).status).toBe(0);
  });
  it("refuses a deletion outside the namespace", () => {
    const r = spawnSync("sh", ["-c", PRE_RECEIVE_HOOK], {
      input: `${"1".repeat(40)} ${z} refs/heads/main\n`,
      env: { PATH: process.env.PATH, AFK_PUSH_PREFIX: pushPrefix("AFK-650") } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      cwd: scratch,
    });
    expect(r.status).toBe(1);
  });
  it("refuses everything with no namespace named", () => {
    expect(run(undefined, ["refs/heads/s/AFK-650/a"]).status).toBe(1);
    expect(run("", ["refs/heads/s/AFK-650/a"]).status).toBe(1);
  });
  it("refuses a push it can't read, rather than let it through unread (AFK-4453)", () => {
    const r = spawnSync("sh", ["-c", PRE_RECEIVE_HOOK], {
      input: `${z} ${"1".repeat(40)} refs/heads/s/AFK-650/a\n`,
      env: { PATH: process.env.PATH, AFK_PUSH_PREFIX: pushPrefix("AFK-650") } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      cwd: repo,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("couldn't read what this push adds");
  });
  it("lets its namespace delete a branch, with nothing to read", () => {
    const r = spawnSync("sh", ["-c", PRE_RECEIVE_HOOK], {
      input: `${commit} ${z} refs/heads/s/AFK-650/a\n`,
      env: { PATH: process.env.PATH, AFK_PUSH_PREFIX: pushPrefix("AFK-650") } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      cwd: repo,
    });
    expect(r.status).toBe(0);
  });
});

describe("pushes the cap lets through (AFK-4453)", () => {
  it("lets a normal push, a new branch, a force-push, an unrelated history and a delete through", async () => {
    const bare = path.join(scratch, "ordinary.git");
    pushedInto(bare);
    await writePushHook(bare);
    const work = path.join(scratch, "ordinary");
    execFileSync("git", ["init", "-q", "-b", "main", work], { cwd: scratch });
    const env = { ...traced, AFK_PUSH_PREFIX: pushPrefix("AFK-650") };
    const push = (...args: string[]) => spawnSync("git", ["push", "-q", ...args], { cwd: work, env, encoding: "utf8" });
    const ok = (r: ReturnType<typeof push>) => expect(r.status, r.stderr).toBe(0);
    // One small file, so a blob under the cap goes through the hook's read;
    // after it, empty commits, so each step spawns one git rather than an add
    // and a commit (AFK-5872): a push still carries a new commit.
    writeFileSync(path.join(work, "a"), "a\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "a");
    ok(push(bare, "HEAD:refs/heads/s/AFK-650/a"));
    git(work, "commit", "-q", "--allow-empty", "-m", "b");
    ok(push(bare, "HEAD:refs/heads/s/AFK-650/a"));
    // A new branch at a commit the repo already has, as one cut from main is.
    ok(push(bare, "HEAD~1:refs/heads/s/AFK-650/from-main"));
    git(work, "commit", "-q", "--amend", "--allow-empty", "-m", "b, reworded");
    ok(push(bare, "--force", "HEAD:refs/heads/s/AFK-650/a"));
    git(work, "checkout", "-q", "--orphan", "other");
    git(work, "commit", "-q", "--allow-empty", "-m", "no history in common");
    ok(push(bare, "HEAD:refs/heads/s/AFK-650/other"));
    ok(push(bare, ":refs/heads/s/AFK-650/a"));
    expect(spawnSync("git", ["rev-parse", "--verify", "-q", "s/AFK-650/a"], { cwd: bare }).status).not.toBe(0);
    // Neither the commits nor the receive-pack behind each push left a
    // maintenance run writing in scratch after they returned (AFK-14449).
    expect(maintenanceRuns()).toEqual([]);
    // Sized for a throttled check pod, where 15 s ran out (AFK-5872): with each
    // git spawn held 0.9 s, the least that fails main's 15 s every run, slowest 14.9 s.
  }, 60_000);
});

describe("a push that adds a file over MOST_BLOB_BYTES (AFK-4453)", () => {
  it("is refused, naming the file and its size, and leaves nothing of it in the repo", async () => {
    expect(MOST_BLOB_BYTES).toBe(100 * 1024 * 1024);
    const bare = path.join(scratch, "capped.git");
    pushedInto(bare);
    await writePushHook(bare);
    const work = path.join(scratch, "capped");
    execFileSync("git", ["init", "-q", "-b", "main", work], { cwd: scratch });
    writeFileSync(path.join(work, "small"), "small\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "small");
    const env = { ...traced, AFK_PUSH_PREFIX: pushPrefix("AFK-650") };
    const push = () => spawnSync("git", ["push", "-q", bare, "HEAD:refs/heads/s/AFK-650/work"], { cwd: work, env, encoding: "utf8" });
    expect(push().status).toBe(0);
    const before = readdirSync(path.join(bare, "objects", "pack")).sort();

    // One file at the cap, which goes, and one a byte over it, as a crashed process's core in a clone.
    writeFileSync(path.join(work, "at-cap"), Buffer.alloc(MOST_BLOB_BYTES));
    writeFileSync(path.join(work, "core"), Buffer.alloc(MOST_BLOB_BYTES + 1, 1));
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "crashed");
    const blob = git(work, "rev-parse", "HEAD:core");
    const r = push();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`afk: core is ${MOST_BLOB_BYTES + 1} bytes, over the 100 MiB`);
    expect(r.stderr).toContain("git rm --cached 'core'");
    expect(r.stderr).not.toContain("at-cap is");

    expect(spawnSync("git", ["cat-file", "-e", blob], { cwd: bare }).status).not.toBe(0);
    expect(readdirSync(path.join(bare, "objects", "pack")).sort()).toEqual(before);
    expect(readdirSync(path.join(bare, "objects")).filter((d) => d.startsWith("tmp_objdir") || d.startsWith("incoming"))).toEqual([]);
    expect(git(bare, "rev-parse", "s/AFK-650/work")).toBe(git(work, "rev-parse", "HEAD~1"));

    // Amended out, the same branch goes.
    git(work, "rm", "-q", "--cached", "core");
    git(work, "commit", "-q", "--amend", "-m", "crashed, without its core");
    expect(push().status).toBe(0);
    expect(spawnSync("git", ["cat-file", "-e", blob], { cwd: bare }).status).not.toBe(0);
    expect(maintenanceRuns()).toEqual([]);
    // With each git spawn held 0.9 s, as the push test above, slowest 19.9 s (AFK-5872).
  }, 60_000);
});

describe("writePushHook", () => {
  it("writes the hook executable, over whatever was there", async () => {
    const bare = mkdtempSync(path.join(scratch, "bare-"));
    mkdirSync(path.join(bare, "hooks"));
    await writePushHook(bare);
    await writePushHook(bare);
    const file = path.join(bare, "hooks", "pre-receive");
    expect(readFileSync(file, "utf8")).toBe(PRE_RECEIVE_HOOK);
    expect(statSync(file).mode & 0o7777).toBe(0o755);
  });
});

describe("putHook (AFK-6447)", () => {
  const made = () => {
    const bare = mkdtempSync(path.join(scratch, "put-"));
    mkdirSync(path.join(bare, "hooks"));
    return { bare, file: path.join(bare, "hooks", "pre-receive") };
  };
  // An old time, so a write in place would show as a new mtime whatever the clock's grain.
  const aged = (file: string) => utimesSync(file, 1_000_000, 1_000_000);

  it("writes nothing where the hook already holds its text at its mode", async () => {
    const { bare, file } = made();
    expect(await putHook(bare, "pre-receive", PRE_RECEIVE_HOOK)).toBe(true);
    aged(file);
    const before = statSync(file);
    expect(await putHook(bare, "pre-receive", PRE_RECEIVE_HOOK)).toBe(false);
    await writePushHook(bare);
    const after = statSync(file);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(readdirSync(path.join(bare, "hooks"))).toEqual(["pre-receive"]);
  });

  it("replaces an edited hook by rename, never in place", async () => {
    const { bare, file } = made();
    await writePushHook(bare);
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    const edited = statSync(file).ino;
    expect(await putHook(bare, "pre-receive", PRE_RECEIVE_HOOK)).toBe(true);
    expect(statSync(file).ino).not.toBe(edited);
    expect(readFileSync(file, "utf8")).toBe(PRE_RECEIVE_HOOK);
    expect(readdirSync(path.join(bare, "hooks"))).toEqual(["pre-receive"]);
  });

  it("puts back a hook whose text holds but whose mode or kind doesn't", async () => {
    const { bare, file } = made();
    await writePushHook(bare);
    // Not executable, git skips it, and the push passes unchecked.
    chmodSync(file, 0o644);
    expect(await putHook(bare, "pre-receive", PRE_RECEIVE_HOOK)).toBe(true);
    expect(statSync(file).mode & 0o7777).toBe(0o755);
    chmodSync(file, 0o777);
    expect(await putHook(bare, "pre-receive", PRE_RECEIVE_HOOK)).toBe(true);
    expect(statSync(file).mode & 0o7777).toBe(0o755);
    // A symlink to a file holding the text is replaced by the file itself.
    const elsewhere = path.join(bare, "elsewhere");
    writeFileSync(elsewhere, PRE_RECEIVE_HOOK, { mode: 0o755 });
    rmSync(file);
    symlinkSync(elsewhere, file);
    expect(await putHook(bare, "pre-receive", PRE_RECEIVE_HOOK)).toBe(true);
    expect(lstatSync(file).isFile()).toBe(true);
  });

  it("leaves no temporary file where the rename fails", async () => {
    const { bare, file } = made();
    // A directory at the hook's path: the rename over it throws.
    mkdirSync(path.join(file, "sub"), { recursive: true });
    await expect(putHook(bare, "pre-receive", PRE_RECEIVE_HOOK)).rejects.toThrow();
    expect(readdirSync(path.join(bare, "hooks"))).toEqual(["pre-receive"]);
  });
});

describe("pushEnv", () => {
  it("names the pusher and the namespace, and nothing else", () => {
    expect(pushEnv({ prefix: pushPrefix("AFK-650"), user: "session:s1" })).toEqual({
      REMOTE_USER: "session:s1",
      AFK_PUSH_PREFIX: "refs/heads/s/AFK-650/",
    });
  });
});
