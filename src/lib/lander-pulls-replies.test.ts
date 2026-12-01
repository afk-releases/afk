/**
 * A Do's replies on its pull request (AFK-10414), against the GitHub
 * stand-in (AFK-10410): woken by a bot's findings, the Do replies in a
 * line comment's thread and answers the review on the conversation, each
 * reply opening with afk's line for the todo, recorded on the landing and
 * waking no one; and every refusal posts nothing.
 *
 * One of the lander's test files (AFK-4132): the stand-ins every one of
 * them opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts, and those of the pull-request mode in
 * lander-pulls-testing.ts.
 */
import type { HostRoute } from "./git-hosts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as storeClients from "./store/bound/clients";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { holdLanding, requestLanding } from "./lander";
import { landingEnd, landingSaid } from "./landing-wait";
import { pullHostOf } from "./pull-requests/github";
import { pullOf } from "./pull-requests/record";
import { repliesOf } from "./pull-requests/reply";
import { findingsOn } from "./pull-requests/reviews";
import { watchLanding } from "./pull-requests/watch";
import { pullReplyTools } from "./tools/pull-reply";
import { commit, push, verifyRound, world } from "./lander-testing";
import { recordKillSwitch } from "./kill-switch";
import { updateLanding } from "./store/bound/landings";
import { toGitHub } from "./lander-pulls-testing";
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

let gh: GitHubStandIn;
let token: string;
beforeAll(async () => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) delete process.env[name];
  gh = await githubStandIn();
  token = gh.state.addToken({ login: "afk-bot" });
});
afterAll(() => gh.close());

type World = Awaited<ReturnType<typeof world>>;

/** A Do on a todo of its own: its landing, as `land`'s two calls make it, and its reply tool. */
async function aDo(w: World, title: string) {
  const todo = await storeTodoWrites.createTodo(w.product.id, title, { creator: "human" });
  const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
  const req = (branch: string) => ({ productId: w.product.id, repoName: "app", sessionId: session.id, ref: todo.ref, todoRef: todo.ref, branch });
  const [tool] = pullReplyTools({ productId: w.product.id, sessionId: session.id });
  return {
    todo,
    session,
    land: async (branch: string) => {
      commit(w.work, `${branch}.ts`, `export const ${branch} = 1;\n`, `The ${branch} change is made (${todo.ref})`);
      push(w.bare, w.work, todo.ref, branch);
      await verifyRound(w.product, todo, session.id, branch);
      const first = await requestLanding(req(branch));
      if (!("preview" in first)) throw new Error("the first call should only preview");
      const second = await requestLanding({ ...req(branch), confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
      if (!("landing" in second)) throw new Error("the confirming call should land");
      return (await holdLanding(second.landing.id, 60_000))!;
    },
    /** `reply_on_pull_request`, as the Do calls it: its answer. */
    reply: async (args: { repo?: string; pull_request: number; body: string; review_comment?: number; review?: number }) =>
      JSON.parse((await (tool.run as (a: object) => Promise<unknown>)({ repo: "app", ...args })) as string) as { posted: boolean; kind?: string; url?: string; text?: string; refused?: string },
  };
}

/** A world whose repo lands through pull requests, and one Do's landing open there as pull request `n`. */
async function opened(title = "Basket totals round VAT per line") {
  const w0 = await world();
  const w = { ...w0, ...(await toGitHub(gh, token, w0)) };
  const d = await aDo(w, title);
  const landing = await d.land("vat");
  expect(landing.state).toBe("in_review");
  return { w, d, landing, n: pullOf(landing.result)!.number };
}

describe("a Do replies on its pull request (AFK-10414)", () => {
  it("walks the criteria's journey: woken by a bot's findings, it replies in the thread and to the review, as afk for its todo", async () => {
    const { w, d, landing, n } = await opened();
    // The bot's findings: a review that only comments, and a comment on a line.
    const review = await gh.state.review({ repo: w.full, pull: n, as: "codescene[bot]", state: "COMMENTED", body: "Code Health declined in 1 file." });
    const line = await gh.state.lineComment({ repo: w.full, pull: n, as: "codescene[bot]", path: "vat.ts", line: 1, body: "Excess Number of Function Arguments: lineVat takes 5 arguments" });
    expect((await watchLanding(landing)).kind).toBe("woke");
    const woken = (await storeLandings.getLanding(landing.id))!;
    const end = landingEnd(woken);
    const heard = landingSaid(d.todo.ref, woken, end.kind === "ended" ? end.outcome : "failed", woken.result ?? {});
    // The wake names the ids a reply takes.
    expect(heard).toContain(`in a review (review ${review.id}):`);
    expect(heard).toContain(`vat.ts:1 (comment ${line.id}): Excess Number`);

    // In the comment's thread (criterion 1), opening with afk's line for the todo (criterion 2).
    const inThread = await d.reply({ pull_request: n, review_comment: line.id, body: "Its shape is inherent: a VAT line takes its five parts from the basket's line." });
    expect(inThread).toMatchObject({ posted: true, kind: "thread" });
    expect(inThread.text).toBe(`**afk, for ${d.todo.ref}:**\n\nIts shape is inherent: a VAT line takes its five parts from the basket's line.`);
    const onGitHub = gh.state.pull(w.ghRepo, n).reviewComments.at(-1)!;
    expect(onGitHub).toMatchObject({ inReplyTo: line.id, body: inThread.text, path: "vat.ts", line: 1 });
    expect(onGitHub.user.login).toBe("afk-bot");
    expect(inThread.url).toContain(`#discussion_r${onGitHub.id}`);

    // Answering the review, whose body has no thread: on the conversation, linking it.
    const toReview = await d.reply({ pull_request: n, review: review.id, body: "The other finding is fixed in my next push." });
    expect(toReview).toMatchObject({ posted: true, kind: "comment" });
    expect(toReview.text).toMatch(new RegExp(`^\\*\\*afk, for ${d.todo.ref}:\\*\\* In answer to \\[codescene\\[bot\\]'s review\\]\\(http[^)]+\\)\\.\\n\\nThe other finding is fixed in my next push\\.$`));
    expect(gh.state.pull(w.ghRepo, n).comments.at(-1)!.body).toBe(toReview.text);

    // A reply that names neither: a comment on the conversation.
    const plain = await d.reply({ pull_request: n, body: "Thanks." });
    expect(plain).toMatchObject({ posted: true, kind: "comment", text: `**afk, for ${d.todo.ref}:**\n\nThanks.` });

    // Each is recorded on the landing, in order, with what it answers (criterion 3).
    const replies = repliesOf((await storeLandings.getLanding(landing.id))!.result);
    expect(replies.map((r) => [r.kind, r.answers, r.body, r.sessionId])).toEqual([
      ["thread", { comment: line.id }, inThread.text, d.session.id],
      ["comment", { review: review.id }, toReview.text, d.session.id],
      ["comment", null, plain.text, d.session.id],
    ]);
    // The wake's record is untouched beside them.
    expect(pullOf((await storeLandings.getLanding(landing.id))!.result)?.number).toBe(n);

    // afk's own replies wake no one: only the bot's review and its comment on a line, a review of its own, are still findings on the push.
    const repo = (await storeProducts.getProduct(w.product.id))!.repos.find((r) => r.name === "app")!;
    const found = await findingsOn(pullHostOf(repo, gitHosts.list as HostRoute[]), pullOf(woken.result)!);
    expect(found.map((f) => [f.who, f.kind])).toEqual([["codescene[bot]", "review"], ["codescene[bot]", "review"]]);
  });

  it("replies in a thread's first comment where the Do names a reply in it", async () => {
    const { w, d, n } = await opened();
    const root = await gh.state.lineComment({ repo: w.full, pull: n, as: "jo", path: "vat.ts", line: 1, body: "Why five?" });
    const first = await d.reply({ pull_request: n, review_comment: root.id, body: "One per part of the line." });
    const firstId = gh.state.pull(w.ghRepo, n).reviewComments.at(-1)!.id;
    expect(first.posted).toBe(true);
    // Naming afk's own reply goes to the same thread.
    expect((await d.reply({ pull_request: n, review_comment: firstId, body: "And the rate." })).posted).toBe(true);
    expect(gh.state.pull(w.ghRepo, n).reviewComments.at(-1)!.inReplyTo).toBe(root.id);
  });

  it("refuses, posting nothing, another landing's pull request, an id not on it, a secret, and a pull request no longer open (criteria 1 and 2)", async () => {
    const { w, d, n } = await opened();
    const said = () => gh.state.pull(w.ghRepo, n).comments.length + gh.state.pull(w.ghRepo, n).reviewComments.length;
    const before = said();

    // Another todo's Do may not reply on this one's pull request.
    const other = await aDo(w, "Another change");
    expect((await other.reply({ pull_request: n, body: "Hello." })).refused).toBe(`Nothing was posted: pull request #${n} on app isn't one a landing of ${other.todo.ref} opened, and a Do replies only on its own.`);
    // An id that isn't on this pull request, or both kinds named at once.
    expect((await d.reply({ pull_request: n, review_comment: 999_999, body: "Hello." })).refused).toMatch(/comment 999999 isn't a comment on a line of pull request/);
    expect((await d.reply({ pull_request: n, review: 999_999, body: "Hello." })).refused).toMatch(/review 999999 isn't a review of pull request/);
    expect((await d.reply({ pull_request: n, review: 1, review_comment: 1, body: "Hello." })).refused).toMatch(/not both/);
    // A secret the redaction rules match is refused, never redacted and posted.
    const key = "ghp" + "_" + "a1B2".repeat(9);
    expect((await d.reply({ pull_request: n, body: `Use ${key} to read it.` })).refused).toBe("Nothing was posted: it holds something afk's redaction rules match, and afk never posts a secret on GitHub.");
    expect(said()).toBe(before);

    // While the kill switch is thrown, nothing is written on GitHub.
    await recordKillSwitch({ act: "engage", person: null, why: "a test throws it" });
    try {
      expect((await d.reply({ pull_request: n, body: "Hello." })).refused).toMatch(/^Nothing was posted: Replying on GitHub is refused while the kill switch is engaged \(.*\)\. An Admin releases it on Settings\.$/);
      expect(said()).toBe(before);
    } finally {
      await recordKillSwitch({ act: "release", person: null, why: "the test lifts it" });
    }

    // Closed on GitHub: refused, though afk hasn't read the close yet.
    await gh.state.close({ repo: w.full, pull: n, as: "jo" });
    expect((await d.reply({ pull_request: n, body: "Hello." })).refused).toBe(`Nothing was posted: pull request #${n} is no longer open on GitHub: it was closed.`);
    expect(said()).toBe(before);
  });

  it("refuses a pull request afk has recorded as closed, before reading GitHub, posting nothing (criterion 1)", async () => {
    const { w, d, landing, n } = await opened();
    // As the watch marks a close, on the landing's recorded pull request; GitHub still has it open.
    await updateLanding(landing.id, { result: { ...landing.result, pullRequest: { ...pullOf(landing.result)!, closed: "jo closed it on GitHub" } } });
    expect(gh.state.pull(w.ghRepo, n).state).toBe("open");
    expect((await d.reply({ pull_request: n, body: "Hello." })).refused).toBe(`Nothing was posted: pull request #${n} is no longer open: jo closed it on GitHub.`);
    expect(gh.state.pull(w.ghRepo, n).comments).toHaveLength(0);
  });

  it("refuses a reply naming another client on a public repo, and any on a repo that doesn't land through pull requests", async () => {
    const { w, d, n } = await opened();
    const tag = Math.random().toString(36).slice(2, 7);
    await storeClients.createClient(`Globex ${tag}`);
    await storeProducts.updateProductRepo(w.product.id, "app", { public: true });
    const refused = await d.reply({ pull_request: n, body: `As Globex ${tag} does it.` });
    expect(refused.refused).toMatch(/^Nothing was posted: app is public, and the reply names another client at the reply:\d+: /);
    expect(gh.state.pull(w.ghRepo, n).comments).toHaveLength(0);
    // Neutral words pass the same guard.
    expect((await d.reply({ pull_request: n, body: "As acme does it." })).posted).toBe(true);

    const plain = await world();
    const p = await aDo(plain, "A change on a repo landing on main");
    expect((await p.reply({ pull_request: 1, body: "Hello." })).refused).toBe("Nothing was posted: app lands straight onto main, not through pull requests, so no landing of yours opened one there.");
  });
});
