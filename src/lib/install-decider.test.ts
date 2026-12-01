import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { holdsCommit, onAfkMain, readAfkMain, type AfkMain, type RepoCopy } from "./install-decider";

/*
 * AFK-11130. Whether an install wait's commit is on afk's main, read in git
 * alone: a checkout whose main is 1,200 commits, written by one fast-import
 * so two of them share a four-digit prefix, a pushed s/ branch off it, and
 * the bare copy cloned from it; and another repo's commit. Everything is
 * made under tmpdir(), and the suite's own checkout is never read.
 */
const root = mkdtempSync(path.join(tmpdir(), "afk-install-decider-"));
const git = (cwd: string, args: string[], input?: string) =>
  execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

/** One fast-import stream: `count` commits on main, each changing one file, and a branch of one commit off main's tip. */
function history(count: number, branch: string | null, at: number): string {
  const lines: string[] = [];
  for (let i = 1; i <= count; i++) {
    const body = `${i}\n`;
    lines.push("commit refs/heads/main", `mark :${i}`, `committer a <a@b> ${at + i} +0000`, `data ${`c${i}`.length}`, `c${i}`);
    if (i > 1) lines.push(`from :${i - 1}`);
    lines.push("M 644 inline f", `data ${body.length}`, body);
  }
  if (branch) lines.push(`commit refs/heads/${branch}`, `committer a <a@b> ${1_800_000_000} +0000`, "data 6", "pushed", `from :${count}`, "M 644 inline g", "data 2", "g", "");
  return `${lines.join("\n")}\n`;
}

function repo(name: string, count: number, branch: string | null, at: number): string {
  const dir = path.join(root, name);
  git(root, ["init", "-q", "-b", "main", dir]);
  git(dir, ["fast-import", "--quiet"], history(count, branch, at));
  return dir;
}

let copy: RepoCopy;
let main: AfkMain;
let shas: string[];
let branchHead: string;
let other: string;
let shared: string;

beforeAll(async () => {
  const checkout = repo("afk", 1200, "s/AFK-1/pushed", 1_700_000_000);
  const bare = path.join(root, "afk.git");
  git(root, ["clone", "-q", "--bare", checkout, bare]);
  copy = { bare, checkout };
  shas = git(checkout, ["rev-list", "main"]).split("\n");
  branchHead = git(checkout, ["rev-parse", "s/AFK-1/pushed"]);
  other = git(repo("other", 1, null, 1_600_000_000), ["rev-parse", "main"]);
  const byPrefix = new Map<string, number>();
  for (const sha of shas) byPrefix.set(sha.slice(0, 4), (byPrefix.get(sha.slice(0, 4)) ?? 0) + 1);
  shared = [...byPrefix].find(([, n]) => n > 1)![0];
  main = (await readAfkMain(copy))!;
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("whether an install wait's commit is on afk's main (AFK-11130)", () => {
  it("reads main once, at the commit the checkout's main names", () => {
    expect(main).toEqual({ bare: copy.bare, tip: shas[0] });
  });

  it("finds a commit of main by its full sha or a short one, giving the full sha", async () => {
    expect(await onAfkMain(main, shas[600])).toEqual({ on: true, sha: shas[600] });
    expect(await onAfkMain(main, shas[600].slice(0, 9).toUpperCase())).toEqual({ on: true, sha: shas[600] });
  });

  it("says a pushed s/ head is off main though it resolves, since the lander lands it under another sha", async () => {
    expect(await onAfkMain(main, branchHead)).toEqual({ on: false, resolved: true });
  });

  it("says a release build's id and another repo's commit are off main, resolving as nothing", async () => {
    expect(await onAfkMain(main, "cffafb18")).toEqual({ on: false, resolved: false });
    expect(await onAfkMain(main, other.slice(0, 8))).toEqual({ on: false, resolved: false });
  });

  it("finds a commit landed on the checkout's main after the bare copy was made, bringing the bare copy up first", async () => {
    const at = path.join(root, "landed");
    cpSync(copy.checkout, path.join(at, "afk"), { recursive: true });
    cpSync(copy.bare, path.join(at, "afk.git"), { recursive: true });
    const lagging = { bare: path.join(at, "afk.git"), checkout: path.join(at, "afk") };
    writeFileSync(path.join(lagging.checkout, "f"), "landed\n");
    git(lagging.checkout, ["commit", "-q", "-am", "landed"]);
    const landed = git(lagging.checkout, ["rev-parse", "HEAD"]);
    // The bare copy as it stands lacks it: a decider that read it unprepared would say no.
    expect(() => git(lagging.bare, ["cat-file", "-e", `${landed}^{commit}`])).toThrow();
    const read = (await readAfkMain(lagging))!;
    expect(read.tip).toBe(landed);
    expect(await onAfkMain(read, landed.slice(0, 7))).toEqual({ on: true, sha: landed });
  });

  it("can't say for a short sha two commits of main share", async () => {
    expect(shared).toMatch(/^[0-9a-f]{4}$/);
    expect(await onAfkMain(main, shared)).toBeNull();
  });

  it("can't say past its bound, which the reader passes in", async () => {
    // A git that answers after two seconds, against a bound of a fifth of one.
    const slow = path.join(root, "slow-git");
    writeFileSync(slow, "#!/bin/sh\nsleep 2\nexec git \"$@\"\n", { mode: 0o755 });
    const saved = process.env.AFK_GIT;
    process.env.AFK_GIT = slow;
    try {
      expect(await onAfkMain(main, shas[1], 200)).toBeNull();
      expect(await holdsCommit(copy, shas[1], 200)).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.AFK_GIT;
      else process.env.AFK_GIT = saved;
    }
  });

  /* The landing of AFK-11130's first head failed on nine uncaught EPIPEs: a
     git that exits before reading its stdin closed the pipe the read then
     wrote to. A git that exits at once forces it, many calls at a time. */
  it("survives a git that exits without reading its input, as an answer and never a throw", async () => {
    const quick = path.join(root, "quick-git");
    writeFileSync(
      quick,
      `#!/bin/sh\ncase "$1 $2" in\n  "rev-parse --disambiguate="*) echo ${shas[1]}; echo ${shas[2]}; exit 0 ;;\n  "cat-file "*) exit 0 ;;\nesac\nexit 1\n`,
      { mode: 0o755 },
    );
    const thrown: unknown[] = [];
    const caught = (e: unknown) => thrown.push(e);
    process.on("uncaughtException", caught);
    const saved = process.env.AFK_GIT;
    process.env.AFK_GIT = quick;
    try {
      const calls = Array.from({ length: 300 }, (_, i) => (i % 2 ? holdsCommit(copy, shas[3]) : onAfkMain(main, "abcd")));
      const answers = await Promise.all(calls);
      expect(new Set(answers.map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify(false), JSON.stringify({ on: false, resolved: false })]));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(thrown).toEqual([]);
    } finally {
      process.off("uncaughtException", caught);
      if (saved === undefined) delete process.env.AFK_GIT;
      else process.env.AFK_GIT = saved;
    }
  });

  it("reads no main where the copy can't be prepared or its main doesn't resolve", async () => {
    const file = path.join(root, "a-file");
    writeFileSync(file, "");
    expect(await readAfkMain({ bare: path.join(file, "afk.git"), checkout: copy.checkout })).toBeNull();
    expect(await readAfkMain({ bare: path.join(root, "fresh.git"), checkout: path.join(root, "no-checkout") })).toBeNull();
  });

  it("tells a commit a copy holds from one it doesn't, as afk-deploy's is read", async () => {
    expect(await holdsCommit(copy, shas[3].slice(0, 8))).toBe(true);
    expect(await holdsCommit(copy, other)).toBe(false);
  });
});
