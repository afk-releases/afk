import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What the published gate keeps of git's answers is one per process
 * (AFK-12419, Verification standard 2.15): Releases' read and a delivery's
 * judgement load published-gate.ts in bundles of their own. Two copies
 * under `vi.resetModules` read one keep, so a version the first read is
 * never read by git again in the second. Its own file, because it resets
 * the module registry.
 */
vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

afterEach(() => {
  vi.resetModules();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=session", ...args], { cwd, encoding: "utf8" }).trim();

describe("the published gate's kept answers, across bundles", () => {
  it("reads a version's named commit once, whichever copy asks", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "afk-published-kept-"));
    git(repo, "init", "-q", "-b", "main");
    const named = "a".repeat(40);
    writeFileSync(path.join(repo, "release.json"), JSON.stringify({ commit: named }));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "a release");
    const version = git(repo, "rev-parse", "HEAD");
    const target = { spec: { kind: "registry", repo: "afk-deploy", from: "hub", images: { repo: "afk", from: { release: "release.json#commit" } } } } as never;
    vi.resetModules();
    const first = await import("./published-gate");
    vi.resetModules();
    const second = await import("./published-gate");
    expect(second.commitPublished).not.toBe(first.commitPublished);
    expect(await first.commitPublished(target, repo, version)).toBe(named);
    // With the repo gone, git could answer nothing: the second copy reads the keep the first wrote.
    rmSync(repo, { recursive: true, force: true });
    expect(await second.commitPublished(target, repo, version)).toBe(named);
  });
});
