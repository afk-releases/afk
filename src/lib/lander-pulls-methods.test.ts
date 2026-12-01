/**
 * A repo that lands through pull requests by squash or by a merge commit
 * (AFK-10416), against the GitHub stand-in (AFK-10410): afk writes the
 * commit's message, the landing's `what` with the ref at the end, the
 * commits' subjects and afk's trailers; a squash or merge commit is a
 * checked landing only where its tree is the checked head's and its first
 * parent the checked base (a merge commit's second parent the checked head
 * itself), and `judgeRange` then reads what it recorded as the Do's;
 * anything else ends `merged`; and a method GitHub refuses wakes the Do in
 * GitHub's words.
 *
 * One of the lander's test files (AFK-4132): the stand-ins every one of
 * them opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PullRequestMode } from "./domain/products";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import { pullOf } from "./pull-requests/record";
import { watchLanding } from "./pull-requests/watch";
import { judgeRange } from "./delivery/verified";
import { connection } from "./store/bound/connection";
import { commit, git, land, push, world } from "./lander-testing";
import { later, merges, toGitHub } from "./lander-pulls-testing";
import { githubStandIn, type GitHubStandIn } from "../../scripts/github-stand-in/server";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

vi.setConfig({ testTimeout: 60_000 });

vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

let gh: GitHubStandIn;
let token: string;
beforeAll(async () => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) delete process.env[name];
  gh = await githubStandIn();
  token = gh.state.addToken({ login: "afk-bot" });
});
afterAll(() => gh.close());

/** A world whose repo lands through pull requests as `mode` on a stand-in repo needing no approval. */
async function onGitHub(mode: PullRequestMode, rules: Record<string, unknown> = {}) {
  const w = await toGitHub(gh, token, await world(), { requiredApprovals: 0, ...rules });
  await storeProducts.updateProductRepo(w.product.id, "app", { pullRequests: mode });
  return w;
}

/** A landing's row as it stands. */
const row = async (id: string) => (await storeLandings.getLanding(id))!;

/** Three commits landed on `branch` as `ref`, its pull request open and its check passed. */
async function threeOpen(w: Awaited<ReturnType<typeof onGitHub>>, ref: string, branch: string) {
  for (const f of ["a", "b", "c"]) commit(w.work, `${ref}-${f}.txt`, `${f}\n`, `Add ${f} (${ref})`);
  push(w.bare, w.work, ref, branch);
  const opened = await land(w.product.id, ref, branch);
  const pr = pullOf(opened.result)!;
  expect(pr.commits).toHaveLength(3);
  await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
  return { opened, pr };
}

/** The range a delivery reads of `shas`, newest first, judged with the landing's Verify passed. */
async function judged(w: Awaited<ReturnType<typeof onGitHub>>, landingId: string, shas: string[]) {
  await connection.db.prepare("UPDATE landings SET verification_id = ? WHERE id = ?").run("v-pass", landingId);
  const tip = git(w.repo.localPath, "rev-parse", "HEAD");
  const range = git(w.repo.localPath, "rev-list", "--topo-order", `${shas[0]}^..${tip}`)
    .split("\n")
    .filter((sha) => shas.includes(sha))
    .map((sha) => ({ sha, at: new Date().toISOString(), subject: git(w.repo.localPath, "log", "-1", "--format=%s", sha) }));
  return (await judgeRange(w.product.id, "app", w.bare, range, new Map([["app", { git: w.bare, tip }]]))).map((c) => [c.sha, c.how] as const);
}

describe("merging by squash (AFK-10416)", () => {
  it("merges three commits as one, titled with the landing's what and the ref, its body the subjects and afk's trailers, read as the Do's", async () => {
    const w = await onGitHub({ merge: "checks", method: "squash" });
    const base = w.ghMain();
    const { opened, pr } = await threeOpen(w, "AFK-70", "squash");
    expect(gh.state.pull(w.ghRepo, pr.number).body).toMatch(/afk merges it by squash once the repo's rules and every check on it pass\./);
    expect(await merges(opened, later)).toBe("landed");
    const done = await row(opened.id);
    const main = w.ghMain();
    expect(done.landedSha).toBe(main);
    // One commit on main, onto the checked base.
    expect(git(w.ghRepo.dir, "rev-list", "--parents", "-n", "1", main)).toBe(`${main} ${base}`);
    const message = git(w.ghRepo.dir, "log", "-1", "--format=%B", main);
    const [title, , ...body] = message.split("\n");
    expect(title).toBe("land squash (AFK-70)");
    expect(body.slice(0, 3)).toEqual(["* Add a (AFK-70)", "* Add b (AFK-70)", "* Add c (AFK-70)"]);
    expect(message).toContain("Afk-Todo: AFK-70");
    expect(message).toContain(`Afk-Session: ${done.sessionId}`);
    expect(pullOf(done.result)!.landed).toEqual([main]);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(main);
    expect(await judged(w, done.id, [main])).toEqual([[main, "do"]]);
  });

  it("is an unchecked merge where a person's commit is squashed in with it, and ends merged with no landed_sha", async () => {
    const w = await onGitHub({ merge: "checks", method: "squash" });
    const { opened, pr } = await threeOpen(w, "AFK-71", "folded");
    // A person adds a commit to afk's pull request and squashes it themselves, before afk looks again.
    await gh.state.push({ repo: w.full, branch: pr.branch, files: { "theirs.txt": "x\n" }, message: "Add theirs", as: "dave" });
    await gh.state.mergeAs({ repo: w.full, pull: pr.number, as: "dave", method: "squash" });
    expect(await merges(opened, later)).toBe("merged");
    const done = await row(opened.id);
    expect(done.landedSha).toBeNull();
    expect(done.result?.unchecked).toMatchObject({ why: expect.stringMatching(/isn't the tree afk checked/), base: pr.base, merged: w.ghMain() });
    expect(pullOf(done.result)!.landed).toBeUndefined();
  });

  it("wakes the Do in GitHub's words where the repo doesn't allow squash merges", async () => {
    const w = await onGitHub({ merge: "checks", method: "squash" }, { methods: { squash: false } });
    const { opened, pr } = await threeOpen(w, "AFK-72", "nosquash");
    expect(await watchLanding(opened, later)).toEqual({ kind: "woke", line: `pull request #${pr.number}: GitHub refused the merge: Squash merges are not allowed on this repository.` });
    expect((await row(opened.id)).state).toBe("failed");
    expect(gh.state.pull(w.ghRepo, pr.number).state).toBe("open");
  });

  it("hands afk's message to GitHub's auto-merge, which squashes with it", async () => {
    const w = await onGitHub({ merge: "auto", method: "squash" }, { autoMerge: true, requiredChecks: ["ci"] });
    for (const f of ["a", "b"]) commit(w.work, `auto-${f}.txt`, `${f}\n`, `Add ${f} (AFK-73)`);
    push(w.bare, w.work, "AFK-73", "auto");
    const opened = await land(w.product.id, "AFK-73", "auto");
    const pr = pullOf(opened.result)!;
    expect(await watchLanding(opened)).toMatchObject({ kind: "waiting", why: expect.stringMatching(/^afk turned on auto-merge by squash/) });
    expect(gh.state.pull(w.ghRepo, pr.number).autoMerge).toMatchObject({ method: "squash", title: "land auto (AFK-73)" });
    await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
    expect(await merges(await row(opened.id))).toBe("landed");
    const message = git(w.ghRepo.dir, "log", "-1", "--format=%B", w.ghMain());
    expect(message.split("\n")[0]).toBe("land auto (AFK-73)");
    expect(message).toContain(`Afk-Session: ${opened.sessionId}`);
  });
});

describe("merging by a merge commit (AFK-10416)", () => {
  it("writes afk's message on the merge commit, and records it and the commits it brought, all read as the Do's", async () => {
    const w = await onGitHub({ merge: "checks", method: "merge" });
    const base = w.ghMain();
    const { opened, pr } = await threeOpen(w, "AFK-74", "merge");
    expect(await merges(opened, later)).toBe("landed");
    const done = await row(opened.id);
    const main = w.ghMain();
    expect(done.landedSha).toBe(main);
    expect(git(w.ghRepo.dir, "rev-list", "--parents", "-n", "1", main)).toBe(`${main} ${base} ${pr.head}`);
    const message = git(w.ghRepo.dir, "log", "-1", "--format=%B", main);
    expect(message.split("\n")[0]).toBe("land merge (AFK-74)");
    expect(message).toContain("* Add b (AFK-74)");
    expect(message).toContain(`Afk-Session: ${done.sessionId}`);
    expect(pullOf(done.result)!.landed).toEqual([...pr.commits, main]);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(main);
    const how = await judged(w, done.id, [...pr.commits, main]);
    expect(how).toHaveLength(4);
    expect(how.every(([, h]) => h === "do")).toBe(true);
  });

  it("is an unchecked merge where its second parent isn't the checked head, even with the same tree", async () => {
    const w = await onGitHub({ merge: "checks", method: "merge" });
    const { opened, pr } = await threeOpen(w, "AFK-75", "empty");
    // A person's commit that changes nothing, merged in by them: the tree is the checked head's, the second parent isn't.
    const theirs = await gh.state.push({ repo: w.full, branch: pr.branch, files: {}, message: "Nothing at all", as: "dave" });
    expect(git(w.ghRepo.dir, "rev-parse", `${theirs}^{tree}`)).toBe(git(w.ghRepo.dir, "rev-parse", `${pr.head}^{tree}`));
    await gh.state.mergeAs({ repo: w.full, pull: pr.number, as: "dave", method: "merge" });
    expect(await merges(opened, later)).toBe("merged");
    const done = await row(opened.id);
    expect(done.landedSha).toBeNull();
    expect(done.result?.unchecked).toMatchObject({ why: `${w.ghMain().slice(0, 7)} on main merged ${theirs.slice(0, 7)}, not ${pr.head.slice(0, 7)}, the head afk checked` });
  });

  it("is an unchecked merge where main moved under it just before the merge", async () => {
    const w = await onGitHub({ merge: "checks", method: "merge" });
    const { opened, pr } = await threeOpen(w, "AFK-76", "race");
    await gh.state.race({ repo: w.full, files: { "race.txt": "r\n" }, message: "Raced in", as: "dave" });
    expect(await merges(opened, later)).toBe("merged");
    expect((await row(opened.id)).result?.unchecked).toMatchObject({ why: expect.stringMatching(/not onto .*, the main afk's gates last ran on/), base: pr.base, cause: { kind: "moved" } });
  });
});
