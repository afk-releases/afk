import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What a full commit declares in `.afk/journeys.yaml` is kept for good
 * (AFK-10005), so a read git never answered (a spawn error, a kill, a
 * timeout) is never kept as a commit that declares nothing: the delivery
 * gates read it as unread, which holds them, and the next read asks again.
 * On real git, through an `AFK_GIT` stand-in that holds the first `show`
 * past the read's deadline.
 */
const home = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const dir = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-declarations-"));
  process.env.AFK_HOME = dir;
  return dir;
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { declarationsAt } = await import("./journey-changes");

afterEach(() => {
  delete process.env.AFK_GIT;
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("what a full commit declares, kept", () => {
  it("never keeps a read git didn't answer as declaring nothing, and reads the file next time", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "afk-declarations-repo-"));
    git(dir, "init", "-q", "-b", "main");
    mkdirSync(path.join(dir, ".afk"));
    writeFileSync(path.join(dir, ".afk/journeys.yaml"), "journeys:\n  AFK-1:\n    test: { file: e2e/pay.spec.ts, name: a guest pays }\n    fast: e2e\n    slow: sh e2e/pay.sh\n    surfaces: [{ kind: browser, name: Desk }]\n");
    git(dir, "add", "-A");
    git(dir, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "one");
    const sha = git(dir, "rev-parse", "HEAD");
    // The first show sleeps past the read's 500 ms deadline, so git is killed and never answers it.
    const once = path.join(home, "slow-once");
    const standIn = path.join(home, "git.sh");
    writeFileSync(standIn, `#!/bin/sh\nif [ "$1" = show ] && [ ! -e '${once}' ]; then touch '${once}'; sleep 3; fi\nexec git "$@"\n`, { mode: 0o755 });
    process.env.AFK_GIT = standIn;
    const unanswered = await declarationsAt(dir, sha, 500);
    expect(unanswered).toEqual({ state: "unread", why: `${sha.slice(0, 7)} couldn't be read: git gave no answer` });
    expect((await declarationsAt(dir, sha)).state).toBe("read");
  });
});
