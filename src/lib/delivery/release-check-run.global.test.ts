import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The release gate's state is one per process (AFK-11878, Verification
 * standard 2.15). Next loads `release-check-run.ts` once per bundle: the
 * clocks' in instrumentation, which hands in what reads the lines again, and
 * each route's, whose evaluation may start a run. Loading it twice under
 * `vi.resetModules` makes those two copies: a run one copy started holds the
 * other's start at the same commit, and its end reaches the follower the
 * other copy was handed. Its own file, because it resets the module registry.
 */
const held = vi.hoisted(() => ({ release: () => {}, runs: 0 }));
vi.mock("../check-place", async (actual) => {
  const real = await actual<typeof import("../check-place")>();
  const place = {
    where: "cell",
    run: async (ctx: Parameters<typeof real.recorded>[0], _file: unknown, checks: { name: string }[]) => {
      held.runs++;
      await new Promise<void>((resolve) => (held.release = resolve));
      return Promise.all(checks.map((c) => real.recorded(ctx, c.name, async () => ({ name: c.name, state: "passed" as const, output: "ok" }))));
    },
  };
  return { ...real, placeFor: () => place };
});

afterEach(() => {
  vi.resetModules();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("the release gate's runs, across bundles", () => {
  it("start once at a commit whichever copy asks, and an end reaches the follower another copy was handed", async () => {
    const db = await import("../store/bound/products");
    const { bareRepoPath, prepareBare } = await import("../git-remote");
    const p = await db.createProduct(`release copies ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "app");
    mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    writeFileSync(path.join(repo.localPath, ".afk/checks.yaml"), "image: node:24\nchecks:\n  suite:\n    run: echo suite\n");
    git(repo.localPath, "add", ".");
    git(repo.localPath, "-c", "user.email=s@afk.invalid", "-c", "user.name=s", "commit", "-qm", "The checks");
    const sha = git(repo.localPath, "rev-parse", "HEAD");
    const product = (await db.getProduct(p.id))!;
    await prepareBare(bareRepoPath(product.slug, "app"), repo.localPath);

    vi.resetModules();
    const clocks = await import("./release-check-run");
    vi.resetModules();
    const route = await import("./release-check-run");
    expect(route.startReleaseRun).not.toBe(clocks.startReleaseRun);
    const followed: string[] = [];
    clocks.setCheckLinesFollower(async (id) => void followed.push(id));

    expect(route.startReleaseRun(product, { repo: "app", check: "suite" }, sha)).toBe(true);
    expect(clocks.startReleaseRun(product, { repo: "app", check: "suite" }, sha)).toBe(false);
    for (let i = 0; i < 200 && held.runs === 0; i++) await new Promise((r) => setTimeout(r, 25));
    held.release();
    for (let i = 0; i < 200 && followed.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(followed).toEqual([product.id]);
    expect(held.runs).toBe(1);
    clocks.setCheckLinesFollower(null);
  });
});
