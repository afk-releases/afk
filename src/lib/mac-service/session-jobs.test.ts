import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildSpec } from "./types";

const queued: { spec: BuildSpec }[] = [];
vi.mock("../store/bound/products", () => ({
  getProduct: async () => ({ id: "p-1", slug: "p", name: "P", repos: [{ name: "app" }] }),
}));
vi.mock("../store/bound/macs", async (actual) => ({
  ...(await actual<typeof import("../store/bound/macs")>()),
  liveMacJobs: async () => [],
  macJobsEndedSince: async () => [],
}));
vi.mock("../main-ref", async (actual) => ({
  ...(await actual<typeof import("../main-ref")>()),
  mainNameOf: async () => "trunk",
}));
vi.mock("./coordinator", async (actual) => ({
  ...(await actual<typeof import("./coordinator")>()),
  submit: async (job: { spec: BuildSpec }) => {
    queued.push(job);
    return { id: "job-1", ...job };
  },
}));

const { jobReport, submitBuild } = await import("./session-jobs");

/** The lander's list of a landing's changed paths (AFK-3257) reaches the job's spec, which the Mac's agent reads. */
describe("a Mac job's changed paths", () => {
  beforeEach(() => {
    queued.length = 0;
  });

  it("puts the lander's list on the spec, an empty one included, and none where it gave none", async () => {
    await submitBuild("test", "lander", "p-1", { repo: "app", scheme: "App" }, { changedPaths: ["old.txt", "new.txt"] });
    await submitBuild("test", "lander", "p-1", { repo: "app", scheme: "App" }, { changedPaths: [] });
    await submitBuild("test", "lander", "p-1", { repo: "app", scheme: "App" });
    expect(queued.map((j) => j.spec.changedPaths)).toEqual([["old.txt", "new.txt"], [], undefined]);
  });

  it("builds main by the name afk's remote gives it where the job names no ref, and the ref it names otherwise (AFK-2617)", async () => {
    await submitBuild("test", "s-1", "p-1", { repo: "app", scheme: "App" });
    await submitBuild("test", "s-1", "p-1", { repo: "app", scheme: "App", ref: "s/AFK-1/change" });
    expect(queued.map((j) => j.spec.ref)).toEqual(["trunk", "s/AFK-1/change"]);
  });

  it("takes no list from a session's own request", async () => {
    await submitBuild("test", "s-1", "p-1", { repo: "app", scheme: "App", changedPaths: ["planted.txt"] } as never);
    expect(queued[0].spec).not.toHaveProperty("changedPaths");
  });
});

/** A job's row keeps its log's tail; the report names where its whole log is (AFK-8995). */
describe("a Mac job's report", () => {
  it("names the whole log of a build or test that ran on a Mac, and none for a lease", async () => {
    const job = (kind: string, macId: string | null) => ({ id: `${kind}-1`, kind, label: kind, state: "done", macId, log: "tail", needs: {}, spec: {} }) as never;
    expect(await jobReport(job("build", "mac-1"))).toMatchObject({ wholeLog: "/api/macs/jobs/build-1/files/log", log: "tail" });
    expect(await jobReport(job("test", "mac-1"))).toMatchObject({ wholeLog: "/api/macs/jobs/test-1/files/log" });
    expect(await jobReport(job("build", null))).not.toHaveProperty("wholeLog");
    expect(await jobReport(job("simulator", "mac-1"))).not.toHaveProperty("wholeLog");
  });
});
