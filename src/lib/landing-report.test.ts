import { describe, expect, it } from "vitest";
import { checkRunsOfLanding, createLanding, finishCheckRun, getLanding, recordCheckRunSteps, restartCheckRunClock, startCheckRun, updateLanding, waitCheckRun, waitCheckRunForRoom } from "@/lib/store/bound/landings";
import { createProduct, createProductRepo, updateProductRepo } from "@/lib/store/bound/products";
import { landingReport } from "./landing-report";

/*
 * AFK-2484: where a landing's minutes went, as `land` hands it back: each
 * check's run, its wait and what that was for, and the landing's queue.
 */

const T0 = "2026-11-20T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();

async function world() {
  const product = await createProduct(`Landing report ${Math.random()}`);
  const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "NOTODO-1", branch: "b", headSha: "a".repeat(40) });
  const check = async (name: string, needs: string[] = []) => await startCheckRun({ productId: product.id, repoName: "app", landingId: landing.id, name, trigger: "land", sha: "b", needs });
  const report = async () => {
    const out = await landingReport((await getLanding(landing.id))!);
    return { out, check: (name: string) => (out.checks as Record<string, unknown>[]).find((c) => c.name === name)! };
  };
  return { landing, check, report };
}

describe("land's result names where each check's minutes went (AFK-2484)", () => {
  it("gives a check that waited for room its run from its admission, its wait apart, and the time its pod took before its command", async () => {
    const { check, report } = await world();
    const run = await check("suite");
    await waitCheckRunForRoom(run.id, at(0));
    await restartCheckRunClock(run.id, at(3));
    await recordCheckRunSteps(run.id, { podAt: at(3) }, 45_000);
    await finishCheckRun(run.id, "passed", "ok", null, at(10));
    expect((await report()).check("suite")).toEqual({ name: "suite", state: "passed", ms: 7 * 60_000, beforeMs: 45_000, waitedMs: 3 * 60_000, waitedFor: "room" });
  });

  it("says a wait was for the checks it needs, kept once its clock restarts", async () => {
    const { check, report } = await world();
    const run = await check("e2e", ["build"]);
    await waitCheckRun(run.id, "[afk] waiting for build");
    const since = (await checkRunsOfLanding(run.landingId!))[0].waitingSince!;
    await restartCheckRunClock(run.id, new Date(Date.parse(since) + 120_000).toISOString());
    await finishCheckRun(run.id, "passed", "ok", null, new Date(Date.parse(since) + 300_000).toISOString());
    expect((await report()).check("e2e")).toEqual({ name: "e2e", state: "passed", ms: 180_000, waitedMs: 120_000, waitedFor: "needs" });
  });

  it("gives a check that never waited its run alone", async () => {
    const { check, report } = await world();
    const run = await check("types");
    await restartCheckRunClock(run.id, at(0));
    await finishCheckRun(run.id, "passed", "ok", null, at(2));
    expect((await report()).check("types")).toEqual({ name: "types", state: "passed", ms: 120_000 });
  });

  it("gives a check that ended still waiting no run, its wait running to its end", async () => {
    const { check, report } = await world();
    const run = await check("suite");
    await waitCheckRunForRoom(run.id, at(0));
    await finishCheckRun(run.id, "stopped", "[afk] another check failed first", null, at(5));
    expect((await report()).check("suite")).toMatchObject({ state: "stopped", waitedMs: 5 * 60_000, waitedFor: "room" });
    expect((await report()).check("suite")).not.toHaveProperty("ms");
  });

  it("names the commit a reused check came from, and gives it no time", async () => {
    const { check, report } = await world();
    const run = await check("build");
    await finishCheckRun(run.id, "passed", "[afk] reused", "c".repeat(40));
    expect((await report()).check("build")).toEqual({ name: "build", state: "passed", reusedFrom: "c".repeat(40) });
  });

  it("gives the landing its time in the queue: to its start, or to its end where it never started", async () => {
    const { landing, report } = await world();
    expect((await report()).out).not.toHaveProperty("queuedMs");
    await updateLanding(landing.id, { state: "running" });
    const started = (await getLanding(landing.id))!;
    expect((await report()).out.queuedMs).toBe(Date.parse(started.startedAt!) - Date.parse(started.createdAt));

    // One interrupted while still queued (`takeOverLandings`) ended without starting.
    const { landing: never } = await world();
    const unstarted = { ...never, state: "interrupted" as const, startedAt: null, endedAt: at(0), createdAt: at(-4) };
    expect((await landingReport(unstarted)).queuedMs).toBe(4 * 60_000);
  });
});

describe("land's note on a landing in review on GitHub (AFK-10417's Verify, F2)", () => {
  it("says when afk merges by the repo's rule, and that a queued one is the queue's to merge", async () => {
    const product = await createProduct(`Landing report pulls ${Math.random()}`);
    await createProductRepo(product.id, "app");
    await updateProductRepo(product.id, "app", { pullRequests: { merge: "rules", method: "rebase" } });
    const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "NOTODO-2", branch: "b", headSha: "a".repeat(40) });
    const pullRequest = { number: 3, url: "u", branch: "s/NOTODO-2/b", head: "a".repeat(40), base: "b".repeat(40), commits: [], pushedAt: T0, method: "rebase" };
    await updateLanding(landing.id, { state: "in_review", result: { pullRequest } });
    expect((await landingReport((await getLanding(landing.id))!)).note).toBe(
      "Every gate passed, and its pull request is open on GitHub: afk merges it by rebase as soon as the repo's rules allow, whatever checks they don't require, or adds it to main's merge queue where main needs one, and a Do waiting on it hears then.",
    );
    await updateLanding(landing.id, { result: { pullRequest: { ...pullRequest, queue: { at: T0, head: null, position: 1 } } } });
    expect((await landingReport((await getLanding(landing.id))!)).note).toBe("Every gate passed, and its pull request is open on GitHub: it is in main's merge queue there, which merges it, and a Do waiting on it hears then.");
  });
});
