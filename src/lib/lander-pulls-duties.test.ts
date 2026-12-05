/**
 * What a landing through a pull request owes as a landing on the lander
 * does (AFK-10615), against the GitHub stand-in (AFK-10410): a checked
 * merge carries the todo's Accepts to the merged commit; the watch's tick
 * puts a merge's settling on the repo's queue and never waits for it; and
 * GitHub's own fault, pushing the branch or opening the pull request, holds
 * the landing as the lander's step rather than waking the Do, while a
 * refusal of what the change carries still ends it at once.
 *
 * One of the lander's test files (AFK-4132): the stand-ins every one of
 * them opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts, and those of the pull-request mode in
 * lander-pulls-testing.ts.
 */
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeJourneyRecordings from "./store/bound/journey-recordings";
import * as storeJourneys from "./store/bound/journeys";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { BY_PLATFORM } from "./domain/todos";
import { queueMergedPull, settlingOf } from "./lander";
import { landingEnd } from "./landing-wait";
import { pullOf } from "./pull-requests/record";
import { watchLanding } from "./pull-requests/watch";
import { commit, fakePlace, fetchPush, git, land, push, verifyRound, world } from "./lander-testing";
import { gitHosts } from "./lander-stand-ins";
import type { HostRoute } from "./git-hosts";
import { ask, later, merges, requeueClock, requeueing, toGitHub, triesOf, until } from "./lander-pulls-testing";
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

/**
 * What GitHub's name finds where afk's server resolves it itself (AFK-10701):
 * one answer for each host check, in order, through the check's own
 * lookup. Once they run out, the route is the stand-in's loopback fixture
 * again, which no host check reads.
 */
const lookups = vi.hoisted(() => ({ answers: [] as string[][], route: null as null | { fixture?: boolean } }));
vi.mock("./connections/host-check", async (actual) => {
  const real = await actual<typeof import("./connections/host-check")>();
  return {
    ...real,
    checkGitHost: (host: string, port: number, opts: Parameters<typeof real.checkGitHost>[2] = {}) => {
      const answer = lookups.answers.shift();
      if (!answer) return real.checkGitHost(host, port, opts);
      if (lookups.answers.length === 0 && lookups.route) lookups.route.fixture = true;
      return real.checkGitHost(host, port, { ...opts, world: { env: {}, resolve: async () => answer, resolvConf: () => "" } });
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

const row = async (id: string) => (await storeLandings.getLanding(id))!;

const HELD = "held: every landing on this repo is failing reaching GitHub, so it waits in its place for the next try";

describe("a checked merge carries the todo's Accepts (AFK-10615, criterion 1)", () => {
  const playwright = (tests: Record<string, string>) =>
    JSON.stringify({ suites: [{ title: "pay.spec.ts", file: "pay.spec.ts", specs: Object.entries(tests).map(([title, status]) => ({ title, file: "pay.spec.ts", tests: [{ projectName: "chromium", status, results: [{ status: "passed" }] }] })), suites: [] }] });
  const CHECKS = { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  e2e: { run: npx playwright test, report: test-results/e2e.json, paths: [e2e/**] }\n" };
  const entry = (ref: string) => `  ${ref}:\n    test: { file: e2e/pay.spec.ts, name: a guest pays }\n    fast: e2e\n    slow: npx playwright test e2e/pay.spec.ts\n    surfaces: [{ kind: browser, name: Desk }]\n`;

  it("carries the accepted recording to the merged commit and marks the journey covered, so main records nothing after the merge", async () => {
    const place = fakePlace({ outcome: (c) => (c === "e2e" ? { report: { text: playwright({ "a guest pays": "expected" }) } } : null) });
    const base = await world(CHECKS, place);
    git(base.work, "pull", "-q");
    const pays = await storeJourneys.addJourney({ productId: base.product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    commit(base.work, "e2e/pay.spec.ts", "test('a guest pays')\n", "The test");
    commit(base.work, ".afk/journeys.yaml", `journeys:\n${entry(pays.ref)}`, "Declare it");
    push(base.bare, base.work, "AFK-1859", "declare");
    // Declared on the lander, before the repo lands through pull requests.
    expect((await land(base.product.id, "AFK-1859", "declare")).state).toBe("landed");
    await vi.waitFor(async () => expect((await storeJourneyRecordings.recordingsOf(pays.id)).map((r) => r.state)).toEqual(["waiting"]), { timeout: 30_000, interval: 50 });
    git(base.work, "fetch", "-q");
    git(base.work, "reset", "-q", "--hard", "origin/main");
    const w = await toGitHub(gh, token, base);

    const todo = await storeTodoWrites.createTodo(w.product.id, "Pay by card", { creator: "human" });
    await storeProducts.setTodoAcceptance(BY_PLATFORM, todo.id, `1. A guest pays by card.\nJourney: ${pays.ref}`);
    await storeProducts.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    const { landTools } = await import("./tools/land");
    const { stillTools } = await import("./tools/stills");
    const landTool = landTools({ productId: w.product.id, sessionId: session.id }).find((t) => t.name === "land")!;
    const recordTool = stillTools({ productId: w.product.id, todoId: todo.id, sessionId: session.id } as never).find((t) => t.name === "record_journeys")!;
    const call = async (tool: typeof landTool, args: Record<string, unknown>) => JSON.parse((await tool.run(args as never)) as string);

    commit(w.work, "src/card.ts", "export const card = true;\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "card");
    const head = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "card");
    // Recorded at the branch's head and accepted by a person, as AFK-5505 has it.
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    place.record = async (_ctx, _file, _check, mounts) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${mounts.out}/clip.mp4`, "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay by card", offsetMs: 0 }] } };
    };
    await call(recordTool, { repo: "app", branch: "card" });
    await storeProducts.setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "accepted", repo: "app", branch: "card", head }, why: "its Accepts" });
    expect(await sweepRecordings({ productId: w.product.id })).toBe(pays.ref);
    await recordingsSettled();
    const [mine] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
    const { acceptAsPerson } = await import("./journey-answer");
    expect(await acceptAsPerson(w.product.id, pays.ref, mine.id, { by: null, as: "person" })).toMatchObject({ ok: true });

    const preview = await call(landTool, { repo: "app", branch: "card" });
    const confirmed = await call(landTool, { repo: "app", branch: "card", what: "card", paths: preview.confirm.paths, diff: preview.confirm.diff });
    const opened = await until(confirmed.landing ?? confirmed.id, (l) => expect(l.state).toBe("in_review"));
    const pr = pullOf(opened.result)!;
    await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: pr.number, as: "carol", state: "APPROVED" });
    expect(await merges(opened, later)).toBe("landed");
    const merged = (await row(opened.id)).landedSha!;
    expect(merged).toBe(w.ghMain());

    // The Accept is carried to the merged commit, and main's own recording of the journey is covered by it.
    await vi.waitFor(async () => expect((await storeJourneyRecordings.todoRecordingsOf(todo.id))[0]).toMatchObject({ id: mine.id, landedSha: merged }), { timeout: 30_000, interval: 50 });
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toEqual([]), { timeout: 30_000, interval: 50 });
    await storeProducts.setTodoOnActivity(BY_PLATFORM, todo.id, false);
    expect(await sweepRecordings({ productId: w.product.id })).toBeNull();
  });
});

describe("the watch's tick and the repo's queue (AFK-10615, criterion 2)", () => {
  it("puts a merge's settling on a busy queue and returns, once however many ticks see it, and the merge lands once the queue frees", async () => {
    let release!: () => void;
    const busy = new Promise<void>((r) => (release = r));
    let holding = false;
    const w = await toGitHub(gh, token, await world({}, fakePlace({ during: async () => (holding ? await busy : undefined) })));
    commit(w.work, "a.txt", "a\n", "Add a (AFK-60)");
    push(w.bare, w.work, "AFK-60", "first");
    const opened = await land(w.product.id, "AFK-60", "first");
    const pr = pullOf(opened.result)!;
    await gh.state.check({ repo: w.full, pull: pr.number, name: "ci", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: pr.number, as: "carol", state: "APPROVED" });

    // Another landing holds the repo's train in its checks, so the queue is busy until the case releases it.
    holding = true;
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    commit(w.work, "b.txt", "b\n", "Add b (AFK-61)");
    push(w.bare, w.work, "AFK-61", "second");
    const second = await ask(w.product.id, "AFK-61", "second");
    await until(second, (l) => expect(l.state).toBe("running"));
    try {
      // The tick merges on GitHub, puts the settling on the queue and returns while the queue is busy, never waiting for it.
      const look = await Promise.race([watchLanding(await row(opened.id), later), new Promise((r) => setTimeout(() => r("waited on the queue"), 10_000))]);
      expect(look).toEqual({ kind: "settling", queued: true });
      expect(gh.state.pull(w.ghRepo, pr.number).merged).toBe(true);
      const waiting = await until(opened.id, (l) => expect(l.step).toMatch(/^merged on GitHub as \w{7}: following the merge once the lander's other work on this repo is done$/));
      expect(waiting.state).toBe("in_review");
      // The queued settles live on globalThis (Verification standard 2.15): another bundle's copy of the lander sees this one.
      vi.resetModules();
      const other = await import("./lander");
      expect(other.settlingOf(opened.id)).toBe(settlingOf(opened.id));
      expect(other.queueMergedPull(opened.id, w.ghMain(), null, async () => {})).toBe("already");
      // The next tick finds it queued already, and queues nothing more.
      expect(await watchLanding(await row(opened.id), later)).toEqual({ kind: "settling", queued: false });
      expect((await row(opened.id)).state).toBe("in_review");
    } finally {
      release();
    }
    expect(await settlingOf(opened.id)).toBe("landed");
    expect(await row(opened.id)).toMatchObject({ state: "landed", landedSha: w.ghMain() });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(w.ghMain());
    expect(settlingOf(opened.id)).toBeNull();

    // A tick that read the row before that settle ended it: the ended row takes no step, and nothing more is settled (AFK-10615's Verify, F2).
    const ended = await row(opened.id);
    let heard: unknown = "unheard";
    expect(queueMergedPull(opened.id, w.ghMain(), null, async (as) => void (heard = as))).toBe("queued");
    expect(await settlingOf(opened.id)).toBeNull();
    expect(heard).toBe("unheard");
    expect(await row(opened.id)).toMatchObject({ state: "landed", step: ended.step });
  });
});

describe("GitHub's own fault, pushing the branch or opening the pull request (AFK-10615, criteria 3 and 4)", () => {
  it("holds the repo's queue where GitHub drops the connection or answers a server error, wakes no Do, and opens the pull request once GitHub answers", async () => {
    const clock = requeueClock();
    const w = await toGitHub(gh, token, await world());
    // The first try loses its connection reading for an open pull request, after its branch went to GitHub; the second meets a 502 opening one.
    gh.state.fault({ repo: w.full, on: "rest", method: "GET", path: "/pulls?", drop: true });
    gh.state.fault({ repo: w.full, on: "rest", method: "POST", path: "/pulls", status: 502 });
    commit(w.work, "down.txt", "down\n", "Add down (AFK-62)");
    push(w.bare, w.work, "AFK-62", "down");
    const id = await ask(w.product.id, "AFK-62", "down");
    const held = await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    expect(triesOf(held)[0]).toMatchObject({ kind: "github", error: expect.stringMatching(/^the pull request on GitHub wasn't opened, so nothing landed: GET \/repos\/acme\/app-\w+\/pulls\?.*: GitHub wasn't reached/) });
    expect(["queued", "running"]).toContain(held.state);
    expect(landingEnd(held)).toEqual({ kind: "in_flight" });
    // Asked while the repo is held: it waits in its place for the hold, never failing on GitHub itself.
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    commit(w.work, "behind.txt", "behind\n", "Add behind (AFK-63)");
    push(w.bare, w.work, "AFK-63", "behind");
    const behind = await ask(w.product.id, "AFK-63", "behind");
    await clock.next();
    await until(id, (l) => expect(triesOf(l)).toHaveLength(2));
    await clock.next();

    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    expect(triesOf(opened).map((t) => t.kind)).toEqual(["github", "github"]);
    expect(triesOf(opened)[1].error).toMatch(/POST \/repos\/acme\/app-\w+\/pulls: GitHub answered 502: Server Error\. That was GitHub's fault, not your change's/);
    // The retry leased on afk's own first push of the branch, so GitHub's branch is the head it checked.
    const pr = pullOf(opened.result)!;
    expect(git(w.ghRepo.dir, "rev-parse", pr.branch)).toBe(pr.head);
    expect(gh.state.pull(w.ghRepo, pr.number).state).toBe("open");
    const second = await until(behind, (l) => expect(l.state).toBe("in_review"));
    // It started only once the hold lifted, after the first landing's last try.
    expect(Date.parse(second.startedAt!)).toBeGreaterThanOrEqual(Date.parse(triesOf(opened)[1].at));
  });

  it("runs a landing whose branch push GitHub answered with a server error again alone, while the next landing goes on", async () => {
    requeueing(10 * 60_000, 60_000);
    const w = await toGitHub(gh, token, await world());
    gh.state.fault({ repo: w.full, on: "push", status: 500 });
    commit(w.work, "p.txt", "p\n", "Add p (AFK-64)");
    push(w.bare, w.work, "AFK-64", "pushed");
    const id = await ask(w.product.id, "AFK-64", "pushed");
    const waiting = await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    expect(triesOf(waiting)[0]).toMatchObject({ kind: "push", error: expect.stringMatching(/refused the push of acme\/app-\w+ s\/AFK-64\/pushed/) });
    expect(waiting.state).toBe("queued");
    // Its own fault holds nothing else: the next landing opens its pull request, and its push lets the first run again at once.
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    commit(w.work, "q.txt", "q\n", "Add q (AFK-65)");
    push(w.bare, w.work, "AFK-65", "next");
    const next = await ask(w.product.id, "AFK-65", "next");
    const other = await until(next, (l) => expect(l.state).toBe("in_review"));
    expect(triesOf(other)).toEqual([]);
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    expect(triesOf(opened).map((t) => t.kind)).toEqual(["push"]);
  });

  /** A pull request open from `first`, then the branch's next push, which GitHub cuts off once it is on GitHub, before its pull request is read: the next landing, and the head it left there (AFK-10682). */
  async function cutOff(w: { work: string; bare: string; full: string; ghRepo: { dir: string }; product: { id: string } }, ref: string) {
    commit(w.work, "one.txt", "one\n", `Add one (${ref})`);
    push(w.bare, w.work, ref, "again");
    const first = await until(await ask(w.product.id, ref, "again"), (l) => expect(l.state).toBe("in_review"));
    gh.state.fault({ repo: w.full, on: "rest", method: "GET", path: "/pulls?", drop: true });
    commit(w.work, "two.txt", "two\n", `Add two (${ref})`);
    push(w.bare, w.work, ref, "again");
    const id = await ask(w.product.id, ref, "again");
    const held = await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    const ours = (held.result?.pushedToGitHub as { head: string }).head;
    expect(git(w.ghRepo.dir, "rev-parse", `s/${ref}/again`)).toBe(ours);
    return { pr: pullOf(first.result)!, id, ours };
  }

  it("pushes over GitHub's Update branch on top of its own cut-off push, leased on the merge (AFK-10682)", async () => {
    const clock = requeueClock();
    const w = await toGitHub(gh, token, await world());
    const { pr, id, ours } = await cutOff(w, "AFK-68");
    // Before the try again, main moves on GitHub and a person presses Update branch over afk's cut-off push.
    await gh.state.push({ repo: w.full, branch: "main", files: { "main.txt": "main\n" }, message: "Add main\n", as: "carol" });
    const merge = await gh.state.updateBranch({ repo: w.full, pull: pr.number, as: "priya" });
    expect(git(w.ghRepo.dir, "rev-parse", `${merge}^1`)).toBe(ours);
    await clock.next();
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    const again = pullOf(opened.result)!;
    expect(again).toMatchObject({ number: pr.number, push: 2 });
    // The merge carried only main's changes, and the cut-off push was afk's own, so nobody's commit is waited on.
    expect(again.theirs).toBeUndefined();
    expect(git(w.ghRepo.dir, "rev-parse", again.branch)).toBe(again.head);
  });

  it("goes back to its Do naming only a person's commit on top of its own cut-off push, and pushes nothing over it (AFK-10682)", async () => {
    const clock = requeueClock();
    const w = await toGitHub(gh, token, await world());
    const { pr, id, ours } = await cutOff(w, "AFK-69");
    const theirs = await gh.state.push({ repo: w.full, branch: pr.branch, files: { "mine.txt": "priya's\n" }, message: "Apply suggestion from priya\n", as: "priya" });
    expect(git(w.ghRepo.dir, "rev-parse", `${theirs}^`)).toBe(ours);
    await clock.next();
    const ended = await until(id, (l) => expect(l.state).toBe("failed"));
    expect(String(ended.result?.error)).toMatch(new RegExp(`^your branch lacks priya's commit ${theirs.slice(0, 7)} \\(Apply suggestion from priya\\) on pull request #${pr.number}, and`));
    // Afk's own commit on the cut-off push isn't a person's.
    expect(pullOf(ended.result)?.theirs).toEqual([expect.objectContaining({ sha: theirs, who: "priya" })]);
    expect(git(w.ghRepo.dir, "rev-parse", pr.branch)).toBe(theirs);
  });

  it("goes back to its Do once the bound passes, naming each try", async () => {
    // Past the first gap, half an hour, and short of the second's end.
    const clock = requeueClock(45 * 60_000);
    const w = await toGitHub(gh, token, await world());
    gh.state.fault({ repo: w.full, on: "rest", method: "POST", path: "/pulls", status: 503, times: 99 });
    commit(w.work, "x.txt", "x\n", "Add x (AFK-66)");
    push(w.bare, w.work, "AFK-66", "out");
    const id = await ask(w.product.id, "AFK-66", "out");
    await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    await clock.next();
    await until(id, (l) => expect(triesOf(l)).toHaveLength(2));
    await clock.next();
    const done = await until(id, (l) => expect(l.state).toBe("failed"));
    expect(done.result?.infrastructure).toBe("github");
    const tries = triesOf(done);
    expect(tries).toHaveLength(3);
    expect(done.result?.error).toMatch(new RegExp(`GitHub answered 503.*nothing to fix\\. The lander ran it ${tries.length} times, each failing on the lander's side, not on your change \\(\\d\\d:\\d\\d UTC reaching GitHub; .*\\), so it comes back to you\\.$`));
    expect(landingEnd(done)).toMatchObject({ kind: "ended", outcome: "failed" });
  });

  it("ends a landing at once, in GitHub's words, where GitHub refuses what the change carries", async () => {
    requeueing(10 * 60_000, 100);
    const w = await toGitHub(gh, token, await world());
    const words = "refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope";
    await gh.state.refusePushes({ repo: w.full, words });
    commit(w.work, ".github/workflows/ci.yml", "on: push\n", "Add a workflow (AFK-67)");
    push(w.bare, w.work, "AFK-67", "flow");
    const done = await land(w.product.id, "AFK-67", "flow");
    expect(done.state).toBe("failed");
    expect(done.result?.infrastructure).toBeUndefined();
    expect(triesOf(done)).toEqual([]);
    expect(done.result?.error).toContain(words);
    expect(done.result?.error).toMatch(/^the pull request on GitHub wasn't opened, so nothing landed: 127\.0\.0\.1 refused the push/);
    await gh.state.refusePushes({ repo: w.full, words: null });
  });
});

describe("GitHub's name that doesn't resolve, and a fetch of a head afk didn't push (AFK-10701)", () => {
  const CHECKS = { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" };
  /** A world on the stand-in reached by the name `localhost`, whose checks call `during` as they run: after the landing read the record, before it pushes. */
  const byName = async (during: () => void = () => {}) => {
    const w = await toGitHub(gh, token, await world(CHECKS, fakePlace({ during })));
    const route = gitHosts.list[0] as HostRoute;
    route.host = "localhost";
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: gh.gitUrl(w.full).replace("127.0.0.1", "localhost") });
    onTestFinished(() => void (lookups.answers = []));
    return { ...w, route };
  };
  /** The host checks from here find these answers, in order: the route is checked, not a fixture, until they run out. */
  const resolving = (route: HostRoute, ...answers: string[][]) => {
    lookups.route = route;
    lookups.answers = answers;
    route.fixture = false;
  };

  it("holds the repo's queue where GitHub's name finds no address at the push, wakes no Do, and opens the pull request once it resolves (criteria 1 and 3)", async () => {
    const clock = requeueClock();
    let armed = false;
    const w = await byName(() => {
      if (!armed) resolving(w.route, []);
      armed = true;
    });
    commit(w.work, "dns.txt", "dns\n", "Add dns (AFK-68)");
    push(w.bare, w.work, "AFK-68", "dns");
    const id = await ask(w.product.id, "AFK-68", "dns");
    const held = await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    expect(triesOf(held)[0]).toMatchObject({ kind: "github", error: expect.stringMatching(/^the pull request on GitHub wasn't opened, so nothing landed: localhost refused the push of acme\/app-\w+ s\/AFK-68\/dns → \w{7}: .*localhost doesn't resolve, so afk can't reach it\./) });
    expect(landingEnd(held)).toEqual({ kind: "in_flight" });
    await clock.next();
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    expect(triesOf(opened).map((t) => t.kind)).toEqual(["github"]);
  });

  it("holds the queue where the name finds no address at a REST call, as a later push reads the branch (criteria 1 and 3)", async () => {
    const clock = requeueClock();
    let arm = false;
    const w = await byName(() => {
      if (arm) resolving(w.route, []);
      arm = false;
    });
    commit(w.work, "a.txt", "a\n", "Add a (AFK-69)");
    push(w.bare, w.work, "AFK-69", "rest");
    expect((await land(w.product.id, "AFK-69", "rest")).state).toBe("in_review");
    // Push 2 of the same pull request reads the branch on GitHub before it pushes, so its first call to GitHub is REST.
    commit(w.work, "b.txt", "b\n", "Add b (AFK-69)");
    push(w.bare, w.work, "AFK-69", "rest");
    arm = true;
    const id = await ask(w.product.id, "AFK-69", "rest");
    const held = await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    expect(triesOf(held)[0]).toMatchObject({ kind: "github", error: expect.stringMatching(/^the pull request on GitHub wasn't opened, so nothing landed: localhost doesn't resolve, so afk can't reach it\. That was GitHub's fault/) });
    await clock.next();
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    expect(pullOf(opened.result)).toMatchObject({ push: 2 });
  });

  it("still ends a landing at once where GitHub's name resolves to a private address (criteria 1 and 3)", async () => {
    requeueing(10 * 60_000, 100);
    let armed = false;
    const w = await byName(() => {
      if (!armed) resolving(w.route, ["10.0.0.7"]);
      armed = true;
    });
    commit(w.work, "in.txt", "in\n", "Add in (AFK-70)");
    push(w.bare, w.work, "AFK-70", "inside");
    const done = await land(w.product.id, "AFK-70", "inside");
    expect(done.state).toBe("failed");
    expect(done.result?.infrastructure).toBeUndefined();
    expect(triesOf(done)).toEqual([]);
    expect(done.result?.error).toMatch(/localhost resolves to a loopback, private, link-local or cluster address/);
  });

  /**
   * A pull request on the stand-in whose branch holds a person's commit afk never pushed, and the Do's next push carrying it.
   * Both pushes fetch, since the work clone holds the person's own commit, which the lander must fetch from GitHub.
   */
  const personOnTop = async (w: Awaited<ReturnType<typeof byName>>, ref: string, branch: string) => {
    commit(w.work, "a.txt", "a\n", `Add a (${ref})`);
    fetchPush(w.bare, w.work, ref, branch);
    const first = await land(w.product.id, ref, branch);
    expect(first.state).toBe("in_review");
    const theirs = await gh.state.push({ repo: w.full, branch: pullOf(first.result)!.branch, files: { "theirs.txt": "a person's line\n" }, message: "A person's line\n", as: "priya" });
    git(w.work, "fetch", "-q", w.ghRepo.dir, pullOf(first.result)!.branch);
    git(w.work, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "cherry-pick", theirs);
    fetchPush(w.bare, w.work, ref, branch);
  };

  it("holds the queue where GitHub drops the fetch of a head afk didn't push, and takes the head in once it answers (criteria 2 and 3)", async () => {
    const clock = requeueClock();
    let arm = false;
    const w = await byName(() => {
      // Twice: curl tries a request again once where a connection it reused drops before any answer.
      if (arm) gh.state.fault({ repo: w.full, on: "fetch", drop: true, times: 2 });
      arm = false;
    });
    await personOnTop(w, "AFK-71", "theirs");
    arm = true;
    const id = await ask(w.product.id, "AFK-71", "theirs");
    const held = await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    expect(triesOf(held)[0]).toMatchObject({ kind: "github", error: expect.stringMatching(/^the pull request on GitHub wasn't opened, so nothing landed: localhost refused the fetch of acme\/app-\w+ s\/AFK-71\/theirs: .*RPC failed; curl 52 Empty reply from server/) });
    expect(landingEnd(held)).toEqual({ kind: "in_flight" });
    await clock.next();
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    expect(pullOf(opened.result)).toMatchObject({ push: 2 });
  });

  it("holds the queue where GitHub's name finds no address at that fetch (criteria 1 and 3)", async () => {
    const clock = requeueClock();
    let arm = false;
    const w = await byName(() => {
      // The branch's read on GitHub finds an address on the open web, which a REST call through the URL never dials; the fetch finds none.
      if (arm) resolving(w.route, ["140.82.112.3"], []);
      arm = false;
    });
    await personOnTop(w, "AFK-72", "dnsfetch");
    arm = true;
    const id = await ask(w.product.id, "AFK-72", "dnsfetch");
    const held = await until(id, (l) => expect(triesOf(l)).toHaveLength(1));
    expect(triesOf(held)[0]).toMatchObject({ kind: "github", error: expect.stringMatching(/refused the fetch of acme\/app-\w+ s\/AFK-72\/dnsfetch: localhost doesn't resolve, so afk can't reach it\./) });
    await clock.next();
    const opened = await until(id, (l) => expect(l.state).toBe("in_review"));
    expect(pullOf(opened.result)).toMatchObject({ push: 2 });
  });

  it("still ends a landing at once where any other refusal stops that fetch (criterion 2)", async () => {
    requeueing(10 * 60_000, 100);
    let arm = false;
    const w = await byName(() => {
      if (arm) gh.state.fault({ repo: w.full, on: "fetch", status: 404 });
      arm = false;
    });
    await personOnTop(w, "AFK-73", "gone");
    arm = true;
    const id = await ask(w.product.id, "AFK-73", "gone");
    const done = await until(id, (l) => expect(l.state).toBe("failed"));
    expect(done.result?.infrastructure).toBeUndefined();
    expect(triesOf(done)).toEqual([]);
    expect(done.result?.error).toMatch(/refused the fetch of acme\/app-\w+ s\/AFK-73\/gone: [^]*RPC failed; HTTP 404/);
  });
});
