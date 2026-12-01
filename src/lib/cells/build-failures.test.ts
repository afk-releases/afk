import { describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import {
  BACKOFF_MAX_MS,
  type BuildAttempt,
  buildFailureReadings,
  type BuildFailuresWorld,
  failureLine,
  failureStreak,
  mayRetry,
  nextTryAt,
  releaseGroupKey,
  retryWaitMs,
  toolchainGroupKey,
} from "./build-failures";

/**
 * A hub's builds that keep failing (AFK-2140): the back-off both the
 * toolchains and the release train take, and what the alert poll reads.
 */

const H = 60 * 60_000;
const T = Date.parse("2026-10-23T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const failed = (endedAt: number, output = "boom"): BuildAttempt => ({ state: "failed", endedAt: iso(endedAt), output });
const built = (endedAt: number): BuildAttempt => ({ state: "built", endedAt: iso(endedAt), output: "ok" });
const interrupted = (endedAt: number): BuildAttempt => ({ state: "interrupted", endedAt: iso(endedAt), output: null });
/** One key's builds, so its group's run is the key's own. */
const one = (attempts: BuildAttempt[]) => ({ run: attempts, attempts });

describe("the back-off", () => {
  it("waits 1 h, 2 h, 4 h, 8 h, 16 h, then 24 h at most", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 30].map(retryWaitMs)).toEqual([0, H, 2 * H, 4 * H, 8 * H, 16 * H, 24 * H, 24 * H, 24 * H]);
    expect(retryWaitMs(6)).toBe(BACKOFF_MAX_MS);
  });

  it("counts failures in a row back to the last build, past the ones the hub restarted under", () => {
    expect(failureStreak([])).toEqual({ failures: 0, last: null });
    expect(failureStreak([built(T)]).failures).toBe(0);
    const newest = failed(T, "newest");
    expect(failureStreak([newest, interrupted(T - H), failed(T - 2 * H), failed(T - 3 * H), built(T - 4 * H), failed(T - 5 * H)])).toEqual({ failures: 3, last: newest });
    expect(failureStreak([{ state: "building", endedAt: null, output: null }, failed(T)]).failures).toBe(1);
  });

  it("tries a key again once its wait from the newest failure is over, at each step", () => {
    const attempts: BuildAttempt[] = [];
    let end = T;
    for (let n = 1; n <= 7; n++) {
      attempts.unshift(failed(end));
      const wait = retryWaitMs(n);
      expect(nextTryAt(attempts)?.getTime()).toBe(end + wait);
      expect(mayRetry(attempts, end + wait - 1)).toBe(false);
      expect(mayRetry(attempts, end + wait)).toBe(true);
      end += wait;
    }
  });

  it("tries at once a key with no builds, or whose newest the hub restarted under", () => {
    expect(mayRetry([], T)).toBe(true);
    expect(mayRetry([interrupted(T), failed(T), failed(T - H)], T)).toBe(true);
    expect(nextTryAt([built(T)])).toBeNull();
  });
});

const product = (over: Partial<Product>): Product =>
  ({ id: "p1", slug: "shop", name: "Shop", repos: [{ name: "app", toolchain: true }], ...over }) as unknown as Product;

function world(over: Partial<Omit<BuildFailuresWorld, "products">> & { products: Product[] }): BuildFailuresWorld {
  return {
    cellOf: async () => ({ id: "c1", name: "west" }),
    toolchainAttempts: async () => null,
    releaseAttempts: async () => null,
    isAfkOwn: (p, repo) => p.slug === "afk" && repo === "afk",
    ...over,
    products: async () => over.products,
  };
}

describe("what the alert poll reads", () => {
  it("is bad from the third failure in a row of the same inputs, naming the product, the cell and the output's end", async () => {
    const two = [failed(T, "E: Unable to locate package nosuch"), failed(T - H)];
    const readTwo = await buildFailureReadings(world({ products: [product({})], toolchainAttempts: async () => ({ sha: "abc1234def", ...one(two) }) }));
    expect(readTwo).toEqual([expect.objectContaining({ groupKey: toolchainGroupKey("p1", "c1"), bad: false })]);
    const three = [failed(T, "E: Unable to locate package nosuch"), failed(T - H), failed(T - 3 * H)];
    const [r] = await buildFailureReadings(world({ products: [product({})], toolchainAttempts: async () => ({ sha: "abc1234def", ...one(three) }) }));
    expect(r).toMatchObject({
      groupKey: toolchainGroupKey("p1", "c1"),
      label: "Shop's toolchain in cell west has failed 3 times in a row",
      bad: true,
      details: { build: "toolchain", product: "shop", cell: "west", commit: "abc1234def", failures: 3, output: "E: Unable to locate package nosuch", nextTryAt: iso(T + 4 * H) },
    });
    expect(String(r.details?.runbook)).toMatch(/devcontainer\.json/);
  });

  it("is good again once it builds", async () => {
    const fixed = [built(T), failed(T - H), failed(T - 2 * H), failed(T - 4 * H)];
    expect((await buildFailureReadings(world({ products: [product({})], toolchainAttempts: async () => ({ sha: "s", ...one(fixed) }) })))[0]).toMatchObject({ bad: false, details: { failures: 0 } });
    // New inputs building after a key that built: nothing has failed since.
    const fresh: BuildAttempt[] = [{ state: "building", endedAt: null, output: null }, built(T - H)];
    expect((await buildFailureReadings(world({ products: [product({})], toolchainAttempts: async () => ({ sha: "s2", ...one(fresh) }) })))[0]).toMatchObject({ bad: false, label: "Shop's toolchain in cell west isn't failing" });
  });

  it("counts a toolchain's failures in a row across its inputs, and when it is tried again from the newest inputs' own (AFK-6906)", async () => {
    // Three inputs, each failed once: the run is three, the newest key's back-off one failure's.
    const run = [failed(T, "E: newest"), failed(T - H), failed(T - 2 * H)];
    const [r] = await buildFailureReadings(world({ products: [product({})], toolchainAttempts: async () => ({ sha: "s3", run, attempts: [run[0]] }) }));
    expect(r).toMatchObject({ bad: true, label: "Shop's toolchain in cell west has failed 3 times in a row", details: { failures: 3, output: "E: newest", nextTryAt: iso(T + H) } });
  });

  it("reads afk's release train as one group, counting its builds across commits, by the newest commit it built", async () => {
    const afk = product({ id: "afk1", slug: "afk", name: "afk", repos: [{ name: "afk", toolchain: false }] as Product["repos"] });
    // Each of another commit, as a main that moves faster than the back-off leaves them (AFK-6906).
    const run = [failed(T, "BuildKit did not come up in 15 minutes"), failed(T - H), failed(T - 3 * H)];
    const readings = await buildFailureReadings(world({ products: [afk], releaseAttempts: async () => ({ sha: "0123456789ab", cellId: "c1", run, attempts: [run[0]] }) }));
    expect(readings).toEqual([
      expect.objectContaining({
        groupKey: releaseGroupKey("afk1"),
        label: "afk's release train has failed 3 times in a row (newest at 0123456)",
        bad: true,
        details: expect.objectContaining({ build: "release", commit: "0123456789ab", failures: 3, nextTryAt: iso(T + H) }),
      }),
    ]);
  });

  it("reads nothing where nothing has built, or a product has no cell", async () => {
    expect(await buildFailureReadings(world({ products: [product({})] }))).toEqual([]);
    expect(await buildFailureReadings(world({ products: [product({})], cellOf: async () => null, toolchainAttempts: async () => ({ sha: "s", ...one([failed(T)]) }) }))).toEqual([]);
  });

  it("takes out of the output what afk's patterns take for a secret", async () => {
    // Made at run time, so no scanner takes the fixture for a key.
    const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const leaked = `pushing with ${key}\nfailed`;
    const [r] = await buildFailureReadings(world({ products: [product({})], toolchainAttempts: async () => ({ sha: "s", ...one([failed(T, leaked)]) }) }));
    expect(String(r.details?.output)).not.toContain(key);
  });
});

describe("failureLine (AFK-9983)", () => {
  it("keeps the error's first line where there is nothing below it", () => {
    expect(failureLine("the cell named no digest")).toBe("the cell named no digest");
    expect(failureLine("the build failed:\n\n  \n")).toBe("the build failed:");
  });

  it("reads the output before the rest of the error, last lines with text last", () => {
    expect(failureLine("the cell named no digest", "step 1\nstep 2\n")).toBe("the cell named no digest | step 1 | step 2");
    expect(failureLine("boom:\nlater", "a\nb\nc\nd\ne")).toBe("boom: | b | c | d | e | later");
  });
});
