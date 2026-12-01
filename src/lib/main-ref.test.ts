import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/** Which branch is a repo's main, read once (AFK-2617), and the Verify gate's change read from it, on real git. */

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { MAIN_UNREAD, keptMain, mainNameOf, mainRefOf } = await import("./main-ref");
const { changeOf } = await import("./verify-gate");
const { tool } = await import("./delivery/exec");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A bare repo whose main is `main`, with one commit on it and a branch one commit past it; the branch's head. */
function bare(main: string): { dir: string; tip: string; head: string } {
  const work = mkdtempSync(path.join(tmpdir(), "afk-main-ref-"));
  dirs.push(work);
  git(work, "init", "-q", "-b", main);
  writeFileSync(path.join(work, "a.txt"), "one\n");
  git(work, "add", "-A");
  git(work, ...AUTHOR, "commit", "-qm", "base");
  const tip = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-q", "-b", "s/AFK-1/change");
  writeFileSync(path.join(work, "a.txt"), "two\n");
  git(work, ...AUTHOR, "commit", "-qam", "Change a (AFK-1)");
  const head = git(work, "rev-parse", "HEAD");
  const dir = path.join(work, "remote.git");
  git(work, "clone", "-q", "--bare", work, dir);
  git(dir, "symbolic-ref", "HEAD", `refs/heads/${main}`);
  return { dir, tip, head };
}

describe("main's ref", () => {
  it("is the branch the bare repo's HEAD names, main or master", async () => {
    for (const main of ["main", "master"]) {
      const { dir } = bare(main);
      expect(await mainRefOf(dir)).toBe(`refs/heads/${main}`);
      expect(await mainNameOf(dir)).toBe(main);
    }
  });

  it("is null where HEAD names no branch, and the gate's change says why rather than guess", async () => {
    const { dir, tip, head } = bare("main");
    git(dir, "update-ref", "--no-deref", "HEAD", tip);
    expect(await mainRefOf(dir)).toBeNull();
    expect(await mainNameOf(dir)).toBeNull();
    expect(await changeOf(dir, head)).toBe(MAIN_UNREAD);
  });
});

describe("the git main's ref is read with (AFK-10022)", () => {
  it("is AFK_GIT where set, the stand-in tool(\"git\") names too", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-main-ref-git-"));
    dirs.push(dir);
    const stand = path.join(dir, "git");
    writeFileSync(stand, '#!/bin/sh\n[ "$*" = "symbolic-ref --quiet HEAD" ] && echo refs/heads/trunk\n');
    chmodSync(stand, 0o755);
    vi.stubEnv("AFK_GIT", stand);
    try {
      expect(tool("git")).toBe(stand);
      expect(await mainRefOf(dir)).toBe("refs/heads/trunk");
      expect(await mainNameOf(dir)).toBe("trunk");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("the Verify gate's change on a repo whose main is master", () => {
  it("leaves main where master's tip is, as it does on main, with the same patch-id", async () => {
    const onMaster = bare("master");
    const onMain = bare("main");
    const a = await changeOf(onMaster.dir, onMaster.head);
    const b = await changeOf(onMain.dir, onMain.head);
    expect(a).toMatchObject({ base: onMaster.tip });
    expect(b).toMatchObject({ base: onMain.tip });
    expect(typeof a === "object" && typeof b === "object" && a.patchId === b.patchId).toBe(true);
  });
});

describe("keptMain (AFK-9926)", () => {
  const sha = "a".repeat(40);
  it("is the branch HEAD names where the bare repo holds it, master as main", () => {
    expect(keptMain("refs/heads/main", sha)).toBe("refs/heads/main");
    expect(keptMain("refs/heads/master", sha)).toBe("refs/heads/master");
  });
  it("is null where HEAD names no branch, or one the bare repo doesn't hold", () => {
    expect(keptMain(null, sha)).toBeNull();
    expect(keptMain("refs/heads/main", null)).toBeNull();
    expect(keptMain("refs/tags/v1", sha)).toBeNull();
  });
});
