import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The train's alert group on the hub's own records (AFK-6906): on 13 Nov
 * 2026 five commits in a row each failed once with `BuildKit did not come up
 * in 15 minutes`, and the group, counting only the newest commit's builds,
 * read "isn't failing" throughout.
 */

const db = { ...(await import("../store/bound/products")), ...(await import("../store/bound/release-builds")) };
const { hubBuildFailureReadings } = await import("./hub-build-failures");
const { releaseGroupKey } = await import("./build-failures");
const { followsAgain } = await import("./release");

const sha = (c: string) => c.repeat(40);
const H = 60 * 60_000;

afterEach(() => {
  vi.useRealTimers();
  delete process.env.AFK_HISTORY_PLATFORM;
});

describe("the release train's group", () => {
  it("reads bad at the third failure in a row, each of another commit, good once one builds, and backs off per commit as before", async () => {
    const p = (await db.getProduct((await db.createProduct(`train ${Math.random().toString(36).slice(2)}`)).id))!;
    await db.createProductRepo(p.id, "afk");
    process.env.AFK_HISTORY_PLATFORM = p.slug!;
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const reading = async () => (await hubBuildFailureReadings()).find((r) => r.groupKey === releaseGroupKey(p.id));
    const build = async (c: string, state: "failed" | "built", at: number) => {
      vi.setSystemTime(t0 + at);
      const row = await db.startReleaseBuild({ productId: p.id, sha: sha(c), cellId: "cell-1" });
      vi.setSystemTime(t0 + at + 15 * 60_000);
      await db.finishReleaseBuild(row.id, { state, output: state === "failed" ? "BuildKit did not come up in 15 minutes" : "built" });
    };

    await build("a", "failed", 0);
    await build("b", "failed", 20 * 60_000);
    expect(await reading()).toMatchObject({ bad: false, details: { failures: 2, commit: sha("b") } });
    await build("c", "failed", 40 * 60_000);
    const bad = await reading();
    expect(bad).toMatchObject({
      bad: true,
      label: `${p.name}'s release train has failed 3 times in a row (newest at ccccccc)`,
      details: { failures: 3, commit: sha("c"), output: "BuildKit did not come up in 15 minutes" },
    });
    // The back-off is still the commit's own: c failed once, so it waits an hour from its end.
    const cEnded = t0 + 55 * 60_000;
    expect(bad?.details?.nextTryAt).toBe(new Date(cEnded + H).toISOString());
    const attempts = await db.releaseAttempts(p.id, sha("c"));
    expect(followsAgain(attempts, cEnded + H - 1)).toBe(false);
    expect(followsAgain(attempts, cEnded + H)).toBe(true);
    // A fourth commit builds: the group clears.
    await build("d", "built", 60 * 60_000);
    expect(await reading()).toMatchObject({ bad: false, label: `${p.name}'s release train isn't failing (newest at ddddddd)`, details: { failures: 0 } });
  });

  it("counts the whole streak back to the newest build that built, past the 20 it read before (AFK-8983)", async () => {
    const p = (await db.getProduct((await db.createProduct(`train ${Math.random().toString(36).slice(2)}`)).id))!;
    await db.createProductRepo(p.id, "afk");
    process.env.AFK_HISTORY_PLATFORM = p.slug!;
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const build = async (n: number, state: "failed" | "built") => {
      vi.setSystemTime(t0 + n * 60_000);
      const row = await db.startReleaseBuild({ productId: p.id, sha: n.toString(16).padStart(40, "0"), cellId: "cell-1" });
      await db.finishReleaseBuild(row.id, { state, output: state });
    };
    await build(0, "built");
    for (let n = 1; n <= 25; n++) await build(n, "failed");
    const run = await db.buildsSinceBuilt(p.id);
    expect(run).toHaveLength(26);
    expect(run.at(-1)).toMatchObject({ state: "built", sha: (0).toString(16).padStart(40, "0") });
    const reading = (await hubBuildFailureReadings()).find((r) => r.groupKey === releaseGroupKey(p.id));
    expect(reading).toMatchObject({ bad: true, details: { failures: 25 } });
  });
});
