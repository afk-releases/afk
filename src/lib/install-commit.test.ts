import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProduct, createProductRepo } from "@/lib/store/bound/products";
import { recordEvaluation } from "@/lib/store/bound/deliveries";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { prepareReleaseBuild, startReleaseBuild } from "@/lib/store/bound/release-builds";
import { bareRepoPath } from "./git-remote";
import type { AfkMain, MainAnswer, RepoCopy } from "./install-decider";

/*
 * AFK-11130. An install wait's commit judged against afk's main, and the
 * words a commit off it gives, with what it names looked up in the store:
 * a release build's id, a delivery's id, an afk-deploy commit, a landed
 * branch head. The git read is a stand-in that answers by the copy it is
 * handed, so only afk's own repos, found through the platform product, are
 * read; the lookups run on the store.
 */
const AFK_SHA = "7c351035d46b6a370a8453c981e614110921fab4";
const DEPLOY_SHA = "d3a1a2b3c4d5e6f708192a3b4c5d6e7f80910111";
const LOOSE_DEPLOY = "e4b2c3d4e5f60718293a4b5c6d7e8f9011121314";
const HEAD_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9011121315";
const LANDED_SHA = "b2c3d4e5f60718293a4b5c6d7e8f901112131416";
const BRANCH_SHA = "c3d4e5f60718293a4b5c6d7e8f90111213141517";

let slug = "";
vi.mock("./install-decider", async (actual) => ({
  ...(await actual<typeof import("./install-decider")>()),
  readAfkMain: async (copy: RepoCopy): Promise<AfkMain | null> => {
    return copy.bare === bareRepoPath(slug, "afk") ? { bare: copy.bare, tip: AFK_SHA } : null;
  },
  onAfkMain: async (_main: AfkMain, sha: string): Promise<MainAnswer> =>
    AFK_SHA.startsWith(sha) ? { on: true, sha: AFK_SHA } : HEAD_SHA.startsWith(sha) || BRANCH_SHA.startsWith(sha) ? { on: false, resolved: true } : { on: false, resolved: false },
  holdsCommit: async (copy: RepoCopy, sha: string) => copy.bare === bareRepoPath(slug, "afk-deploy") && LOOSE_DEPLOY.startsWith(sha),
}));
const { installJudge } = await import("./install-commit");

const saved = process.env.AFK_HISTORY_PLATFORM;
let buildHex = "";
let deliveryHex = "";
beforeAll(async () => {
  const afk = await createProduct(`afk-11130 platform ${Math.random().toString(36).slice(2, 8)}`);
  slug = afk.slug!;
  process.env.AFK_HISTORY_PLATFORM = slug;
  await createProductRepo(afk.id, "afk");
  await createProductRepo(afk.id, "afk-deploy");
  const build = await startReleaseBuild({ productId: afk.id, sha: AFK_SHA, cellId: "local" });
  buildHex = build.id.replace(/-/g, "").slice(0, 8);
  const delivery = await recordEvaluation({ productId: afk.id, target: "hub", version: DEPLOY_SHA, changes: [], changeText: "", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
  deliveryHex = delivery.id.replace(/-/g, "").slice(0, 8);
  await prepareReleaseBuild(build.id, { deployCommit: DEPLOY_SHA, deliveryId: delivery.id });
  const landing = await createLanding({ productId: afk.id, repoName: "afk", sessionId: null, ref: "AFK-1", branch: "s/AFK-1/fix", headSha: HEAD_SHA });
  await updateLanding(landing.id, { state: "landed", landedSha: LANDED_SHA });
});
afterAll(() => {
  if (saved === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = saved;
});

const judged = (commit: string) => installJudge().judge(commit);

describe("an install wait's commit, judged against afk's main (AFK-11130)", () => {
  it("lets a commit on main through by its full sha, read in afk's own repo", async () => {
    expect(await judged("7c35103")).toEqual({ state: "on", sha: AFK_SHA });
  });

  it("names the afk commit a release build carries, for its id", async () => {
    expect(await judged(buildHex)).toEqual({
      state: "off",
      refusal: `${buildHex} is the id of a release build of afk, not an afk commit: that build carries afk 7c35103, so no install of afk will ever carry it. An install wait names a commit on afk's main: wait on install 7c35103 instead.`,
      why: `${buildHex} is the id of a release build of afk, not an afk commit: that build carries afk 7c35103, so no install of afk will ever carry it: wait on install 7c35103 instead`,
    });
  });

  it("names the afk commit a delivery installed, for its id", async () => {
    const verdict = await judged(deliveryHex);
    expect(verdict.state === "off" && verdict.why).toBe(
      `${deliveryHex} is the id of a delivery of afk, not an afk commit: it installed afk 7c35103, so no install of afk will ever carry it: wait on install 7c35103 instead`,
    );
  });

  it("names the release an afk-deploy commit names, and says a wait on afk-deploy is a delivery wait where none does", async () => {
    const named = await judged(DEPLOY_SHA.slice(0, 8));
    expect(named.state === "off" && named.why).toBe(
      "d3a1a2b3 is an afk-deploy commit, not an afk commit: it names the release of afk 7c35103, so no install of afk will ever carry it: wait on install 7c35103 instead",
    );
    const loose = await judged(LOOSE_DEPLOY.slice(0, 8));
    expect(loose.state === "off" && loose.refusal).toBe(
      "e4b2c3d4 is an afk-deploy commit, not an afk commit, so no install of afk will ever carry it. An install wait names a commit on afk's main: a wait on afk-deploy is wait_for's `delivery`, naming the target and the commit, instead.",
    );
  });

  it("names what the lander landed a branch head as, and says a head it never landed lands under another sha", async () => {
    const landed = await judged(HEAD_SHA);
    expect(landed.state === "off" && landed.why).toBe(
      "a1b2c3d4 is a branch head, which the lander landed on afk's main as b2c3d4e, so no install of afk will ever carry it: wait on install b2c3d4e instead",
    );
    const pushed = await judged(BRANCH_SHA.slice(0, 7));
    expect(pushed.state === "off" && pushed.why).toBe(
      "c3d4e5f is a commit on no main of afk's: a pushed branch lands rebased, under another sha, so no install of afk will ever carry it: wait on install of the commit `land` returned instead",
    );
  });

  it("says a sha nothing names is no commit of afk's", async () => {
    const none = await judged("0f0f0f0f");
    expect(none.state === "off" && none.refusal).toBe(
      "0f0f0f0f is no commit of afk's, so no install of afk will ever carry it. An install wait names a commit on afk's main: name the commit of afk's main an install must carry instead.",
    );
  });

  it("refuses nothing where the board has no afk to read", async () => {
    process.env.AFK_HISTORY_PLATFORM = `${slug}-elsewhere`;
    try {
      expect(await judged("0f0f0f0f")).toEqual({ state: "unknown" });
    } finally {
      process.env.AFK_HISTORY_PLATFORM = slug;
    }
  });
});
