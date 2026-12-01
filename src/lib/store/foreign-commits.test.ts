import { describe, expect, it } from "vitest";
import { createProduct } from "./bound/products";
import { foreignCommitsAmong, foreignCommitsSince, forgetForeignCommits, recordForeignCommits } from "./bound/foreign-commits";

// The record of commits on main on GitHub that afk didn't land (AFK-10413).

const at = "2026-11-20T10:00:00.000Z";
const commit = (n: number, committedAt = at) => ({ sha: `${n}`.repeat(40).slice(0, 40), author: `person ${n} <p${n}@acme.example>`, committedAt, subject: `Change ${n}` });

describe("foreign_commits (AFK-10413)", () => {
  it("records each commit once, lists the newest first with a tie at one second by insertion, and forgets what a checked landing took", async () => {
    const p = await createProduct(`foreign ${Math.random().toString(36).slice(2)}`);
    // Three commits in one second, in main's order, then an older one, then the first again.
    await recordForeignCommits(p.id, "app", [commit(1), commit(2), commit(3)]);
    await recordForeignCommits(p.id, "app", [commit(4, "2026-11-01T10:00:00.000Z"), commit(1)]);
    const since = await foreignCommitsSince(p.id, "app", "2026-11-10T00:00:00.000Z");
    expect(since.count).toBe(3);
    expect(since.newest.map((c) => c.subject)).toEqual(["Change 3", "Change 2", "Change 1"]);
    expect(since.newest[0]).toEqual(commit(3));
    expect((await foreignCommitsSince(p.id, "app", "2026-10-01T00:00:00.000Z", 2)).newest.map((c) => c.subject)).toEqual(["Change 3", "Change 2"]);
    expect((await foreignCommitsSince(p.id, "other", "2026-10-01T00:00:00.000Z")).count).toBe(0);
    expect((await foreignCommitsAmong(p.id, "app", [commit(2).sha, commit(9).sha])).sort()).toEqual([commit(2).sha]);
    await forgetForeignCommits(p.id, "app", [commit(2).sha]);
    expect(await foreignCommitsAmong(p.id, "app", [commit(2).sha])).toEqual([]);
    expect((await foreignCommitsSince(p.id, "app", "2026-10-01T00:00:00.000Z")).count).toBe(3);
  });
});
