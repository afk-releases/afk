import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * A checkout left off main is said once in the hub's log, whichever bundle
 * prepares the bare repo (AFK-9926, Verification standard 2.15): the git
 * route and the lander each load git-remote.ts in a bundle of their own, so
 * the mark of what was said lives on globalThis. Its own file, because it
 * resets the module registry.
 */
const scratch = mkdtempSync(path.join(tmpdir(), "afk-git-remote-global-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {
  vi.resetModules();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("a checkout off main, across bundles", () => {
  it("is said once by two copies of git-remote preparing one bare repo", async () => {
    vi.resetModules();
    const route = await import("./git-remote");
    vi.resetModules();
    const lander = await import("./git-remote");
    expect(lander.prepareBare).not.toBe(route.prepareBare);

    const checkout = path.join(scratch, "checkout");
    execFileSync("git", ["init", "-q", "-b", "main", checkout], { cwd: scratch });
    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one");
    const bare = path.join(scratch, "git", "p", "checkout.git");
    await route.prepareBare(bare, checkout);
    git(checkout, "checkout", "-q", "-b", "side");

    const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await route.prepareBare(bare, checkout);
      await lander.prepareBare(bare, checkout);
      const offs = said.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("the workspace checkout is on side,"));
      expect(offs).toHaveLength(1);
    } finally {
      said.mockRestore();
    }
    expect(git(bare, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  });
});
