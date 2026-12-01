// AFK-4353: a hub delivery Install now confirmed and the confirm refused stays
// in the version pop-out however many builds have built since, until the next
// Prepare replaces it; before, a newer build hid it.

import { afterEach, describe, expect, it, vi } from "vitest";

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")), ...(await import("./store/bound/release-builds")) };
const { hubReleaseSummary } = await import("./release-train");

const RUNNING = "1".repeat(40);
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const REFUSAL = "hub's chain step isn't met: range review: a release Verify is reading 6 commits since 531569f";

afterEach(() => vi.unstubAllEnvs());

/** A hub releasing a product of its own, with afk OLD built and prepared, the hub delivery refused, and NEW built since. */
async function aHub() {
  const slug = `rel${Math.random().toString(36).slice(2, 10)}`;
  const product = await db.createProduct(slug);
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_RELEASE_TARGET", `${product.slug}/hub`);
  vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", RUNNING);
  const old = await db.startReleaseBuild({ productId: product.id, sha: OLD, cellId: "cell-1" });
  await db.finishReleaseBuild(old.id, { state: "built" });
  const d = await db.recordEvaluation({ productId: product.id, target: "hub", version: "d".repeat(40), changes: [], changeText: "~ hub", pins: {}, sessionId: null, job: null });
  await db.prepareReleaseBuild(old.id, { deployCommit: "d".repeat(40), deliveryId: d.id });
  await db.updateDelivery(d.id, { state: "refused", judgement: REFUSAL, finishedAt: new Date().toISOString() });
  await new Promise((r) => setTimeout(r, 5));
  const fresh = await db.startReleaseBuild({ productId: product.id, sha: NEW, cellId: "cell-1" });
  await db.finishReleaseBuild(fresh.id, { state: "built" });
  return { product, fresh };
}

describe("a refused hub delivery after newer builds (AFK-4353)", () => {
  it("shows the refusal, with its judgement, until the next Prepare replaces it", async () => {
    const { product, fresh } = await aHub();
    const summary = await hubReleaseSummary();
    expect(summary?.hub?.prepared?.stale).toBe(true);
    expect(summary?.phase).toBe("failed");
    // What refused it, in words, beside the log (AFK-4610).
    expect(summary?.failure).toMatchObject({ target: OLD.slice(0, 12), reason: `The hub delivery was refused: ${REFUSAL}` });
    expect(summary?.failure?.tail.join("\n")).toContain(REFUSAL);

    // The next Prepare: the newer build's evaluated delivery replaces the refused one.
    const next = await db.recordEvaluation({ productId: product.id, target: "hub", version: "e".repeat(40), changes: [], changeText: "~ hub", pins: {}, sessionId: null, job: null });
    await db.prepareReleaseBuild(fresh.id, { deployCommit: "e".repeat(40), deliveryId: next.id });
    const after = await hubReleaseSummary();
    expect(after?.failure).toBeNull();
    expect(after?.hub?.prepared?.state).toBe("evaluated");
  });
});

describe("main far ahead of what the hub runs (AFK-8984)", () => {
  it("lists the newest 50 commits, and counts every one main is ahead", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdirSync, mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { bareRepoPath } = await import("./git-remote");
    const slug = `rel${Math.random().toString(36).slice(2, 10)}`;
    const product = await db.createProduct(slug);
    const bare = bareRepoPath(product.slug, "afk");
    mkdirSync(path.dirname(bare), { recursive: true });
    const work = mkdtempSync(path.join(tmpdir(), "afk-ahead-"));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@afk.invalid", ...args], { cwd, encoding: "utf8" }).trim();
    try {
      git(work, "init", "-q", "-b", "main");
      for (let i = 0; i <= 60; i++) git(work, "commit", "-q", "--allow-empty", "-m", `Commit ${i}`);
      git(work, "clone", "-q", "--bare", work, bare);
      const shas = git(work, "log", "--format=%H").split("\n");
      vi.stubEnv("AFK_HUB", "1");
      vi.stubEnv("AFK_RELEASE_TARGET", `${product.slug}/hub`);
      vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", shas.at(-1)!);
      const build = await db.startReleaseBuild({ productId: product.id, sha: shas[0], cellId: "cell-1" });
      await db.finishReleaseBuild(build.id, { state: "built" });
      const summary = await hubReleaseSummary();
      expect(summary?.phase).toBe("available");
      expect(summary?.commitsAhead).toBe(60);
      expect(summary?.commits).toHaveLength(50);
      expect(summary?.commits[0].subject).toBe("Commit 60");
    } finally {
      rmSync(work, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
