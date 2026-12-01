import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/*
 * AFK-10365: a Verify ask's code-health reading is a check run no landing
 * ran, at the branch's head, and its round's brief reads the newest such run
 * of the check at that head: never a landing's, another commit's or another
 * check's.
 */
describe("a check run at a branch's head", () => {
  it("is the newest run of the check at that commit that no landing ran", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct(`branch run ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    const landing = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "h" });
    const run = async (o: { name?: string; landingId?: string | null; sha: string; output: string; trigger?: "release" | "listed" }) => {
      const r = await store.startCheckRun({ productId: product.id, repoName: "app", landingId: o.landingId ?? null, name: o.name ?? "code-health", trigger: o.trigger ?? (o.landingId ? "land" : "schedule"), sha: o.sha });
      await store.finishCheckRun(r.id, "passed", o.output);
      return r.id;
    };
    expect(await store.branchCheckRunAt(product.id, "app", "code-health", "h")).toBeNull();
    await run({ sha: "h", output: "first ask" });
    // A run's start is kept to the millisecond, so the second starts in a later one.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await run({ sha: "h", output: "second ask" });
    await run({ sha: "h", landingId: landing.id, output: "the landing's" });
    await run({ sha: "other", output: "another head" });
    await run({ sha: "h", name: "secrets", output: "the scan" });
    // A release gate's run of a check of that name at that commit, whole or listed, is never the branch's (AFK-11878).
    await run({ sha: "h", output: "the release gate's", trigger: "release" });
    await run({ sha: "h", output: "a probe", trigger: "listed" });
    expect(await store.branchCheckRunAt(product.id, "app", "code-health", "h")).toMatchObject({ id: second, output: "second ask", landingId: null });
    expect(await store.branchCheckRunAt(product.id, "other-repo", "code-health", "h")).toBeNull();
  });
});

/*
 * AFK-11878: the release gate reads a check's runs of kind `release` at the
 * commits a version runs, newest first, and no other kind's, landing's,
 * check's or commit's.
 */
describe("a check's release runs", () => {
  it("are its whole runs at those commits with no landing, newest first", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct(`release runs ${Math.random().toString(36).slice(2)}`);
    await store.createProductRepo(product.id, "app");
    const landing = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "a" });
    const run = async (sha: string, trigger: "release" | "listed" | "schedule" | "land", o: { name?: string; landingId?: string } = {}) => {
      const r = await store.startCheckRun({ productId: product.id, repoName: "app", landingId: o.landingId ?? null, name: o.name ?? "suite", trigger, sha });
      await new Promise((resolve) => setTimeout(resolve, 5));
      return r.id;
    };
    const older = await run("a", "release");
    await run("a", "listed");
    await run("a", "schedule");
    await run("a", "land", { landingId: landing.id });
    await run("a", "release", { name: "guards" });
    await run("c", "release");
    const newer = await run("b", "release");
    expect((await store.releaseRunsAt(product.id, "app", "suite", ["a", "b"])).map((r) => r.id)).toEqual([newer, older]);
    expect(await store.releaseRunsAt(product.id, "app", "suite", [])).toEqual([]);

    await store.finishCheckRun(older, "failed", "red");
    await store.recordReleaseFailures(older, ["src/a.test.ts"]);
    expect(await store.untoldRedReleaseRuns(product.id, "app", "suite")).toMatchObject([{ id: older, failedFiles: ["src/a.test.ts"], incident: null }]);
    await store.markReleaseIncident(older, "T-9");
    expect(await store.untoldRedReleaseRuns(product.id, "app", "suite")).toEqual([]);
    expect(await store.releaseRunsOf(product.id, { repo: "app", check: "suite" }, "failed", 5)).toMatchObject([{ id: older, incident: "T-9" }]);
    expect(await store.claimReleaseTell(newer)).toBe(true);
    expect(await store.claimReleaseTell(newer)).toBe(false);
  });
});
