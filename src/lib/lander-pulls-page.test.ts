/**
 * A landing through a pull request as its page reads it (AFK-10415),
 * driven through the real lander and the watch against the GitHub stand-in
 * (AFK-10410): what the watch reads is kept on the record, written only
 * where it changed, and `landingView` reads the rows of one pull request as
 * one landing, from any row's address, in each state the design draws.
 *
 * One of the lander's test files (AFK-4132): the stand-ins every one of
 * them opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { landingView } from "./landing-read";
import { pullBand } from "./pull-landing-words";
import { pullOf } from "./pull-requests/record";
import { watchLanding } from "./pull-requests/watch";
import { pullReplyTools } from "./tools/pull-reply";
import { commit, git, land, push, verifyRound, world } from "./lander-testing";
import { holdLanding, requestLanding } from "./lander";
import { later, merges, toGitHub } from "./lander-pulls-testing";
import { githubStandIn, type GitHubStandIn } from "../../scripts/github-stand-in/server";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

vi.setConfig({ testTimeout: 120_000 });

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

const row = async (id: string) => (await storeLandings.getLanding(id))!;

/** The page's read of a landing, by any row's id. */
const look = async (id: string, step: string | null = null) => (await landingView(id, storeProducts.getProduct, step))!;

/** The band's words for a read, at a later time where given. */
const bandOf = (v: Awaited<ReturnType<typeof look>>, now = Date.now()) => pullBand(v, v.pull!, now, (iso) => iso.slice(11, 16));

/** Wait while a landing brought up to date is on the lander again. */
async function settled(id: string) {
  let l = await row(id);
  for (let i = 0; i < 200 && (l.state === "queued" || l.state === "running"); i++) {
    await new Promise((r) => setTimeout(r, 100));
    l = await row(id);
  }
  return l;
}

describe("a landing through a pull request on its page (AFK-10415)", () => {
  it("walks the criteria's journey: checks, a bot's findings and afk's reply, an approval waited for, brought up to date, a person's commit, merged", async () => {
    const w0 = await world();
    const w = { ...w0, ...(await toGitHub(gh, token, w0, { dismissStaleApprovals: true })) };
    const todo = await storeTodoWrites.createTodo(w.product.id, "Basket totals round VAT per line", { creator: "human" });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    const req = (branch: string) => ({ productId: w.product.id, repoName: "app", sessionId: session.id, ref: todo.ref, todoRef: todo.ref, branch });
    const doLands = async () => {
      push(w.bare, w.work, todo.ref, "vat");
      await verifyRound(w.product, todo, session.id, "vat");
      const first = await requestLanding(req("vat"));
      if (!("preview" in first)) throw new Error("the first call should only preview");
      const second = await requestLanding({ ...req("vat"), confirm: { what: "land vat", paths: first.preview.paths, diff: first.preview.diff } });
      if (!("landing" in second)) throw new Error("the confirming call should land");
      return (await holdLanding(second.landing.id, 60_000))!;
    };

    // Push 1 opens the pull request; GitHub's checks start on it.
    commit(w.work, "vat.ts", "export function vat(p: number) { return p * 0.2; }\n", `Basket totals round VAT per line (${todo.ref})`);
    const push1 = await doLands();
    const n = pullOf(push1.result)!.number;
    await gh.state.check({ repo: w.full, pull: n, name: "build / test", conclusion: "success", title: "Build passed", summary: "**112** tests passed" });
    await gh.state.check({ repo: w.full, pull: n, name: "CodeScene Code Health Review (main)", status: "in_progress", app: "codescene" });
    expect(await watchLanding(push1)).toMatchObject({ kind: "waiting" });
    let v = await look(push1.id);
    // Only the shown step's words come with a read, as only its output does; another's come asked for.
    expect(v.pull).toMatchObject({ number: n, push: 1, checks: [expect.objectContaining({ name: "build / test", state: "passed", title: "Build passed", summary: null, sent: false }), expect.objectContaining({ name: "CodeScene Code Health Review (main)", state: "running", app: "codescene", sent: true })] });
    expect((await look(push1.id, "github:build / test")).pull!.checks[0]).toMatchObject({ summary: "**112** tests passed", sent: true });
    expect(bandOf(v)!.headline).toMatch(/^Checks running on GitHub · \d+ min$/);
    expect(v.output?.step).toBe("github:CodeScene Code Health Review (main)");
    // An unchanged pull request writes nothing on the next look.
    const kept = (await row(push1.id)).result;
    expect(await watchLanding(await row(push1.id))).toMatchObject({ kind: "waiting" });
    expect((await row(push1.id)).result).toEqual(kept);

    // The bot's findings: a review that only comments, with a comment on a line. The Do wakes, and replies in the thread.
    const found = await gh.state.review({ repo: w.full, pull: n, as: "codescene[bot]", state: "COMMENTED", body: "## Code Health declined in 1 file\n\n- **Complex Method**: `vat`" });
    const line = await gh.state.lineComment({ repo: w.full, pull: n, as: "codescene[bot]", path: "vat.ts", line: 1, body: "Complex Method: vat has a cyclomatic complexity of 14" });
    expect(await watchLanding(await row(push1.id))).toEqual({ kind: "woke", line: `pull request #${n}: codescene[bot] commented on push 1` });
    const [tool] = pullReplyTools({ productId: w.product.id, sessionId: session.id });
    const replied = JSON.parse((await (tool.run as (a: object) => Promise<unknown>)({ repo: "app", pull_request: n, review_comment: line.id, body: "vat is split in two." })) as string) as { posted: boolean };
    expect(replied.posted).toBe(true);
    v = await look(push1.id);
    expect(v.state).toBe("failed");
    expect(bandOf(v)!.headline).toBe("Back with the Do: codescene[bot] commented on push 1");
    expect(v.pull!.reviews.find((r) => r.key === `review:${found.id}`)).toMatchObject({ sent: false, body: "" });
    const bot = (await look(push1.id, `review:review:${found.id}`)).pull!.reviews.find((r) => r.key === `review:${found.id}`)!;
    expect(bot).toMatchObject({ who: "codescene[bot]", bot: true, state: "COMMENTED", push: 1, body: "## Code Health declined in 1 file\n\n- **Complex Method**: `vat`" });
    // A comment on a line made on its own comes in a review of its own, as GitHub keeps it, with afk's reply in its thread.
    const onLine = v.pull!.reviews.find((r) => r.lines.some((l) => l.id === line.id))!;
    expect(onLine.lines).toEqual([expect.objectContaining({ id: line.id, path: "vat.ts", line: 1, replies: [expect.objectContaining({ body: `**afk, for ${todo.ref}:**\n\nvat is split in two.` })] })]);
    expect(v.steps.find((s) => s.id === `review:${onLine.key}`)).toMatchObject({ state: "commented", detail: "commented, push 1 · 1 on lines" });
    // The page opens on the newest of what the Do woke with.
    expect(v.output?.step).toBe(`review:${onLine.key}`);

    // Push 2, the fix: a row of its own, read as the same landing from either row's address.
    commit(w.work, "vat.ts", "const RATE = 0.2;\nexport function vat(p: number) { return p * RATE; }\n", `VAT reads one rate (${todo.ref})`);
    const push2 = await doLands();
    await gh.state.check({ repo: w.full, pull: n, name: "build / test", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: n, as: "priya", state: "APPROVED", body: "Looks good." });
    expect(await watchLanding(await row(push2.id))).toMatchObject({ kind: "waiting" });
    v = await look(push1.id);
    expect(v.id).toBe(push2.id);
    expect(v.pull!.pushes.map((p) => [p.push, p.why])).toEqual([
      [2, `The Do pushed again after codescene[bot] commented on push 1.`],
      [1, "Opened the pull request."],
    ]);
    expect(v.pull!.pushes[1].came).toMatchObject({ text: "codescene[bot] commented on push 1", then: "and the Do woke" });
    expect(v.pull!.through).toEqual({ by: { kind: "token", connection: "stand-in", clientName: "Acme" }, who: null });
    // A reply on the conversation, recorded on push 2's row, stays through the run that brings it up to date.
    const said = JSON.parse((await (tool.run as (a: object) => Promise<unknown>)({ repo: "app", pull_request: n, body: "Pushed the fix." })) as string) as { posted: boolean };
    expect(said.posted).toBe(true);

    // Main moves under it: another landing merges first, so afk brings this one up to date, every gate again, as push 3, and the approval is dismissed.
    git(w.work, "checkout", "-q", "-b", "other", "HEAD~2");
    commit(w.work, "other.ts", "export const other = 1;\n", "Other lands first (AFK-139)");
    push(w.bare, w.work, "AFK-139", "other");
    const other = await land(w.product.id, "AFK-139", "other");
    const on = pullOf(other.result)!.number;
    await gh.state.check({ repo: w.full, pull: on, name: "build / test", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: on, as: "carol", state: "APPROVED" });
    expect(await merges(other, later)).toBe("landed");
    git(w.work, "checkout", "-q", "-");
    expect(await watchLanding(await row(push2.id), later)).toMatchObject({ kind: "updating" });
    const push3 = await settled(push2.id);
    expect(push3.state).toBe("in_review");
    expect(pullOf(push3.result)).toMatchObject({ push: 3, why: expect.stringMatching(/^main on GitHub moved to /), earlier: [expect.objectContaining({ push: 2 })] });
    await gh.state.check({ repo: w.full, pull: n, name: "build / test", status: "in_progress" });
    expect(await watchLanding(push3)).toMatchObject({ kind: "waiting" });
    v = await look(push1.id);
    expect(v.pull!.pushes.map((p) => p.push)).toEqual([3, 2, 1]);
    expect(v.pull!.reviews.find((r) => r.who === "priya")).toMatchObject({ state: "DISMISSED", push: 2, dismissedAt: expect.any(String) });
    const afks = v.pull!.reviews.find((r) => r.who === "afk")!;
    expect((await look(push1.id, `review:${afks.key}`)).pull!.reviews.find((r) => r.who === "afk")).toMatchObject({ kind: "comment", body: `**afk, for ${todo.ref}:**\n\nPushed the fix.` });
    expect(bandOf(v)).toMatchObject({ headline: expect.stringMatching(/^Checks again after an update from main · \d+ min$/), line: expect.stringContaining("priya's approval was dismissed by the push, so 1 approval is needed again") });

    // The approval waited for, past the checks: no bar and no time left.
    await gh.state.check({ repo: w.full, pull: n, name: "build / test", conclusion: "success" });
    await watchLanding(await row(push2.id));
    v = await look(push2.id);
    expect(bandOf(v, Date.now() + 3 * 3_600_000)!.headline).toMatch(/^Waiting for 1 approval on GitHub · 3h \dm$/);
    expect(v.steps.find((s) => s.id === "review:approval")).toMatchObject({ label: "An approval", state: "waiting" });

    // A person's commit on the pull request sends it back; the Do takes it in, and push 4 carries it.
    const theirs = await gh.state.push({ repo: w.full, branch: pullOf(push3.result)!.branch, files: { "vat.ts": "const VAT_RATE = 0.2;\nexport function vat(p: number) { return p * VAT_RATE; }\n" }, message: "Name the VAT rate constant\n", as: "priya" });
    expect(await watchLanding(await row(push2.id), later)).toEqual({ kind: "woke", line: `pull request #${n}: priya added a commit` });
    v = await look(push1.id);
    expect(bandOf(v)!.headline).toBe("Back with the Do: priya added a commit");
    expect(v.pull!.pushes[0]).toMatchObject({ push: null, head: theirs, who: "priya" });
    expect(v.steps.find((s) => s.id === "push")).toMatchObject({ state: "commented", detail: "push 3" });
    expect(v.output?.step).toBe("push");
    git(w.work, "fetch", "-q", w.bare, `s/${todo.ref}/pull-${n}`);
    git(w.work, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "cherry-pick", theirs);
    const push4 = await doLands();
    expect(pullOf(push4.result)).toMatchObject({ push: 4 });

    // Merged: the page reads Merged on GitHub and lists the commits it put on main.
    await gh.state.check({ repo: w.full, pull: n, name: "build / test", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: n, as: "priya", state: "APPROVED" });
    await watchLanding(await row(push4.id));
    expect(await merges(await row(push4.id), later)).toBe("landed");
    v = await look(push1.id);
    expect(v.state).toBe("landed");
    expect(bandOf(v)).toMatchObject({ headline: `Merged on GitHub as ${w.ghMain().slice(0, 7)}`, line: expect.stringContaining(`afk's main is at ${w.ghMain().slice(0, 7)}`) });
    expect(v.output?.step).toBe("merge");
    expect(v.pull!.merged!.commits.map((c) => c.subject)).toEqual([`Basket totals round VAT per line (${todo.ref})`, `VAT reads one rate (${todo.ref})`, "Name the VAT rate constant"]);
    expect(v.pull!.merged!.commits.at(-1)!.sha).toBe(w.ghMain());
    expect(v.steps.slice(-2).map((s) => [s.id, s.state])).toEqual([
      ["merge", "passed"],
      ["update", "passed"],
    ]);
    expect(v.pull!.pushes.filter((p) => p.push !== null).map((p) => p.push)).toEqual([4, 3, 2, 1]);
  });

  it("GitHub refused a merge it had allowed: its words kept until afk pushes again, and afk waits", async () => {
    const w0 = await world();
    const w = { ...w0, ...(await toGitHub(gh, token, w0)) };
    commit(w.work, "r.ts", "export const r = 1;\n", "Add r (AFK-61)");
    push(w.bare, w.work, "AFK-61", "r");
    const opened = await land(w.product.id, "AFK-61", "r");
    const n = pullOf(opened.result)!.number;
    await gh.state.check({ repo: w.full, pull: n, name: "build / test", conclusion: "success" });
    await gh.state.review({ repo: w.full, pull: n, as: "priya", state: "APPROVED" });
    const said = "At least 2 approving reviews are required by reviewers with write access.";
    gh.state.fault({ repo: w.full, on: "rest", method: "PUT", path: `/pulls/${n}/merge`, status: 405, said, times: 2 });
    expect(await watchLanding(await row(opened.id), later)).toEqual({ kind: "waiting", why: `GitHub refused the merge for now: ${said}` });
    const first = pullOf((await row(opened.id)).result)!.seen!.refused!;
    expect(first.said).toBe(said);
    // Refused again, it keeps the first refusal's time.
    expect(await watchLanding(await row(opened.id), later)).toMatchObject({ kind: "waiting" });
    expect(pullOf((await row(opened.id)).result)!.seen!.refused).toEqual(first);
    const v = await look(opened.id);
    expect(bandOf(v)!.headline).toBe("GitHub refused the merge · afk waits");
    expect(v.steps.find((s) => s.id === "merge")).toMatchObject({ state: "failed", detail: "refused" });
    expect(v.output?.step).toBe("merge");
    // Once GitHub takes it, it merges.
    expect(await merges(await row(opened.id), later)).toBe("landed");
  });

  it("closed on GitHub without a merge: who closed it, their comment, and the merge not run", async () => {
    const w0 = await world();
    const w = { ...w0, ...(await toGitHub(gh, token, w0)) };
    commit(w.work, "c.ts", "export const c = 1;\n", "Add c (AFK-60)");
    push(w.bare, w.work, "AFK-60", "c");
    const opened = await land(w.product.id, "AFK-60", "c");
    const n = pullOf(opened.result)!.number;
    await gh.state.comment({ repo: w.full, pull: n, as: "priya", body: "We're moving VAT into the pricing service instead." });
    await gh.state.close({ repo: w.full, pull: n, as: "priya" });
    expect(await watchLanding(opened)).toEqual({ kind: "woke", line: `pull request #${n}: priya closed it without a merge` });
    const v = await look(opened.id);
    expect(v.pull!.closed).toMatchObject({ who: "priya", comment: "We're moving VAT into the pricing service instead." });
    expect(bandOf(v)!.headline).toBe("Closed on GitHub without a merge");
    expect(v.output?.step).toBe("review:closed");
    expect(v.steps.slice(-2).map((s) => s.state)).toEqual(["not_run", "not_run"]);
  });
});
