/**
 * Landing through pull requests as afk's GitHub App (AFK-10418), against
 * the GitHub stand-in (AFK-10410), which holds the App and an installation
 * the client claimed: the pull request opened as the App's bot, its body
 * naming the App and its record whom; watched and merged once a check passes
 * and a person approves; brought up to date where main moved; and the Do's
 * reply posted as the App. The App's REST and git go to the stand-in as a
 * tier's do, through `github-stub.json`'s `standIn`.
 *
 * One of the lander's test files (AFK-4132): the stand-ins every one of
 * them opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { landingEnd } from "./landing-wait";
import { forgetInstallations, PULL_TOKEN_PERMISSIONS } from "./git-of-record";
import { pullOf } from "./pull-requests/record";
import { forgetConditionalReads } from "./pull-requests/github";
import { CHECKS_BY_REBASE, pullRequestsRefusal } from "./pull-requests/setting";
import { watchLanding } from "./pull-requests/watch";
import { holdLanding, requestLanding } from "./lander";
import { landingsInFlight } from "./lander-sweep";
import { pullReplyTools } from "./tools/pull-reply";
import { commit, git, land, leftMoved, push, verifyRound, world } from "./lander-testing";
import { ask, later, merges, requeueing, triesOf, until } from "./lander-pulls-testing";
import { githubStandIn, type GitHubStandIn } from "../../scripts/github-stand-in/server";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
const { gitOfRecord, sandbox } = await vi.hoisted(async () => await import("./lander-stand-ins"));
// Which installation reaches each product's repo, as the land use that names it would (AFK-9812).
const reaches = vi.hoisted(() => new Map<string, { owner: string; repo: string; installationId: number }>());
// The client's land uses where a case reads the repo's route as afk does, through the real `recordRoute` and the App's installations as GitHub lists them (AFK-10980).
const lands = vi.hoisted(() => ({ uses: null as null | { installationId: number; owner: string; repos: string[] }[] }));
// What a case does as the landing's step goes to GitHub, before the pull request's route is read (AFK-10980).
const atPush = vi.hoisted(() => ({ then: null as null | (() => void) }));

vi.setConfig({ testTimeout: 60_000 });

const APP = { appId: 9, slug: "afk-fixture", name: "afk fixture", owner: null };
vi.mock("./git-of-record", async (actual) => {
  const real = await actual<typeof import("./git-of-record")>();
  const stood = (await import("./lander-stand-ins")).gitOfRecordStandIn(real);
  // The App the lander reads is the tier's stand-in App (`github-stub.json`), whose name the pull request's body gives, and its installations are the stand-in's, as GitHub lists them.
  return {
    ...stood,
    readApp: real.readApp,
    readAppReady: real.readAppReady,
    installations: real.installations,
    recordRoute: (...a: Parameters<typeof real.recordRoute>) => (lands.uses ? real.recordRoute(...a) : stood.recordRoute(a[0] as never, a[1], a[2], a[3] as never[])),
  };
});
vi.mock("./connections/app-routes", async (actual) => ({
  ...(await import("./lander-stand-ins")).appRoutesStandIn(await actual()),
  readAppRoutes: async () => lands.uses ?? [],
  landReach: async (repo: { productId: string }) => {
    const reach = reaches.get(repo.productId);
    if (!reach) throw new Error("no land use of the client's installation names this repo");
    return reach;
  },
}));
vi.mock("./store/bound/landings", async (actual) => {
  const real = await actual<typeof import("./store/bound/landings")>();
  return {
    ...real,
    updateLanding: async (...a: Parameters<typeof real.updateLanding>) => {
      const out = await real.updateLanding(...a);
      if (a[1].step === "pushing to GitHub" && atPush.then) {
        atPush.then();
        atPush.then = null;
      }
      return out;
    },
  };
});
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

const INSTALLATION = 7201;
const GRANTS = { contents: "write", metadata: "read", pull_requests: "write", checks: "read", statuses: "read" };

let gh: GitHubStandIn;
beforeAll(async () => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) delete process.env[name];
  gh = await githubStandIn();
  gh.state.addApp({ slug: APP.slug, name: APP.name });
  gh.state.addInstallation({ id: INSTALLATION, owner: "acme", selection: "all", permissions: GRANTS });
  // Another repo on the owner, so the installations' reading, which mints for every repo the installation reaches, never mints for one alone.
  await gh.state.addRepo({ repo: "acme/elsewhere" });
  // A tier's stand-in world, naming the GitHub stand-in: the App's tokens, calls and git go there.
  process.env.AFK_TIER = "1";
  writeFileSync(path.join(sandbox.home, "github-stub.json"), JSON.stringify({ app: APP, installations: [], standIn: gh.origin }));
});
afterAll(async () => {
  delete process.env.AFK_TIER;
  await gh.close();
});

/** A world whose repo afk's App lands, moved onto a stand-in repo on the installation's owner holding afk's main, where main needs one approval, landing through pull requests by rebase. */
async function asApp(rules: { dismissStaleApprovals?: boolean } = {}, set = true) {
  const w = await world();
  const name = `app-${Math.random().toString(36).slice(2, 8)}`;
  const full = `acme/${name}`;
  const ghRepo = await gh.state.addRepo({ repo: full, rules: { requiredApprovals: 1, ...rules } });
  execFileSync("git", ["push", "-q", "-f", ghRepo.dir, "HEAD:refs/heads/main"], { cwd: w.repo.localPath });
  await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: `https://github.com/${full}` });
  // The App lands it: its record is the stand-in's repo, which the lander reads main from as the App.
  gitOfRecord.app.set(w.repo.localPath, { refuse: null, pushed: [], record: ghRepo.dir });
  reaches.set(w.product.id, { owner: "acme", repo: name, installationId: INSTALLATION });
  onTestFinished(() => void gitOfRecord.app.delete(w.repo.localPath));
  if (set) await storeProducts.updateProductRepo(w.product.id, "app", { pullRequests: CHECKS_BY_REBASE });
  forgetConditionalReads();
  const ghMain = () => git(ghRepo.dir, "rev-parse", "main");
  return { ...w, full, ghRepo, ghMain };
}

const row = async (id: string) => (await storeLandings.getLanding(id))!;

/** Wait while a landing is queued or running again, as one brought up to date is. */
async function inReview(id: string) {
  let up = await row(id);
  for (let i = 0; i < 150 && up.state !== "in_review"; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = await row(id);
  }
  return up;
}

describe("landing through pull requests as afk's GitHub App (AFK-10418)", () => {
  it("walks the criteria's journey: set where the installation grants Pull requests, a pull request the App opens, a person approves, and afk merges", async () => {
    const w = await asApp({}, false);
    // The setting, judged as the Admin's write and the Inbox item's Accept judge it, on the App's route: refused while the installation lacks Checks, naming it.
    const product = async () => (await storeProducts.getProduct(w.product.id))!;
    gh.state.addInstallation({ id: INSTALLATION, owner: "acme", permissions: { ...GRANTS, checks: "none" } });
    expect(await pullRequestsRefusal(await product(), (await product()).repos[0], CHECKS_BY_REBASE)).toMatch(/^afk's GitHub App on acme lacks Checks \(read\), where it holds Checks \(none\)\. app lands through pull requests as the App only where/);
    // Its owner grants it on GitHub, and the setting is taken.
    gh.state.addInstallation({ id: INSTALLATION, owner: "acme", permissions: GRANTS });
    expect(await pullRequestsRefusal(await product(), (await product()).repos[0], CHECKS_BY_REBASE)).toBeNull();
    await storeProducts.updateProductRepo(w.product.id, "app", { pullRequests: CHECKS_BY_REBASE });
    const before = w.ghMain();
    commit(w.work, "a.txt", "a\n", "Add a (AFK-50)");
    push(w.bare, w.work, "AFK-50", "app");
    const opened = await land(w.product.id, "AFK-50", "app");
    expect(opened.state).toBe("in_review");
    const pr = pullOf(opened.result)!;
    expect(pr).toMatchObject({ number: 1, branch: "s/AFK-50/app", base: before, by: { kind: "app", app: "afk fixture", owner: "acme" } });
    expect(opened.result?.opened).toBe(`opened pull request #1 on GitHub: ${gh.origin}/${w.full}/pull/1`);
    // Authored by the App's bot, its body naming the App, and its branch pushed as the App; main on GitHub hasn't moved.
    const pull = gh.state.pull(w.ghRepo, 1);
    expect(pull.user.login).toBe("afk-fixture[bot]");
    expect(pull.body).toMatch(/^Opened by afk for AFK-50, through afk's GitHub App afk fixture on acme\. afk merges it by rebase once the repo's rules and every check on it pass\.\n\n- Add a \(AFK-50\)$/);
    expect(git(w.ghRepo.dir, "rev-parse", "s/AFK-50/app")).toBe(pr.head);
    expect(w.ghMain()).toBe(before);
    // Every call went with a token minted for the installation, never one of a person's: for this repo alone, with only what the mode uses
    // (the Security lead's answer), and the landing's row, which a session reads, holds none of them.
    expect(gh.seen).toContain(`POST /api/v3/app/installations/${INSTALLATION}/access_tokens 201`);
    const minted = [...gh.state.tokens].filter(([, t]) => t.installation === INSTALLATION && t.repos?.length === 1 && t.repos[0] === w.full.split("/")[1]);
    expect(minted.length).toBeGreaterThan(0);
    for (const [token, t] of minted) {
      expect(t).toMatchObject({ login: "afk-fixture[bot]", repos: [w.full.split("/")[1]], permissions: PULL_TOKEN_PERMISSIONS });
      expect(JSON.stringify(await row(opened.id))).not.toContain(token);
    }

    // Watched as the App: it waits for a check and an approval, and merges once both are in.
    await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
    expect(await watchLanding(await row(opened.id), later)).toMatchObject({ kind: "waiting", why: expect.stringMatching(/may merge/) });
    await gh.state.review({ repo: w.full, pull: pr.number, as: "carol", state: "APPROVED" });
    expect(await merges(await row(opened.id), later)).toBe("landed");
    const done = await row(opened.id);
    expect(done.landedSha).toBe(w.ghMain());
    expect(gh.state.pull(w.ghRepo, pr.number)).toMatchObject({ merged: true });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(done.landedSha);
    expect(landingEnd(done)).toEqual({ kind: "ended", outcome: "landed", landed: done.landedSha });
    // The App deletes the branch it pushed.
    await vi.waitFor(() => expect(git(w.ghRepo.dir, "for-each-ref", "--format=%(refname)", "refs/heads/s/")).toBe(""), { timeout: 10_000, interval: 50 });
  });

  it("brings its pull request up to date as the App where main moved, and merges it", async () => {
    const w = await asApp({ dismissStaleApprovals: true });
    commit(w.work, "j.txt", "j\n", "Add j (AFK-51)");
    push(w.bare, w.work, "AFK-51", "first");
    const opened = await land(w.product.id, "AFK-51", "first");
    const pr = pullOf(opened.result)!;
    await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: pr.number, as: "carol", state: "APPROVED" });
    // A commit lands on main there, through no pull request of afk's; afk's main follows it, and the pull request is brought up to date.
    await gh.state.push({ repo: w.full, branch: "main", files: { "theirs.txt": "a person's\n" }, message: "A person's commit on main", as: "dave" });
    const mainNow = w.ghMain();
    expect(await watchLanding(await row(opened.id), later)).toEqual({ kind: "updating", why: `main on GitHub moved to ${mainNow.slice(0, 7)}` });
    const up = await inReview(opened.id);
    expect(up.state).toBe("in_review");
    const again = pullOf(up.result)!;
    expect(again).toMatchObject({ number: pr.number, base: mainNow, by: { kind: "app" } });
    expect(git(w.ghRepo.dir, "rev-parse", again.branch)).toBe(again.head);
    await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: pr.number, as: "carol", state: "APPROVED" });
    expect(await merges(up, later)).toBe("landed");
    expect(git(w.ghRepo.dir, "log", "--format=%s", "-2", "main").split("\n")).toEqual(["Add j (AFK-51)", "A person's commit on main"]);
  });

  it("posts the Do's reply as the App, opening with afk and its todo", async () => {
    const w = await asApp();
    const todo = await storeTodoWrites.createTodo(w.product.id, "Basket totals round VAT per line", { creator: "human" });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    commit(w.work, "vat.ts", "export const vat = 0.2;\n", `Basket totals round VAT per line (${todo.ref})`);
    push(w.bare, w.work, todo.ref, "vat");
    await verifyRound(w.product, todo, session.id, "vat");
    const req = { productId: w.product.id, repoName: "app", sessionId: session.id, ref: todo.ref, todoRef: todo.ref, branch: "vat" };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: "land vat", paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    const opened = (await holdLanding(second.landing.id, 60_000))!;
    const pr = pullOf(opened.result)!;
    await gh.state.comment({ repo: w.full, pull: pr.number, as: "carol", body: "Why per line rather than per basket?" });
    const [tool] = pullReplyTools({ productId: w.product.id, sessionId: session.id });
    const said = JSON.parse((await (tool.run as (a: object) => Promise<unknown>)({ repo: "app", pull_request: pr.number, body: "Per line matches the receipts the tills print." })) as string) as { posted: boolean };
    expect(said.posted).toBe(true);
    const reply = gh.state.pull(w.ghRepo, pr.number).comments.at(-1)!;
    expect(reply.user.login).toBe("afk-fixture[bot]");
    expect(reply.body).toBe(`**afk, for ${todo.ref}:**\n\nPer line matches the receipts the tills print.`);
  });
});

describe("GitHub's own fault as afk acts as its App (AFK-10980)", () => {
  const MINT = `/app/installations/${INSTALLATION}/access_tokens`;

  it("holds the repo's queue where minting the App's token is answered 503, and opens the pull request once GitHub answers", async () => {
    requeueing(10 * 60_000, 300);
    const w = await asApp();
    gh.state.fault({ on: "app", method: "POST", path: MINT, status: 503 });
    commit(w.work, "m.txt", "m\n", "Add m (AFK-70)");
    push(w.bare, w.work, "AFK-70", "mint");
    const id = await ask(w.product.id, "AFK-70", "mint");
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    expect(triesOf(opened)).toEqual([expect.objectContaining({ kind: "github", error: expect.stringMatching(/Minting the App's installation token failed: GitHub said 503 Server Error\. That was GitHub's fault, not your change's/) })]);
    expect(gh.state.pull(w.ghRepo, pullOf(opened.result)!.number).state).toBe("open");
  });

  it("holds the repo's queue where minting the App's token never answers", async () => {
    requeueing(10 * 60_000, 300);
    const w = await asApp();
    gh.state.fault({ on: "app", method: "POST", path: MINT, drop: true });
    commit(w.work, "n.txt", "n\n", "Add n (AFK-71)");
    push(w.bare, w.work, "AFK-71", "dropped");
    const id = await ask(w.product.id, "AFK-71", "dropped");
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    expect(triesOf(opened)).toEqual([expect.objectContaining({ kind: "github", error: expect.stringMatching(/POST \S+\/access_tokens: GitHub wasn't reached/) })]);
  });

  it("ends the landing at once, naming why, where GitHub says the App's installation is gone", async () => {
    requeueing(10 * 60_000, 300);
    const w = await asApp();
    gh.state.fault({ on: "app", method: "POST", path: MINT, status: 404, said: "Not Found" });
    commit(w.work, "g.txt", "g\n", "Add g (AFK-72)");
    push(w.bare, w.work, "AFK-72", "gone");
    const id = await ask(w.product.id, "AFK-72", "gone");
    const ended = await until(id, (l) => expect(l.state).toBe("failed"));
    expect(ended.result?.infrastructure).toBeUndefined();
    expect(triesOf(ended)).toEqual([]);
    expect(String(ended.result?.error)).toMatch(/^the pull request on GitHub wasn't opened, so nothing landed: .*Minting the App's installation token failed: GitHub said 404 Not Found$/);
  });

  it("never reads a repo the App lands as its own where GitHub answers the installations read 503, at the turn's start or at the pull request", async () => {
    requeueing(10 * 60_000, 300);
    const w = await asApp();
    // The real route: the client's land use names the repo, no token connection does, and the App's installations are read from GitHub afresh.
    lands.uses = [{ installationId: INSTALLATION, owner: "acme", repos: [w.full.split("/")[1].toLowerCase()] }];
    onTestFinished(() => void (lands.uses = null));
    forgetInstallations();
    const LIST = "/app/installations?";
    gh.state.fault({ on: "app", method: "GET", path: LIST, status: 503 });
    // Read again as the pull request's route is, which a reading the turn's start left would otherwise answer.
    atPush.then = () => {
      forgetInstallations();
      gh.state.fault({ on: "app", method: "GET", path: LIST, status: 503 });
    };
    onTestFinished(() => void (atPush.then = null));
    commit(w.work, "i.txt", "i\n", "Add i (AFK-73)");
    push(w.bare, w.work, "AFK-73", "listed");
    const id = await ask(w.product.id, "AFK-73", "listed");
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    const tries = triesOf(opened);
    expect(tries.map((t) => t.kind)).toEqual(["lander", "github"]);
    expect(tries[0].error).toMatch(/^Listing the App's installations failed: GitHub said 503 Server Error: the lander's own step failed/);
    expect(tries[1].error).toMatch(/^the pull request on GitHub wasn't opened, so nothing landed: Listing the App's installations failed: GitHub said 503 Server Error\. That was GitHub's fault/);
    expect(pullOf(opened.result)).toMatchObject({ by: { kind: "app" } });
  });

  it("holds the queue of a landing resumed after it moved main where GitHub answers the installations read 503, and pushes once GitHub answers (AFK-11218)", async () => {
    requeueing(10 * 60_000, 300);
    const w = await asApp({}, false);
    lands.uses = [{ installationId: INSTALLATION, owner: "acme", repos: [w.full.split("/")[1].toLowerCase()] }];
    onTestFinished(() => void (lands.uses = null));
    const before = w.ghMain();
    const left = await leftMoved(w, "AFK-74", "resumed");
    forgetInstallations();
    gh.state.fault({ on: "app", method: "GET", path: "/app/installations?", status: 503 });
    expect((await landingsInFlight.takeOver()).resumed).toBeGreaterThanOrEqual(1);
    const held = await until(left.id, (l) => expect(triesOf(l)).toHaveLength(1));
    expect(held).toMatchObject({ landedSha: left.tip });
    expect(w.ghMain()).toBe(before);
    const done = (await holdLanding(left.id, 30_000))!;
    expect(done).toMatchObject({ state: "landed", landedSha: left.tip });
    expect(triesOf(done)).toEqual([expect.objectContaining({ kind: "lander", error: expect.stringMatching(/^Listing the App's installations failed: GitHub said 503 Server Error: the lander's own step failed, not your change/) })]);
    expect(w.ghMain()).toBe(left.tip);
  });

  it("says, where the bound sends a resumed landing back on that fault, that afk's main carries its change and nothing is the Do's to fix (AFK-11218)", async () => {
    requeueing(0, 100);
    const w = await asApp({}, false);
    lands.uses = [{ installationId: INSTALLATION, owner: "acme", repos: [w.full.split("/")[1].toLowerCase()] }];
    onTestFinished(() => void (lands.uses = null));
    const left = await leftMoved(w, "AFK-75", "bound");
    forgetInstallations();
    const fault = gh.state.fault({ on: "app", method: "GET", path: "/app/installations?", status: 503, times: 50 });
    onTestFinished(() => void (fault.left = 0));
    await landingsInFlight.takeOver();
    const ended = (await holdLanding(left.id, 30_000))!;
    expect(ended).toMatchObject({ state: "failed", landedSha: null, result: { infrastructure: "lander" } });
    expect(String(ended.result?.error)).toMatch(/^Listing the App's installations failed: GitHub said 503 Server Error: the lander's own step failed, not your change\. An earlier run of this landing put your change on afk's main before afk restarted, so it is there already, and the git of record gets it with the next push there, which any later landing on this repo makes\. There is nothing to fix\.$/);
    // afk's main still carries the change, as the words say.
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(left.tip);
  });
});

