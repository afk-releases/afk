import { describe, expect, it, vi } from "vitest";

/**
 * A commit's subject, read by git for the environments' look (AFK-2270):
 * a failed read stands a minute (AFK-3981, rule 2.14), so a look forks at
 * most once a minute for a commit git can't read.
 */
const forks = vi.hoisted(() => ({ n: 0, fail: true }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_cmd: string, _args: string[], _opts: unknown, cb: (e: Error | null, out?: { stdout: string; stderr: string }) => void) => {
    forks.n++;
    if (forks.fail) cb(new Error("fatal: bad object"));
    else cb(null, { stdout: "A subject\x1fAFK-1\n", stderr: "" });
  },
}));

const { commitOf } = await import("./view");

describe("a commit's line on the environments' look", () => {
  it("forks once a minute for a commit git can't read, and keeps the line once git reads it", async () => {
    const sha = "b".repeat(40);
    const t0 = 1_000_000;
    expect(await commitOf("/repo", sha, t0)).toBeNull();
    expect(await commitOf("/repo", sha, t0 + 30_000)).toBeNull();
    expect(forks.n).toBe(1);
    forks.fail = false;
    expect(await commitOf("/repo", sha, t0 + 60_000)).toMatchObject({ subject: "A subject" });
    expect(forks.n).toBe(2);
    expect(await commitOf("/repo", sha, t0 + 60_001)).toMatchObject({ subject: "A subject" });
    expect(forks.n).toBe(2);
  });

  it("stands a failed read across two copies of the module, as the routes' bundles are (rule 2.15)", async () => {
    const sha = "c".repeat(40);
    forks.fail = true;
    const before = forks.n;
    const one = await import("./view");
    vi.resetModules();
    const two = await import("./view");
    expect(two).not.toBe(one);
    expect(await one.commitOf("/repo", sha, 5_000_000)).toBeNull();
    expect(await two.commitOf("/repo", sha, 5_000_001)).toBeNull();
    expect(forks.n - before).toBe(1);
  });
});
