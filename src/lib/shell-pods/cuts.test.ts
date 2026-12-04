import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CUT_NICE, cutDeps, cutDue, cutOf, cutTried, noteWanted, repoCuts, RETRY_CAP_MS, RETRY_FIRST_MS, UNWANTED_MS, wantedRepos, type CutAsk } from "./cuts";

/**
 * The hub's kept shallow cuts (AFK-10830), made with real git from a bare of
 * a few commits into a scratch root. `shells.test.ts` drives them through a
 * terminal's open and the sweep.
 */

let root: string;
let bare: string;
let commits: string[];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { cwd: os.tmpdir(), encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "afk-cuts-"));
  const work = path.join(root, "work");
  execFileSync("git", ["init", "-q", "-b", "main", work], { cwd: os.tmpdir() });
  commits = [];
  for (const n of ["first", "second", "third"]) {
    git(work, "commit", "-q", "--allow-empty", "-m", n);
    commits.push(git(work, "rev-parse", "HEAD"));
  }
  bare = path.join(root, "app.git");
  execFileSync("git", ["clone", "-q", "--bare", work, bare], { cwd: os.tmpdir() });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const cuts = () => path.join(root, "cuts");
const ask = (depth: number): CutAsk => ({ slug: "fx", repo: "app", bare, branch: "main", tip: commits[2], depth });

describe("a kept cut (AFK-10830)", () => {
  it("is made once for two asks at once, and kept for the next", async () => {
    const [a, b] = await Promise.all([cutOf(ask(2), cuts()), cutOf(ask(2), cuts())]);
    expect(a.file).toBe(b.file);
    expect([a.kept, b.kept]).toEqual([false, false]);
    expect(a.shallow).toEqual([commits[1]]);
    a.done();
    b.done();
    const again = await cutOf(ask(2), cuts());
    expect(again.kept).toBe(true);
    again.done();
    expect(readdirSync(repoCuts("fx", "app", cuts()))).toEqual([`main-${commits[2]}-2`]);
    expect(git(root, "bundle", "list-heads", again.file)).toBe(`${commits[2]} refs/heads/main`);
  });

  it("keeps a cut being sent when a newer one is made, and the next newer one prunes it", async () => {
    const sending = await cutOf(ask(2), cuts());
    (await cutOf(ask(3), cuts())).done();
    expect(existsSync(sending.file)).toBe(true);
    sending.done();
    (await cutOf(ask(1), cuts())).done();
    expect(readdirSync(repoCuts("fx", "app", cuts()))).toEqual([`main-${commits[2]}-1`]);
  });

  it("lists a repo a checkout wanted this week, and drops one nobody wanted for a week", async () => {
    const now = Date.now();
    await noteWanted("fx", { repo: "app", pinning: ["app", "deploy"], recorded: null }, cuts(), now);
    (await cutOf(ask(2), cuts())).done();
    expect(await wantedRepos(now + UNWANTED_MS, cuts())).toEqual([{ slug: "fx", wanted: { repo: "app", pinning: ["app", "deploy"], recorded: null } }]);
    expect(await wantedRepos(now + UNWANTED_MS + 1, cuts())).toEqual([]);
    expect(existsSync(repoCuts("fx", "app", cuts()))).toBe(false);
  });

  it.runIf(process.platform !== "darwin")("runs its git below the server's priority, from just after each spawn (rule 2.20)", async () => {
    const lowered: [number, number][] = [];
    const was = cutDeps.setPriority;
    cutDeps.setPriority = (pid: number, priority: number) => void lowered.push([pid, priority]);
    try {
      (await cutOf(ask(2), cuts())).done();
    } finally {
      cutDeps.setPriority = was;
    }
    expect(lowered.map(([, p]) => p)).toEqual([CUT_NICE, CUT_NICE]);
    expect(lowered.every(([pid]) => pid > 0)).toBe(true);
  });

  it("names git's own words where a cut can't be made", async () => {
    await expect(cutOf({ ...ask(2), branch: "nowhere" }, cuts())).rejects.toThrow(/^git clone exited 128: [\s\S]*nowhere/);
    expect(readdirSync(repoCuts("fx", "app", cuts()))).toEqual([]);
  });

  it("waits a doubling gap after each failed try, up to an hour, and a cut that comes up clears it (rule 2.35)", () => {
    const key = `fx/gap-${Math.random()}`;
    const t = 1_000_000;
    expect(cutDue(key, t)).toBe(true);
    cutTried(key, t, false);
    expect([cutDue(key, t + RETRY_FIRST_MS - 1), cutDue(key, t + RETRY_FIRST_MS)]).toEqual([false, true]);
    cutTried(key, t, false);
    expect([cutDue(key, t + 2 * RETRY_FIRST_MS - 1), cutDue(key, t + 2 * RETRY_FIRST_MS)]).toEqual([false, true]);
    for (let n = 0; n < 10; n++) cutTried(key, t, false);
    expect([cutDue(key, t + RETRY_CAP_MS - 1), cutDue(key, t + RETRY_CAP_MS)]).toEqual([false, true]);
    cutTried(key, t, true);
    expect(cutDue(key, t)).toBe(true);
  });

  it("is one making and one count of sends across two copies of the module (rule 2.15)", async () => {
    const one = await import("./cuts");
    vi.resetModules();
    const two = await import("./cuts");
    expect(two).not.toBe(one);
    const [a, b] = await Promise.all([one.cutOf(ask(2), cuts()), two.cutOf(ask(2), cuts())]);
    expect([a.kept, b.kept]).toEqual([false, false]);
    (await two.cutOf(ask(3), cuts())).done();
    expect(existsSync(a.file)).toBe(true);
    a.done();
    b.done();
    one.cutTried("fx/both", 0, false);
    expect(two.cutDue("fx/both", 1)).toBe(false);
    two.cutTried("fx/both", 0, true);
  });
});
