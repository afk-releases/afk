import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { judgeMerge } from "./judge";

/**
 * The judge's queue path (AFK-10417, AFK-10417's Verify, F4), on both sides:
 * a merge whose parent lies past the checked base is afk's checked landing
 * only where every commit between is one a checked landing recorded and the
 * merged tree is the checked head replayed onto that parent. Plain git in a
 * scratch repo, so each side is made exactly.
 */

const dir = mkdtempSync(path.join(tmpdir(), "afk-judge-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@fixture.example", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@fixture.example" };
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...ENV } }).trim();

/** One block a file holds twice, so a line added after either `d` makes the same diff but for its line numbers. */
const BLOCK = "a\nb\nc\nd\ne\nf\ng\n";
const SEP = "1\n2\n3\n4\n5\n6\n7\n8\n";
const twice = (first: string, second: string) => `${first}${SEP}${second}`;
const withNew = BLOCK.replace("d\n", "d\nNEW\n");

/** Commit `files` onto `parent` (the work tree checked out there), returning the new commit. */
function commitOn(parent: string, files: Record<string, string>, message: string): string {
  git("checkout", "-q", "--detach", parent);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

git("init", "-q", "-b", "main");
writeFileSync(path.join(dir, "f.txt"), twice(BLOCK, BLOCK));
git("add", "-A");
git("commit", "-q", "-m", "The main afk's gates ran on");
const base = git("rev-parse", "HEAD");
// The repo's earlier checked landing, recorded: one commit onto the base.
const landed = commitOn(base, { "landed.txt": "landed\n" }, "An earlier checked landing");
// The change afk checked on the base: a line after the first block's d.
const checked = commitOn(base, { "f.txt": twice(withNew, BLOCK) }, "Add NEW (AFK-1)");

describe("a queue merge whose parent lies past the checked base (AFK-10417)", () => {
  it("is checked where only a recorded landing sits between and the tree is the checked head replayed onto it", async () => {
    const merged = commitOn(landed, { "f.txt": twice(withNew, BLOCK) }, "Add NEW (AFK-1)");
    expect(await judgeMerge(dir, merged, [checked], base, new Set([landed]))).toEqual({ checked: true, commits: [merged], parent: landed });
  });

  it("is unchecked where a commit no checked landing recorded sits between, such as a person's pull request the queue merged ahead", async () => {
    const theirs = commitOn(landed, { "theirs.txt": "a person's\n" }, "A person's pull request");
    const merged = commitOn(theirs, { "f.txt": twice(withNew, BLOCK) }, "Add NEW (AFK-1)");
    expect(await judgeMerge(dir, merged, [checked], base, new Set([landed]))).toMatchObject({
      checked: false,
      parent: theirs,
      cause: { kind: "moved" },
      why: expect.stringMatching(/^the merge went onto .*, not onto .*, the main afk's gates last ran on$/),
    });
  });

  it("is unchecked where the tree isn't the checked head replayed onto the parent, though each commit's patch-id matches", async () => {
    // The same line after the second block's d: git patch-id ignores line numbers, so only the tree tells them apart.
    const elsewhere = commitOn(landed, { "f.txt": twice(BLOCK, withNew) }, "Add NEW (AFK-1)");
    const [theirs, ours] = [elsewhere, checked].map((c) => execFileSync("git", ["patch-id", "--verbatim"], { cwd: dir, input: git("show", "--format=", c), encoding: "utf8" }).split(" ")[0]);
    expect(theirs).toBe(ours);
    expect(await judgeMerge(dir, elsewhere, [checked], base, new Set([landed]))).toMatchObject({
      checked: false,
      parent: landed,
      why: expect.stringMatching(/isn't the tree afk checked/),
    });
  });

  it("is unchecked past the base where nothing is recorded", async () => {
    const merged = commitOn(landed, { "f.txt": twice(withNew, BLOCK) }, "Add NEW (AFK-1)");
    expect(await judgeMerge(dir, merged, [checked], base)).toMatchObject({ checked: false, parent: landed });
  });
});
