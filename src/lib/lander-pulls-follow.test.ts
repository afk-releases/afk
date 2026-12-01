/**
 * afk's main follows main on GitHub for a repo that lands through pull
 * requests (AFK-10413), against the GitHub stand-in (AFK-10410): a person's
 * push straight to main is followed and recorded as a commit afk didn't
 * land, open pull request or none; a main afk can't fast-forward to stops
 * the repo's landings naming both tips; a landing waiting its turn that now
 * conflicts ends early; and `judgeRange` reads as `do` only the exact
 * commits a checked landing recorded.
 *
 * One of the lander's test files (AFK-4132): the stand-ins every one of
 * them opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import type { HostRoute } from "./git-hosts";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import { foreignCommitsSince } from "./store/bound/foreign-commits";
import { catchUpMain, holdLanding, requestLanding } from "./lander";
import { forgetConditionalReads } from "./pull-requests/github";
import { CHECKS_BY_REBASE } from "./pull-requests/setting";
import { pullOf } from "./pull-requests/record";
import { followMain, watchPullRequests } from "./pull-requests/watch";
import { checkDrift } from "./lander-sweep";
import { recordKillSwitch } from "./kill-switch";
import { judgeRange } from "./delivery/verified";
import { connection } from "./store/bound/connection";
import type { OpsTell } from "./ops-tell";
import type { Landing } from "./domain/chrome-status";
import { commit, fakePlace, git, land, push, world } from "./lander-testing";
import { merges } from "./lander-pulls-testing";
import { githubStandIn, type GitHubStandIn } from "../../scripts/github-stand-in/server";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
const { gitHosts } = await vi.hoisted(async () => await import("./lander-stand-ins"));

vi.setConfig({ testTimeout: 60_000 });

vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));
// A test may hold the next write of the record until it lets go, to force the follow and the settle to interleave (AFK-10413's Verify, F2).
const recordGate = vi.hoisted(() => ({ hold: null as null | { reached: () => void; held: Promise<void> } }));
vi.mock("./store/bound/foreign-commits", async (actual) => {
  const real = await actual<typeof import("./store/bound/foreign-commits")>();
  return {
    ...real,
    recordForeignCommits: async (...a: Parameters<typeof real.recordForeignCommits>) => {
      const hold = recordGate.hold;
      if (hold) {
        recordGate.hold = null;
        hold.reached();
        await hold.held;
      }
      return real.recordForeignCommits(...a);
    },
  };
});

let gh: GitHubStandIn;
let token: string;
beforeAll(async () => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) delete process.env[name];
  gh = await githubStandIn();
  token = gh.state.addToken({ login: "afk-bot" });
});
afterAll(() => gh.close());

/** Six minutes after now: past the wait for checks to appear. */
const later = { now: () => Date.now() + 6 * 60_000 };

/**
 * Before any commit the tests make: git stamps a commit with the host's own
 * clock, which a run with the test's clock moved doesn't move, so a window
 * read from Date.now() could leave them out (clock-skew, rule 2.2). The
 * popover's 30 days are the route's, and the store test reads the window.
 */
const EVER = () => "2000-01-01T00:00:00.000Z";

/** A world whose repo lands through pull requests on a stand-in repo holding afk's main, as lander-pulls.test.ts makes it. */
async function onGitHub(files: Record<string, string> = {}, place = fakePlace()) {
  const w = await world(files, place);
  const name = `app-${Math.random().toString(36).slice(2, 8)}`;
  const full = `acme/${name}`;
  const ghRepo = await gh.state.addRepo({ repo: full, rules: { requiredApprovals: 1 } });
  execFileSync("git", ["push", "-q", "-f", ghRepo.dir, "HEAD:refs/heads/main"], { cwd: w.repo.localPath });
  await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: gh.gitUrl(full), pullRequests: CHECKS_BY_REBASE });
  const route: HostRoute = {
    id: "h",
    connectionId: "k",
    clientId: "c",
    clientName: "Acme",
    name: "stand-in",
    purpose: "land",
    productId: null,
    host: "127.0.0.1",
    repos: [full],
    kind: "token",
    credentialRef: "unused",
    credential: { kind: "token", user: null, token },
    pin: null,
    fixture: true,
  };
  gitHosts.list = [route];
  onTestFinished(() => void (gitHosts.list = []));
  forgetConditionalReads();
  const ghMain = () => git(ghRepo.dir, "rev-parse", "main");
  const afkMain = () => git(w.repo.localPath, "rev-parse", "HEAD");
  const repoNow = async () => (await storeProducts.getProduct(w.product.id))!.repos[0];
  const productNow = async () => (await storeProducts.getProduct(w.product.id))!;
  return { ...w, full, ghRepo, ghMain, afkMain, repoNow, productNow };
}

type OnGitHub = Awaited<ReturnType<typeof onGitHub>>;

/** A landing's row as it stands. */
const row = async (id: string) => (await storeLandings.getLanding(id))!;

/** `land` from a given session, waiting for it to end or open its pull request. */
async function landAs(productId: string, sessionId: string, ref: string, branch: string): Promise<Landing> {
  const req = { productId, repoName: "app", sessionId, ref, todoRef: ref, branch };
  const first = await requestLanding(req);
  if (!("preview" in first)) throw new Error("the first call should only preview");
  const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
  if (!("landing" in second)) throw new Error("the confirming call should land");
  return (await holdLanding(second.landing.id, 60_000))!;
}

/** A pull request checked and approved, then merged by the watch as a checked landing carrying a Verify pass. */
async function mergedChecked(w: OnGitHub, opened: Landing): Promise<Landing> {
  const pr = pullOf(opened.result)!;
  await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
  await gh.state.review({ repo: w.full, pull: pr.number, as: "carol", state: "APPROVED" });
  expect(await merges(await row(opened.id), later)).toBe("landed");
  await connection.db.prepare("UPDATE landings SET verification_id = ? WHERE id = ?").run("v-pass", opened.id);
  return row(opened.id);
}

/** Main's commits on afk's remote from `from` (exclusive) to its tip, newest first, as a range reads them. */
function rangeOf(w: OnGitHub, from: string) {
  return git(w.bare, "log", "--format=%H%x1f%s", `${from}..main`)
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, subject] = line.split("\x1f");
      return { sha, subject, at: new Date().toISOString() };
    });
}

async function judged(w: OnGitHub, from: string) {
  const range = rangeOf(w, from);
  const out = await judgeRange(w.product.id, "app", w.bare, range, new Map([["app", { git: w.bare, tip: git(w.bare, "rev-parse", "main") }]]));
  return Object.fromEntries(out.map((c) => [c.subject, c.how]));
}

describe("afk's main follows main on GitHub (AFK-10413)", () => {
  it("follows a person's push straight to main with no pull request open, recording it as a commit afk didn't land", async () => {
    const w = await onGitHub();
    const before = w.afkMain();
    expect(await followMain(w.product, await w.repoNow())).toBeNull();
    const sha = await gh.state.push({ repo: w.full, branch: "main", files: { "hotfix.txt": "fixed\n" }, message: "Hotfix by hand\n", as: "dave" });
    const followed = await followMain(w.product, await w.repoNow());
    expect(followed).toMatchObject({ state: "followed", from: before, to: sha, commits: [{ sha, subject: "Hotfix by hand" }] });
    // The checkout and afk's remote both.
    expect(w.afkMain()).toBe(sha);
    expect(git(w.bare, "rev-parse", "main")).toBe(sha);
    const record = await foreignCommitsSince(w.product.id, "app", EVER());
    expect(record).toMatchObject({ count: 1, newest: [{ sha, subject: "Hotfix by hand", author: expect.stringMatching(/^dave /) }] });
    // Nothing more to follow, and nothing counted twice.
    expect(await followMain(w.product, await w.repoNow())).toBeNull();
    expect((await foreignCommitsSince(w.product.id, "app", EVER())).count).toBe(1);
  });

  it("follows from the watch's tick, which never waits on the follow", async () => {
    const w = await onGitHub();
    const sha = await gh.state.push({ repo: w.full, branch: "main", files: { "tick.txt": "t\n" }, message: "Pushed by hand\n", as: "dave" });
    await watchPullRequests(later);
    for (let i = 0; i < 100 && w.afkMain() !== sha; i++) await new Promise((r) => setTimeout(r, 100));
    expect(w.afkMain()).toBe(sha);
  });

  it("follows nothing while the kill switch is thrown, and follows once it lifts", async () => {
    const w = await onGitHub();
    const before = w.afkMain();
    const sha = await gh.state.push({ repo: w.full, branch: "main", files: { "ks.txt": "k\n" }, message: "During the switch\n", as: "dave" });
    await recordKillSwitch({ act: "engage", person: null, why: "a test throws it" });
    try {
      expect(await followMain(w.product, await w.repoNow())).toMatchObject({ state: "stopped", why: expect.stringMatching(/kill switch/i) });
      expect(w.afkMain()).toBe(before);
      expect((await foreignCommitsSince(w.product.id, "app", EVER())).count).toBe(0);
    } finally {
      await recordKillSwitch({ act: "release", person: null, why: "the test lifts it" });
    }
    expect(await followMain(w.product, await w.repoNow())).toMatchObject({ state: "followed", to: sha });
  });

  it("follows the commits of an unchecked merge, records them, and the next landing goes on", async () => {
    const w = await onGitHub();
    commit(w.work, "g.txt", "g\n", "Add g (AFK-35)");
    push(w.bare, w.work, "AFK-35", "race");
    const opened = await land(w.product.id, "AFK-35", "race");
    const pr = pullOf(opened.result)!;
    await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: pr.number, as: "carol", state: "APPROVED" });
    await gh.state.race({ repo: w.full, as: "dave" });
    expect(await merges(opened, later)).toBe("merged");
    // The next landing follows main on GitHub first, taking both commits as ones afk didn't land, and opens its pull request.
    commit(w.work, "h.txt", "h\n", "Add h (AFK-36)");
    push(w.bare, w.work, "AFK-36", "after");
    const next = await land(w.product.id, "AFK-36", "after");
    expect(next.state).toBe("in_review");
    expect(w.afkMain()).toBe(w.ghMain());
    expect(pullOf(next.result)!.base).toBe(w.ghMain());
    const record = await foreignCommitsSince(w.product.id, "app", EVER());
    expect(record.count).toBe(2);
    expect(record.newest.map((c) => c.subject).sort()).toEqual(["A push to main during the merge", "Add g (AFK-35)"]);
    // catch_up_main is no longer refused: afk's main is aligned.
    expect(await catchUpMain(w.product, await w.repoNow())).toMatchObject({ state: "aligned" });
  });

  it("catch_up_main does the same follow at once, recording what it took", async () => {
    const w = await onGitHub();
    const sha = await gh.state.push({ repo: w.full, branch: "main", files: { "cu.txt": "c\n" }, message: "Caught up\n", as: "dave" });
    expect(await catchUpMain(w.product, await w.repoNow())).toMatchObject({ state: "caught_up", to: sha, count: 1, commits: [{ sha, subject: "Caught up" }] });
    expect(w.afkMain()).toBe(sha);
    expect((await foreignCommitsSince(w.product.id, "app", EVER())).count).toBe(1);
  });

  it("stops the repo's landings on a main afk can't fast-forward to, naming both tips, and tells the ops manager once", async () => {
    const w = await onGitHub();
    const base = w.ghMain();
    await gh.state.push({ repo: w.full, branch: "main", files: { "one.txt": "1\n" }, message: "First by hand\n", as: "dave" });
    await followMain(w.product, await w.repoNow());
    const afk = w.afkMain();
    // A force-push there: main goes back, and a different commit goes on.
    git(w.ghRepo.dir, "update-ref", "refs/heads/main", base);
    const rewritten = await gh.state.push({ repo: w.full, branch: "main", files: { "two.txt": "2\n" }, message: "Rewritten\n", as: "dave" });
    const told: string[] = [];
    const tell: OpsTell = async (_p, _how, say, settled) => {
      const said = await say("live");
      if (!said) return { dropped: true };
      told.push(String(said.message));
      await settled({ told: "live" });
      return { told: "live" };
    };
    await checkDrift(w.product, await w.repoNow(), tell);
    await checkDrift(w.product, await w.repoNow(), tell);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^afk's main for .*'s app can't follow main on GitHub\. app's main on GitHub \(at [0-9a-f]{7}\) isn't afk's main \(at [0-9a-f]{7}\) plus commits/);
    // The watch's follow reads the same, moves nothing, and raises nothing told already.
    expect(await followMain(w.product, await w.repoNow())).toMatchObject({ state: "diverged", drift: { record: rewritten, main: afk, catchUp: false } });
    expect(w.afkMain()).toBe(afk);

    commit(w.work, "x.txt", "x\n", "Add x (AFK-50)");
    push(w.bare, w.work, "AFK-50", "stopped");
    const stopped = await land(w.product.id, "AFK-50", "stopped");
    expect(stopped.state).toBe("failed");
    expect(stopped.result?.error).toBe(
      `app's main on GitHub (at ${rewritten.slice(0, 7)}) isn't afk's main (at ${afk.slice(0, 7)}) plus commits, so afk's main can't fast-forward to it: main there was rewritten, by a force-push say. afk follows main on GitHub only by fast-forward, so the lander stops rather than force or follow it. Nothing landed, and main didn't move. A person decides which main stands: put it to your ops manager, naming both tips.`,
    );
  });

  it("doesn't raise a main it can follow to the ops manager", async () => {
    const w = await onGitHub();
    await gh.state.push({ repo: w.full, branch: "main", files: { "f.txt": "f\n" }, message: "By hand\n", as: "dave" });
    const told: string[] = [];
    const tell: OpsTell = async (_p, _how, say) => {
      const said = await say("live");
      if (said) told.push(String(said.message));
      return { told: "live" };
    };
    expect(await checkDrift(w.product, await w.repoNow(), tell)).toBeNull();
    expect(told).toEqual([]);
  });

  it("settles a checked merge that a follow took first: it lands, and its commits leave the record", async () => {
    const w = await onGitHub();
    commit(w.work, "m.txt", "m\n", "Add m (AFK-51)");
    push(w.bare, w.work, "AFK-51", "first");
    const opened = await land(w.product.id, "AFK-51", "first");
    const pr = pullOf(opened.result)!;
    await gh.state.review({ repo: w.full, pull: pr.number, as: "erin", state: "APPROVED" });
    // A person merges it on GitHub, and the follow reads main before the watch reads the pull request.
    await gh.state.mergeAs({ repo: w.full, pull: pr.number, as: "carol", method: "rebase", sha: pr.head });
    expect(await followMain(w.product, await w.repoNow())).toMatchObject({ state: "followed" });
    expect((await foreignCommitsSince(w.product.id, "app", EVER())).count).toBe(1);
    expect(await merges(await row(opened.id))).toBe("landed");
    const done = await row(opened.id);
    expect(done.landedSha).toBe(w.ghMain());
    expect(w.afkMain()).toBe(w.ghMain());
    expect((await foreignCommitsSince(w.product.id, "app", EVER())).count).toBe(0);
  });

  it("leaves a checked landing's commits out of the record when a follow read it in review and wrote after its settle", async () => {
    const w = await onGitHub();
    commit(w.work, "n.txt", "n\n", "Add n (AFK-54)");
    push(w.bare, w.work, "AFK-54", "race");
    const opened = await land(w.product.id, "AFK-54", "race");
    const pr = pullOf(opened.result)!;
    await gh.state.review({ repo: w.full, pull: pr.number, as: "erin", state: "APPROVED" });
    await gh.state.mergeAs({ repo: w.full, pull: pr.number, as: "carol", method: "rebase", sha: pr.head });
    // The follow reads the landings while this one is in review, then waits at its write.
    let reached!: () => void;
    let release!: () => void;
    const atWrite = new Promise<void>((r) => (reached = r));
    recordGate.hold = { reached, held: new Promise<void>((r) => (release = r)) };
    const following = followMain(w.product, await w.repoNow());
    await atWrite;
    // The settle runs in between: it follows, lands, and takes its commits out of a record that doesn't hold them yet.
    expect(await merges(await row(opened.id))).toBe("landed");
    expect((await foreignCommitsSince(w.product.id, "app", EVER())).count).toBe(0);
    release();
    await following;
    // The follow's write came last, and its own read of the landings again took the commits back out.
    expect((await foreignCommitsSince(w.product.id, "app", EVER())).count).toBe(0);
    expect(w.afkMain()).toBe(w.ghMain());
  });

  it("ends a landing waiting its turn that conflicts with the main it follows, before its turn", async () => {
    // The first landing's checks hold until it is let go, so the second waits its turn.
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const at = new Promise<void>((r) => (reached = r));
    const place = fakePlace({
      during: async (ctx) => {
        if (ctx.landingId && ctx.landingId === firstId) {
          reached();
          await held;
        }
      },
    });
    let firstId = "";
    const w = await onGitHub({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n", "shared.txt": "one\ntwo\nthree\n" }, place);
    const start = git(w.work, "rev-parse", "HEAD");
    commit(w.work, "first.txt", "first\n", "First (AFK-52)");
    push(w.bare, w.work, "AFK-52", "first");
    git(w.work, "reset", "-q", "--hard", start);
    commit(w.work, "shared.txt", "one\nMINE\nthree\n", "Mine (AFK-53)");
    push(w.bare, w.work, "AFK-53", "clash");
    const role = await storeSessions.createSession("product", w.product.id, "Role");
    const ask = async (ref: string, branch: string) => {
      const req = { productId: w.product.id, repoName: "app", sessionId: role.id, ref, todoRef: ref, branch };
      const first = await requestLanding(req);
      if (!("preview" in first)) throw new Error("the first call should only preview");
      const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
      if (!("landing" in second)) throw new Error("the confirming call should land");
      return second.landing;
    };
    const first = await ask("AFK-52", "first");
    firstId = first.id;
    await at;
    const second = await ask("AFK-53", "clash");
    expect(second.state).toBe("queued");
    // A person changes the same line on main on GitHub.
    await gh.state.push({ repo: w.full, branch: "main", files: { "shared.txt": "one\nTHEIRS\nthree\n" }, message: "Theirs\n", as: "dave" });
    // The follow doesn't wait for the first landing's turn, and the second ends while the first is still checked.
    expect(await followMain(w.product, await w.repoNow())).toMatchObject({ state: "followed" });
    const ended = await holdLanding(second.id, 30_000);
    expect(ended?.state).toBe("conflict");
    expect(ended?.result).toMatchObject({ caught: "when main moved, before its turn", conflict: { files: ["shared.txt"], met: [{ subject: "Theirs" }] } });
    expect((await row(first.id)).state).toBe("running");
    release();
    expect((await holdLanding(first.id, 30_000))?.state).toBe("in_review");
  });
});

describe("judgeRange on a repo landing through pull requests (AFK-10413)", () => {
  it("reads as do only the commits a checked landing recorded, and a copied Afk-Session trailer pushed straight to main as range, wherever main holds it", async () => {
    const w = await onGitHub();
    const start = w.ghMain();
    const role = await storeSessions.createSession("product", w.product.id, "Role");
    commit(w.work, "a.txt", "a\n", "Add a (AFK-60)");
    push(w.bare, w.work, "AFK-60", "one");
    const one = await mergedChecked(w, await landAs(w.product.id, role.id, "AFK-60", "one"));
    // A commit pushed straight to main, carrying the trailer the same session's commits carry, and then a second landing by that session on top.
    await gh.state.push({ repo: w.full, branch: "main", files: { "forged.txt": "f\n" }, message: `Forged\n\nAfk-Todo: AFK-60\nAfk-Session: ${role.id}\n`, as: "mallory" });
    await followMain(w.product, await w.repoNow());
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", "two", "origin/main");
    commit(w.work, "b.txt", "b\n", "Add b (AFK-60)");
    push(w.bare, w.work, "AFK-60", "two");
    await mergedChecked(w, await landAs(w.product.id, role.id, "AFK-60", "two"));
    expect(one.landedSha).not.toBeNull();
    // The forged commit sits in the stretch ending at the second landing: by trailers alone it would read as the Do's.
    expect(await judged(w, start)).toEqual({ "Add a (AFK-60)": "do", Forged: "range", "Add b (AFK-60)": "do" });
  });

  it("reads the commits of an unchecked merge, a person's commit among them, as range", async () => {
    const w = await onGitHub();
    const start = w.ghMain();
    commit(w.work, "i.txt", "i\n", "Add i (AFK-61)");
    push(w.bare, w.work, "AFK-61", "theirs");
    const opened = await land(w.product.id, "AFK-61", "theirs");
    const pr = pullOf(opened.result)!;
    await connection.db.prepare("UPDATE landings SET verification_id = ? WHERE id = ?").run("v-pass", opened.id);
    await gh.state.push({ repo: w.full, branch: pr.branch, files: { "theirs.txt": "a person's\n" }, message: "A person's commit\n", as: "carol" });
    await gh.state.review({ repo: w.full, pull: pr.number, as: "erin", state: "APPROVED" });
    await gh.state.mergeAs({ repo: w.full, pull: pr.number, as: "carol", method: "rebase" });
    expect(await merges(opened)).toBe("merged");
    expect(await followMain(w.product, await w.repoNow())).toMatchObject({ state: "followed" });
    expect(await judged(w, start)).toEqual({ "Add i (AFK-61)": "range", "A person's commit": "range" });
  });

  it("reads the commits of a merge onto a base afk didn't check as range", async () => {
    const w = await onGitHub();
    const start = w.ghMain();
    commit(w.work, "r.txt", "r\n", "Add r (AFK-62)");
    push(w.bare, w.work, "AFK-62", "race");
    const opened = await land(w.product.id, "AFK-62", "race");
    const pr = pullOf(opened.result)!;
    await connection.db.prepare("UPDATE landings SET verification_id = ? WHERE id = ?").run("v-pass", opened.id);
    await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: pr.number, as: "carol", state: "APPROVED" });
    await gh.state.race({ repo: w.full, as: "dave" });
    expect(await merges(opened, later)).toBe("merged");
    await followMain(w.product, await w.repoNow());
    expect(await judged(w, start)).toEqual({ "Add r (AFK-62)": "range", "A push to main during the merge": "range" });
  });
});
