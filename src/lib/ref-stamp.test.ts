import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { FAILED_MS, keptByRefs, refStamp } from "./ref-stamp";
import { indexFor, refreshing } from "./repo-index";
import { unpushedByTodo } from "./activity";
import { commitsSinceArchPass, unpushedByRepo } from "./product-workspace";
import { countForks } from "./route-timings";
import { withRequestNote, type RequestNote } from "./request-note";
import type { Product } from "./domain/products";

/* AFK-2349: a look that finds no ref moved forks nothing. These run real git
   in a directory of their own, and count each look's forks as route timings
   do (`countForks`, AFK-2271): its own `processes`, and the `behind` of work
   it began and never awaited. Setup forks with `execFileSync`, which that
   channel never sees. */

const root = mkdtempSync(path.join(tmpdir(), "afk-ref-stamp-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
});
countForks();

let n = 0;
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString();
}

/** A clone of a bare origin with one pushed commit, so `@{u}` resolves. */
function checkout(): string {
  const origin = path.join(root, `origin-${++n}.git`);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { cwd: tmpdir() });
  const dir = path.join(root, `checkout-${n}`);
  execFileSync("git", ["clone", "-q", origin, dir], { cwd: tmpdir(), stdio: "pipe" });
  git(dir, "checkout", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "AFK-1: the first");
  git(dir, "push", "-q", "-u", "origin", "main");
  return dir;
}

function product(dir: string, over: Record<string, unknown> = {}): Product {
  return {
    id: `product-${++n}`,
    repos: [{ name: "app", cloned: true, localPath: dir, remoteUrl: null, autoPush: false, lastArchPassCommit: null, ...over }],
    archivedRepos: [],
  } as unknown as Product;
}

/** One look, as route timings count it: what it forked itself, and what it forked behind. */
async function look<T>(fn: () => Promise<T>): Promise<{ value: T; processes: number; behind: number }> {
  let behind = 0;
  const note: RequestNote = { statements: 0, bytes: null, behind: () => void behind++ };
  const value = await withRequestNote(note, fn);
  return { value, processes: note.processes ?? 0, behind };
}

/** A look at the index that waits for the refresh it began, and for the one reading its answer begins. */
async function lookAtIndex(p: Product) {
  return look(async () => {
    indexFor(p, ["AFK"]);
    await refreshing(p.id);
    const { index } = indexFor(p, ["AFK"]);
    await refreshing(p.id);
    return index;
  });
}

describe("refStamp (AFK-2349)", () => {
  it("stands while nothing moves, and moves with each input git reads", async () => {
    const dir = checkout();
    const first = await refStamp(dir);
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(await refStamp(dir)).toBe(first);

    const seen = new Set([first]);
    const moves: Array<[string, () => void]> = [
      ["a loose ref", () => git(dir, "commit", "-q", "--allow-empty", "-m", "next")],
      ["a new branch", () => git(dir, "branch", "side")],
      ["git pack-refs --all", () => git(dir, "pack-refs", "--all")],
      ["a commit on a packed ref", () => git(dir, "commit", "-q", "--allow-empty", "-m", "after the pack")],
      ["a branch switch", () => git(dir, "checkout", "-q", "side")],
      ["a detached HEAD", () => git(dir, "checkout", "-q", "--detach")],
      ["a detached commit", () => git(dir, "commit", "-q", "--allow-empty", "-m", "detached")],
      ["back on a branch", () => git(dir, "checkout", "-q", "main")],
      ["the upstream's config", () => git(dir, "config", "branch.main.merge", "refs/heads/side")],
      ["a linked worktree", () => git(dir, "worktree", "add", "-q", "--detach", path.join(root, `tree-${++n}`))],
    ];
    for (const [what, move] of moves) {
      move();
      const stamp = await refStamp(dir);
      expect(seen.has(stamp), what).toBe(false);
      seen.add(stamp);
    }
  });

  it("moves with a commit in a linked worktree, read from the worktree or from the checkout", async () => {
    const dir = checkout();
    const tree = path.join(root, `worktree-${++n}`);
    git(dir, "worktree", "add", "-q", "--detach", tree);
    const [fromTree, fromCheckout] = [await refStamp(tree), await refStamp(dir)];
    expect(fromTree).toMatch(/^[0-9a-f]{40}$/);
    git(tree, "commit", "-q", "--allow-empty", "-m", "detached in the worktree");
    expect(await refStamp(tree)).not.toBe(fromTree);
    // `git log --all` in the checkout walks the worktree's HEAD too.
    expect(await refStamp(dir)).not.toBe(fromCheckout);
  });

  it("is null where there is no git directory, so the caller asks git", async () => {
    expect(await refStamp(path.join(root, "nowhere"))).toBeNull();
  });
});

describe("keptByRefs (AFK-2349)", () => {
  it("reads once while no ref moves, again for another key, and again once a ref moves", async () => {
    const dir = checkout();
    let reads = 0;
    const read = async () => ++reads;
    expect(await keptByRefs("test", dir, "k", read)).toBe(1);
    expect(await keptByRefs("test", dir, "k", read)).toBe(1);
    expect(await keptByRefs("test", dir, "other key", read)).toBe(2);
    git(dir, "commit", "-q", "--allow-empty", "-m", "moved");
    expect(await keptByRefs("test", dir, "other key", read)).toBe(3);
  });

  it("keys the answer by the stamp read before the read, so a ref moved during it is read again", async () => {
    const dir = checkout();
    let reads = 0;
    expect(await keptByRefs("during", dir, "k", async () => {
      git(dir, "commit", "-q", "--allow-empty", "-m", "moved while git read");
      return ++reads;
    })).toBe(1);
    expect(await keptByRefs("during", dir, "k", async () => ++reads)).toBe(2);
    expect(await keptByRefs("during", dir, "k", async () => ++reads)).toBe(2);
  });

  it("shares one read between looks that arrive together", async () => {
    const dir = checkout();
    let reads = 0;
    const both = await Promise.all([
      keptByRefs("together", dir, "k", async () => ++reads),
      keptByRefs("together", dir, "k", async () => ++reads),
    ]);
    expect([...both, reads]).toEqual([1, 1, 1]);
  });

  it("answers a read that threw as it threw for a minute, then asks again", async () => {
    const dir = checkout();
    const t0 = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
    let reads = 0;
    const failing = async () => {
      reads++;
      throw new Error("git never answered");
    };
    await expect(keptByRefs("throws", dir, "k", failing)).rejects.toThrow();
    clock.mockReturnValue(t0 + FAILED_MS - 1);
    await expect(keptByRefs("throws", dir, "k", failing)).rejects.toThrow();
    expect(reads).toBe(1);
    clock.mockReturnValue(t0 + FAILED_MS);
    expect(await keptByRefs("throws", dir, "k", async () => "asked again")).toBe("asked again");
  });
});

describe("a second look forks nothing (AFK-2349, done-when 1)", () => {
  it("indexFor: the look after a settled refresh forks nothing, and a commit made since is read behind the next", async () => {
    const dir = checkout();
    const p = product(dir);
    const first = await lookAtIndex(p);
    expect(first.value.commits.get("AFK-1")).toHaveLength(1);
    // The scan is the look's `behind`, never its own processes.
    expect(first.processes).toBe(0);
    expect(first.behind).toBe(1);

    expect(await lookAtIndex(p)).toMatchObject({ processes: 0, behind: 0 });

    git(dir, "commit", "-q", "--allow-empty", "-m", "AFK-2: landed meanwhile");
    const moved = await lookAtIndex(p);
    expect(moved).toMatchObject({ processes: 0, behind: 1 });
    expect(moved.value.commits.get("AFK-2")?.map((c) => c.subject)).toEqual(["AFK-2: landed meanwhile"]);
    expect(await lookAtIndex(p)).toMatchObject({ processes: 0, behind: 0 });
  });

  it("unpushedByTodo, as Activity asks it: the second look forks nothing, and an unpushed commit since is counted", async () => {
    const dir = checkout();
    const p = product(dir);
    await lookAtIndex(p);
    const ask = () => look(() => unpushedByTodo(p, ["AFK-1"], ["AFK"]));
    expect(await ask()).toEqual({ value: { "AFK-1": { count: 0, repos: [] } }, processes: 1, behind: 0 });
    expect(await ask()).toEqual({ value: { "AFK-1": { count: 0, repos: [] } }, processes: 0, behind: 0 });

    git(dir, "commit", "-q", "--allow-empty", "-m", "AFK-1: not pushed yet");
    await lookAtIndex(p);
    expect(await ask()).toEqual({ value: { "AFK-1": { count: 1, repos: ["app"] } }, processes: 1, behind: 0 });
    expect((await ask()).processes).toBe(0);
  });

  it("a product's GET counts: the second look forks nothing, and a commit since moves both", async () => {
    const dir = checkout();
    const head = git(dir, "rev-parse", "HEAD").trim();
    const p = product(dir, { lastArchPassCommit: head });
    const ask = () => look(async () => [await commitsSinceArchPass(p), await unpushedByRepo(p)] as const);
    expect(await ask()).toEqual({ value: [0, { app: 0 }], processes: 2, behind: 0 });
    expect(await ask()).toEqual({ value: [0, { app: 0 }], processes: 0, behind: 0 });
    git(dir, "commit", "-q", "--allow-empty", "-m", "since the pass");
    expect(await ask()).toEqual({ value: [1, { app: 1 }], processes: 2, behind: 0 });
  });

  it("keeps git's refusal with the stamp: no upstream is asked once", async () => {
    const dir = checkout();
    git(dir, "branch", "-q", "--unset-upstream");
    const p = product(dir);
    expect(await look(() => unpushedByRepo(p))).toEqual({ value: { app: null }, processes: 1, behind: 0 });
    expect(await look(() => unpushedByRepo(p))).toEqual({ value: { app: null }, processes: 0, behind: 0 });
  });
});

describe("a failed ask stands a minute (AFK-2349)", () => {
  /** A PATH with git that refuses `log`, and no `gh`, as on a hub. */
  function brokenPath(): string {
    const bin = path.join(root, `bin-${++n}`);
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { cwd: tmpdir() }).toString().trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = log ]; then exit 1; fi\nexec "${real}" "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    symlinkSync(execFileSync("sh", ["-c", "command -v sh"], { cwd: tmpdir() }).toString().trim(), path.join(bin, "sh"));
    return bin;
  }

  it("a scan that threw and a missing gh are asked again after the minute and not before, their gaps shown between", async () => {
    const dir = checkout();
    const p = product(dir, { remoteUrl: "https://github.com/example/app.git" });
    const t0 = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
    vi.stubEnv("PATH", brokenPath());
    try {
      const first = await lookAtIndex(p);
      // git log refused, gh never spawned: two forks behind the look.
      expect(first).toMatchObject({ processes: 0, behind: 2 });
      const gaps = first.value.gaps.map((gap) => gap.why).sort();
      expect(gaps).toEqual(["forge_unavailable", "scan_failed"]);

      clock.mockReturnValue(t0 + FAILED_MS - 1);
      const between = await lookAtIndex(p);
      expect(between).toMatchObject({ processes: 0, behind: 0 });
      expect(between.value.gaps.map((gap) => gap.why).sort()).toEqual(gaps);

      clock.mockReturnValue(t0 + FAILED_MS);
      vi.unstubAllEnvs();
      const after = await lookAtIndex(p);
      // git log answers now, and gh is asked again, wherever it is.
      expect(after.behind).toBe(2);
      expect(after.value.commits.get("AFK-1")).toHaveLength(1);
      expect(after.value.gaps.map((gap) => gap.why)).not.toContain("scan_failed");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
