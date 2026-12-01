import { describe, expect, it } from "vitest";
import type { Landing, PullView } from "./domain/chrome-status";
import { pullCard, pullGroup, pullPick, pullShown, pullSteps, pullView } from "./pull-landing";
import { githubWait, githubWords, pullBand, pullCardLine, reviewDetail, reviewWords } from "./pull-landing-words";
import { pullCarried, type PullRecord, type PullSeen, type SeenReview } from "./pull-requests/record";

/**
 * A landing through a pull request as its page reads it (AFK-10415): the
 * rows of one pull request read as one landing, and the words each state the
 * design's boards draw. Pure: rows are made here as the lander and the watch
 * write them, and `lander-pulls-page.test.ts` drives the same through the
 * real lander against the GitHub stand-in.
 */

const T = (m: number) => new Date(Date.UTC(2026, 10, 26, 9, 0) + m * 60_000).toISOString();
const NOW = Date.parse(T(0));
const when = (iso: string) => iso.slice(11, 16);

type Row = Pick<Landing, "id" | "state" | "step" | "createdAt" | "startedAt" | "endedAt" | "landedSha" | "result">;

const record = (over: Partial<PullRecord> = {}): PullRecord => ({
  number: 57,
  url: "https://github.example/acme/shop-api/pull/57",
  branch: "s/ACME-142/vat-per-line",
  head: "a1b2c3d4e5f6",
  base: "0000000base0",
  commits: ["c1"],
  pushedAt: T(14),
  method: "rebase",
  push: 1,
  ...over,
});

const seen = (over: Partial<PullSeen> = {}): PullSeen => ({ head: "a1b2c3d4e5f6", checks: [], reviews: [], approvals: 1, ...over });

const review = (over: Partial<SeenReview> = {}): SeenReview => ({
  id: 9,
  kind: "review",
  who: "codescene[bot]",
  bot: true,
  state: "COMMENTED",
  head: "a1b2c3d4e5f6",
  at: T(21),
  body: "## Code Health declined in 2 files",
  url: "https://github.example/acme/shop-api/pull/57#pullrequestreview-9",
  lines: [{ id: 31, who: "codescene[bot]", path: "src/basket/price.ts", line: 42, body: "Complex Method", replyTo: null }],
  ...over,
});

const row = (id: string, state: Landing["state"], result: Record<string, unknown> | null, over: Partial<Row> = {}): Row => ({
  id,
  state,
  step: null,
  createdAt: T(10),
  startedAt: T(10),
  endedAt: state === "in_review" || state === "queued" || state === "running" ? null : T(30),
  landedSha: null,
  result,
  ...over,
});

const passed = (name: string, end: number) => ({ name, state: "passed" as const, conclusion: "success", startedAt: T(end - 2), endedAt: T(end), title: null, summary: null, url: null, app: null });

describe("the rows of one pull request (AFK-10415)", () => {
  it("reads every row of one pull request as one landing, the newest driving it, from any row's address", () => {
    const rows = [
      row("r2", "in_review", { pullRequest: record({ push: 2, head: "e4f5a6b7", pushedAt: T(52) }) }, { createdAt: T(50) }),
      row("r1", "failed", { pullRequest: record(), github: { line: "pull request #57: codescene[bot] commented on push 1", next: "", sent: "" } }),
      row("old", "landed", { pullRequest: record({ number: 41 }) }, { createdAt: T(-100) }),
    ];
    for (const id of ["r1", "r2"]) {
      const g = pullGroup(rows, id)!;
      expect(g.live.id).toBe("r2");
      expect(g.rows.map((r) => r.id)).toEqual(["r2", "r1"]);
    }
    expect(pullGroup(rows, "old")!.rows.map((r) => r.id)).toEqual(["old"]);
  });

  it("takes a later push still on the lander into the pull request it is for, but not once that pull request is closed or merged", () => {
    const open = [row("next", "running", null, { createdAt: T(60) }), row("r1", "failed", { pullRequest: record() })];
    expect(pullGroup(open, "next")!.rows.map((r) => r.id)).toEqual(["next", "r1"]);
    expect(pullGroup(open, "r1")!.live.id).toBe("next");
    const closed = [row("next", "running", null, { createdAt: T(60) }), row("r1", "failed", { pullRequest: record({ closed: "priya closed it on GitHub" }) })];
    expect(pullGroup(closed, "next")).toBeNull();
    expect(pullGroup(closed, "r1")!.rows.map((r) => r.id)).toEqual(["r1"]);
    expect(pullGroup([row("first", "queued", null)], "first")).toBeNull();
  });
});

describe("what the page reads of a pull request", () => {
  it("lists every push newest first, why each was made and what came of it, a person's commit unnumbered above the push it came on", () => {
    const r1 = row("r1", "failed", { pullRequest: record(), github: { line: "pull request #57: codescene[bot] commented on push 1", next: "", sent: "" } }, { endedAt: T(21) });
    // Push 3 brought push 2's row up to date, and a person then added a commit on top of it.
    const pr3 = {
      ...record({ push: 2, head: "e4f5a6b7", pushedAt: T(52) }),
      ...pullCarried(record({ push: 2, head: "e4f5a6b7", pushedAt: T(52), updating: "main on GitHub moved to 9c8d7e6" }), true),
      push: 3,
      head: "9c8d7e6f",
      pushedAt: T(244),
      theirs: [{ sha: "7a6b5c4d", who: "priya", subject: "Name the VAT rate constant", patchId: null, merge: false }],
    };
    const r2 = row("r2", "failed", { pullRequest: pr3, github: { line: "pull request #57: priya added a commit", next: "", sent: "" } }, { createdAt: T(50), endedAt: T(311) });
    const view = pullView(pullGroup([r2, r1], "r1")!);
    expect(view.pushes.map((p) => [p.push, p.head, p.why])).toEqual([
      [null, "7a6b5c4d", "priya's commit *Name the VAT rate constant*, not pushed by afk. The Do takes it in and asks for its Verify again; afk merges only once that passes."],
      [3, "9c8d7e6f", "Brought up to date with main: main on GitHub moved to 9c8d7e6."],
      [2, "e4f5a6b7", "The Do pushed again after codescene[bot] commented on push 1."],
      [1, "a1b2c3d4e5f6", "Opened the pull request."],
    ]);
    expect(view.pushes.find((p) => p.push === 1)!.came).toEqual({ text: "codescene[bot] commented on push 1", at: T(21), then: "and the Do woke" });
    expect(view.woke).toBe("priya added a commit");
  });

  it("numbers each review by the push it was on, and puts each of afk's replies under what it answers", () => {
    const pr = record({ seen: seen({ reviews: [review()] }) });
    const replies = [
      { at: T(25), id: 1, url: null, answers: { comment: 31 }, body: "**afk, for ACME-142:** split in two" },
      { at: T(26), id: 2, url: null, answers: { review: 9 }, body: "**afk, for ACME-142:** every finding is fixed" },
      { at: T(27), id: 3, url: null, answers: null, body: "**afk, for ACME-142:** pushed the fix" },
    ];
    const view = pullView(pullGroup([row("r1", "in_review", { pullRequest: pr, replies })], "r1")!);
    const [bot, afks] = view.reviews;
    expect(bot).toMatchObject({ key: "review:9", push: 1 });
    expect(bot.lines[0].replies.map((r) => r.body)).toEqual(["**afk, for ACME-142:** split in two"]);
    expect(bot.replies.map((r) => r.body)).toEqual(["**afk, for ACME-142:** every finding is fixed"]);
    expect(afks).toMatchObject({ key: "afk:3", who: "afk", kind: "comment" });
    expect(reviewDetail(bot)).toBe("commented, push 1 · 1 on lines");
  });

  it("carries GitHub's words for the shown step alone, each other review and check kept by its count (Verify round 1, F2)", () => {
    const reviews = [review(), review({ id: 10, who: "carol", bot: false, body: "x".repeat(7_500), lines: [] })];
    const checks = [{ ...passed("build", -1), summary: "**112** passed" }, { ...passed("lint", -1), summary: "clean" }];
    const view = pullView(pullGroup([row("r1", "in_review", { pullRequest: record({ seen: seen({ reviews, checks }) }), replies: [{ at: T(25), id: 1, url: null, answers: { comment: 31 }, body: "afk's" }] })], "r1")!);
    const shown = pullShown(view, "review:review:9");
    expect(shown.reviews.map((r) => [r.key, r.sent, r.body.length, r.lines.length])).toEqual([
      ["review:9", true, view.reviews[0].body.length, 1],
      ["review:10", false, 0, 0],
    ]);
    expect(shown.reviews[0].lines[0].replies).toHaveLength(1);
    expect(shown.checks.map((c) => [c.name, c.sent, c.summary])).toEqual([
      ["build", false, null],
      ["lint", false, null],
    ]);
    const check = pullShown(view, "github:lint");
    expect(check.checks.map((c) => c.summary)).toEqual([null, "clean"]);
    expect(check.reviews.every((r) => !r.sent && r.body === "" && r.lines.every((l) => l.body === "" && l.replies.length === 0))).toBe(true);
    // Its steps are drawn before, so each review's row keeps its count of comments on lines.
    expect(JSON.stringify(shown).length).toBeLessThan(JSON.stringify(view).length - 7_000);
  });

  it("counts an approval only where it is the reviewer's latest verdict, never one dismissed", () => {
    const reviews = [review({ id: 1, who: "priya", bot: false, state: "APPROVED", at: T(1), lines: [] }), review({ id: 2, who: "carol", bot: false, state: "DISMISSED", at: T(2), lines: [] }), review({ id: 3, who: "dave", state: "APPROVED", at: T(3), lines: [] }), review({ id: 4, who: "dave", state: "CHANGES_REQUESTED", at: T(4), lines: [] })];
    const view = pullView(pullGroup([row("r1", "in_review", { pullRequest: record({ seen: seen({ reviews, approvals: 2 }) }) })], "r1")!);
    expect(view.approvals).toEqual({ required: 2, given: ["priya"] });
    expect(reviewWords(view)).toBe("1 of 2 approvals");
  });
});

/** A group's view and steps at NOW. */
function drawn(rows: Row[], id = rows[0].id) {
  const g = pullGroup(rows, id)!;
  const view = pullView(g);
  return { view, steps: pullSteps(g.live, view, NOW), live: g.live };
}

const band = (rows: Row[], now = NOW, wake = true) => {
  const { view, live } = drawn(rows);
  return pullBand({ state: live.state, endedAt: live.endedAt, doSleeps: true, landedSha: live.landedSha }, view, now, when, wake);
};

describe("each state the design's page boards draw", () => {
  it("page-checks: checks running on GitHub, how many reported, and until when afk waits for more", () => {
    const checks = [passed("build / test", -1), { ...passed("CodeScene", 0), state: "running" as const, endedAt: null, conclusion: null }];
    const rows = [row("r1", "in_review", { pullRequest: record({ pushedAt: T(-3), seen: seen({ checks }) }) })];
    expect(band(rows)).toEqual({ headline: "Checks running on GitHub · 3 min", line: "1 of 2 checks reported · afk waits for more until 09:02, 5 min after the push", tone: "running" });
    const { steps, view } = drawn(rows);
    expect(steps.map((s) => [s.id, s.state])).toEqual([
      ["push", "passed"],
      ["github", "running"],
      ["github:build / test", "passed"],
      ["github:CodeScene", "running"],
      ["review", "waiting"],
      ["review:approval", "waiting"],
      ["merge", "pending"],
      ["update", "pending"],
    ]);
    expect(steps[0].detail).toBe("opened #57");
    expect(pullPick("in_review", view, steps)).toBe("github:CodeScene");
    expect(pullCardLine(pullCard(rows[0])!, NOW)).toBe("checks running on GitHub · 3 min");
  });

  it("page-findings: back with the Do, the cause from the review's own state, and the review it woke with picked", () => {
    const pr = record({ seen: seen({ checks: [passed("build / test", 18)], reviews: [review()] }) });
    const rows = [row("r1", "failed", { pullRequest: pr, github: { line: "pull request #57: codescene[bot] commented on push 1", next: "", sent: "" } }, { endedAt: T(21) })];
    expect(band(rows)).toMatchObject({ headline: "Back with the Do: codescene[bot] commented on push 1", line: "codescene[bot] commented on push 1 at 09:21, and the Do wakes with it when a slot is free · the pull request stays open" });
    const { steps, view } = drawn(rows);
    expect(steps.find((s) => s.id === "review")).toMatchObject({ state: "commented", detail: "1 approval needed" });
    expect(steps.find((s) => s.id === "review:review:9")).toMatchObject({ state: "commented", label: "codescene", detail: "commented, push 1 · 1 on lines" });
    expect(pullPick("failed", view, steps)).toBe("review:review:9");
    const asked = [{ ...rows[0], result: { ...rows[0].result, github: { line: "pull request #57: carol asked for changes", next: "", sent: "" } } }];
    expect(band(asked)!.headline).toBe("Back with the Do: carol asked for changes");
    expect(pullCardLine(pullCard(rows[0])!, NOW)).toBe("back with the Do: codescene[bot] commented on push 1");
  });

  it("page-review: waiting for an approval, how long in hours and days with no time left, and Push to GitHub picked", () => {
    const pr = record({ push: 2, head: "e4f5a6b7", pushedAt: T(-200), seen: seen({ head: "e4f5a6b7", checks: [passed("build / test", -192)], reviews: [review({ head: "e4f5a6b7", state: "APPROVED", lines: [], body: "" })] }) });
    const rows = [row("r2", "in_review", { pullRequest: pr })];
    // A bot's approval stands as GitHub's rules read the stand-in's; here main needs two.
    rows[0].result!.pullRequest = { ...pr, seen: { ...pr.seen!, approvals: 2 } };
    expect(band(rows)).toEqual({ headline: "Waiting for 1 approval on GitHub · 3h 12m", line: "Checks passed at 05:48 · codescene[bot] approved · no reviewer has looked yet", tone: "wait" });
    const { steps, view } = drawn(rows);
    expect(steps.find((s) => s.id === "review:approval")).toMatchObject({ label: "An approval", state: "waiting", waitedMs: 192 * 60_000 });
    expect(pullPick("in_review", view, steps)).toBe("push");
    expect(pullCardLine(pullCard(rows[0])!, NOW)).toBe("waiting for 1 approval on GitHub · 3h 12m");
    expect(pullCardLine(pullCard(rows[0])!, NOW + 27 * 3_600_000)).toBe("waiting for 1 approval on GitHub · 1d 6h");
  });

  it("page-uptodate: checks again after an update from main, and the approval the push dismissed", () => {
    const before = record({ push: 2, head: "e4f5a6b7", pushedAt: T(-60), updating: "main on GitHub moved to 9c8d7e6" });
    const reviews = [review({ who: "priya", bot: false, head: "e4f5a6b7", state: "DISMISSED", lines: [], body: "Looks good." })];
    const pr = { ...before, ...pullCarried(before, true), push: 3, head: "9c8d7e6f", pushedAt: T(-2), seen: seen({ head: "9c8d7e6f", reviews, checks: [{ ...passed("CodeScene", 0), state: "running" as const, endedAt: null }] }) };
    expect(band([row("r2", "in_review", { pullRequest: pr })])).toEqual({
      headline: "Checks again after an update from main · 2 min",
      line: "Brought up to date with main: main on GitHub moved to 9c8d7e6 · 0 of 1 check reported · afk waits for more until 09:03, 5 min after the push · priya's approval was dismissed by the push, so 1 approval is needed again",
      tone: "running",
    });
  });

  it("page-commit: a person's commit sends it back, Push to GitHub marked and picked", () => {
    const pr = record({ push: 3, theirs: [{ sha: "7a6b5c4d", who: "priya", subject: "Name the VAT rate constant", patchId: null, merge: false }] });
    const rows = [row("r2", "failed", { pullRequest: pr, github: { line: "pull request #57: priya added a commit", next: "", sent: "" } }, { endedAt: T(11) })];
    expect(band(rows)).toMatchObject({ headline: "Back with the Do: priya added a commit", line: "priya's commit is on the pull request, not yet Verified · the Do wakes to take it in and ask for its Verify again" });
    const { steps, view } = drawn(rows);
    expect(steps[0]).toMatchObject({ id: "push", state: "commented", detail: "push 3" });
    expect(pullPick("failed", view, steps)).toBe("push");
  });

  it("page-merged: merged on GitHub as its commit, how long it took, the commits with afk's messages, and afk's main updated", () => {
    const pr = record({ push: 4, mergedBy: null, landed: ["1c0b9a8", "4f1c2d9"], commits: ["c1", "c2"], seen: seen({ subjects: ["Basket totals round VAT per line (ACME-142)", "The VAT rate is one named constant (ACME-142)"] }) });
    const rows = [row("r3", "landed", { pullRequest: pr }, { createdAt: T(-1800), landedSha: "4f1c2d9", endedAt: T(0) })];
    expect(band(rows)).toEqual({ headline: "Merged on GitHub as 4f1c2d9", line: "Took 1d 6h · merged 09:00 by afk · afk's main is at 4f1c2d9", tone: "done" });
    const { steps, view } = drawn(rows);
    expect(view.merged!.commits).toEqual([
      { sha: "1c0b9a8", subject: "Basket totals round VAT per line (ACME-142)" },
      { sha: "4f1c2d9", subject: "The VAT rate is one named constant (ACME-142)" },
    ]);
    expect(steps.slice(-2).map((s) => [s.id, s.state, s.detail])).toEqual([
      ["merge", "passed", "rebase"],
      ["update", "passed", null],
    ]);
    expect(pullPick("landed", view, steps)).toBe("merge");
    expect(pullCardLine(pullCard(rows[0])!, NOW)).toBe("merged on GitHub as 4f1c2d9");
  });

  it("a merge that isn't afk's checked landing: its own band and card line, Update afk's main not run", () => {
    const rows = [row("r1", "merged", { pullRequest: record(), unchecked: { cause: { kind: "commit", who: "priya" } } })];
    expect(band(rows)).toEqual({ headline: "Merged on GitHub, not as afk checked it", line: "A commit by priya came in with it · afk's main is unchanged · the ops manager was told", tone: "back" });
    expect(drawn(rows).steps.slice(-2).map((s) => s.state)).toEqual(["passed", "not_run"]);
    expect(pullCardLine(pullCard(rows[0])!, NOW)).toBe("merged on GitHub, not as checked");
  });

  it("page-closed: closed without a merge, the closer's comment picked, the merge and afk's main not run", () => {
    const pr = record({ closed: "priya closed it on GitHub", seen: seen({ closed: { who: "priya", at: T(140), comment: "We're moving VAT into the pricing service.", url: null } }) });
    const rows = [row("r1", "failed", { pullRequest: pr, github: { line: "pull request #57: priya closed it without a merge", next: "", sent: "" } })];
    expect(band(rows)).toEqual({ headline: "Closed on GitHub without a merge", line: "priya closed it at 11:20 with a comment · afk's main is unchanged · the Do wakes with it when a slot is free", tone: "failed" });
    expect(band(rows, NOW, false)!.line).toBe("priya closed it at 11:20 with a comment · afk's main is unchanged");
    const { steps, view } = drawn(rows);
    expect(steps.find((s) => s.id === "review:closed")).toMatchObject({ state: "commented", detail: "closed it" });
    expect(steps.slice(-2).map((s) => s.state)).toEqual(["not_run", "not_run"]);
    expect(pullPick("failed", view, steps)).toBe("review:closed");
  });

  it("page-refused: GitHub refused a merge it had allowed, afk waits, and the merge is marked and picked", () => {
    const pr = record({ push: 3, seen: seen({ approvals: 2, checks: [passed("build", -10)], reviews: [review({ who: "priya", bot: false, state: "APPROVED", lines: [] })], refused: { at: T(0), said: "At least 2 approving reviews are required by reviewers with write access." } }) });
    const rows = [row("r1", "in_review", { pullRequest: pr })];
    expect(band(rows)).toEqual({ headline: "GitHub refused the merge · waiting for 1 more approval", line: "At 09:00 GitHub answered: At least 2 approving reviews are required by reviewers with write access. · afk merges once it allows", tone: "wait" });
    const { steps, view } = drawn(rows);
    expect(steps.find((s) => s.id === "merge")).toMatchObject({ state: "failed", detail: "refused" });
    expect(pullPick("in_review", view, steps)).toBe("merge");
    expect(pullCardLine(pullCard(rows[0])!, NOW + 8 * 60_000)).toBe("GitHub refused the merge, afk waits · 8 min");
  });

  it("before its first push opens one, every GitHub step is still to come", () => {
    expect(pullSteps({ state: "running", step: "checking: suite" }, null, NOW).map((s) => [s.id, s.state])).toEqual([
      ["push", "pending"],
      ["github", "pending"],
      ["review", "pending"],
      ["merge", "pending"],
      ["update", "pending"],
    ]);
  });
});

describe("the words of a wait on GitHub (design v4)", () => {
  it("reads minutes, then hours and minutes past an hour, then days and hours past a day", () => {
    expect([30_000, 2 * 60_000, 192 * 60_000, 30 * 3_600_000].map(githubWait)).toEqual(["1 min", "2 min", "3h 12m", "1d 6h"]);
  });

  it("says what the box of checks on GitHub came to", () => {
    const c = (state: PullView["checks"][number]["state"]) => ({ state });
    expect(githubWords([c("passed"), c("passed"), c("skipped")], "in_review")).toBe("2 passed, 1 skipped");
    expect(githubWords([c("failed"), c("passed")], "failed")).toBe("1 failed, 1 passed");
    expect(githubWords([c("running"), c("passed")], "in_review")).toBe("1 of 2 reported");
    expect(githubWords([], "in_review")).toBe("none reported yet");
  });
});
