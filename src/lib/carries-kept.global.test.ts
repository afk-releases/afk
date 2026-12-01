import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What place versions carry is kept once per process (AFK-10005,
 * Verification standard 2.15): Releases' kept reading warms it in one
 * bundle and a todo's Released step reads it from its route's. Loading
 * `carries-kept.ts` twice under `vi.resetModules` makes those two copies,
 * and what one reads the other answers from. Its own file, because it
 * resets the module registry.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-carries-global-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

afterEach(() => {
  vi.resetModules();
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function twoCopies() {
  vi.resetModules();
  const releases = await import("./carries-kept");
  vi.resetModules();
  const journey = await import("./carries-kept");
  expect(journey.carriedKept).not.toBe(releases.carriedKept);
  return { releases, journey };
}

describe("what place versions carry, across bundles", () => {
  it("is read by one copy as the other warmed it", async () => {
    const { releases, journey } = await twoCopies();
    const db = { ...(await import("./store/bound/products")) };
    const { bareRepoPath } = await import("./git-remote");
    const created = await db.createProduct(`carries global ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(created.id, "app");
    const product = (await db.getProduct(created.id))!;
    const bare = bareRepoPath(product.slug, "app");
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "-q", "--bare", "-b", "main");
    const tree = mkdtempSync(path.join(os.tmpdir(), "afk-carries-global-tree-"));
    git(tree, "init", "-q", "-b", "main");
    writeFileSync(path.join(tree, "f.txt"), "one");
    git(tree, "add", "f.txt");
    git(tree, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "one");
    git(tree, "push", "-q", bare, "HEAD:main");
    const sha = git(tree, "rev-parse", "HEAD");
    const place = { by: "commit" as const, repo: "app" };

    // A commit no history holds.
    const other = sha.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    expect(journey.carriedKept(product, place, "app", sha, sha)).toBeUndefined();
    expect(await releases.carriesReady(product, [{ place, repo: "app", version: sha }], 5_000)).toEqual({ ready: true });
    expect(journey.carriedKept(product, place, "app", sha, sha)).toBe(true);
    expect(journey.carriedKept(product, place, "app", other, sha)).toBe(false);
    journey.forgetCarriesKept();
    expect(releases.carriedKept(product, place, "app", sha, sha)).toBeUndefined();
  });
});
