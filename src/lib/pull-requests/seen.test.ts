import { describe, expect, it } from "vitest";
import { seenChanged, seenChecks, seenReviews } from "./seen";
import type { PullSeen } from "./record";

/**
 * What the watch keeps of a pull request on GitHub (AFK-10415): its checks
 * by name, its reviews with their comments on lines, afk's own words left
 * out, and a change read as one only where something GitHub said changed.
 */

const user = (login: string, type = "User") => ({ login, type });

describe("what the watch keeps of a pull request", () => {
  it("keeps check runs and commit statuses alike, by name, with their times, title and summary", () => {
    const checks = seenChecks(
      [
        { name: "suite", status: "completed", conclusion: "failure", output: { title: "3 failed", summary: "## Failed\n- a" }, html_url: "https://gh/run/1", started_at: "t1", completed_at: "t2", app: { name: "CI" } },
        { name: "lint", status: "queued", conclusion: null },
        { name: "docs", status: "completed", conclusion: "skipped" },
      ],
      [{ context: "deploy/preview", state: "pending", description: "Deploying", target_url: "https://preview", created_at: "t3" }],
    );
    expect(checks.map((c) => [c.name, c.state])).toEqual([
      ["deploy/preview", "running"],
      ["docs", "skipped"],
      ["lint", "queued"],
      ["suite", "failed"],
    ]);
    expect(checks[3]).toEqual({ name: "suite", state: "failed", conclusion: "failure", startedAt: "t1", endedAt: "t2", title: "3 failed", summary: "## Failed\n- a", url: "https://gh/run/1", app: "CI" });
    expect(checks[0]).toMatchObject({ title: "Deploying", url: "https://preview", startedAt: "t3", endedAt: null });
  });

  it("keeps each review with its comments on lines and the replies in their threads, leaves afk's own words out, and keeps when a review was first read dismissed", () => {
    const reviews = [
      { id: 1, user: user("codescene[bot]", "Bot"), body: "## Findings", state: "COMMENTED", commit_id: "h1", submitted_at: "2026-11-26T09:21:00Z", html_url: "u1" },
      { id: 2, user: user("priya"), body: "", state: "DISMISSED", commit_id: "h1", submitted_at: "2026-11-26T09:30:00Z" },
      { id: 3, user: user("afk-bot"), body: "**afk, for ACME-142:** done", state: "COMMENTED", commit_id: "h1", submitted_at: "2026-11-26T09:40:00Z" },
      // GitHub's frame for a reply in a thread someone else opened.
      { id: 4, user: user("carol"), body: "", state: "COMMENTED", commit_id: "h1", submitted_at: "2026-11-26T09:50:00Z" },
    ];
    const lines = [
      { id: 11, pull_request_review_id: 1, user: user("codescene[bot]", "Bot"), body: "Complex Method", path: "a.ts", line: 4 },
      { id: 12, pull_request_review_id: 4, in_reply_to_id: 11, user: user("carol"), body: "Agreed", path: "a.ts", line: 4 },
      { id: 13, pull_request_review_id: 3, in_reply_to_id: 11, user: user("afk-bot"), body: "**afk, for ACME-142:** split", path: "a.ts", line: 4 },
    ];
    const comments = [
      { id: 21, user: user("dave"), body: "Why per line?", created_at: "2026-11-26T09:25:00Z" },
      { id: 22, user: user("afk-bot"), body: "afk closed this pull request: ACME-142", created_at: "2026-11-26T09:26:00Z" },
    ];
    const was = [{ id: 2, kind: "review" as const, who: "priya", bot: false, state: "DISMISSED" as const, head: "h1", at: null, dismissedAt: "2026-11-26T13:04:00Z", body: "", url: null, lines: [] }];
    const kept = seenReviews(reviews, lines, comments, was, "2026-11-26T14:00:00Z");
    expect(kept.map((r) => [r.kind, r.id, r.who, r.state])).toEqual([
      ["review", 1, "codescene[bot]", "COMMENTED"],
      ["comment", 21, "dave", "COMMENTED"],
      ["review", 2, "priya", "DISMISSED"],
    ]);
    expect(kept[0]).toMatchObject({ bot: true, head: "h1", url: "u1", lines: [{ id: 11, who: "codescene[bot]", path: "a.ts", line: 4, body: "Complex Method", replyTo: null }, { id: 12, who: "carol", body: "Agreed", replyTo: 11 }] });
    expect(kept[2].dismissedAt).toBe("2026-11-26T13:04:00Z");
    expect(seenReviews(reviews, lines, comments, [], "2026-11-26T14:00:00Z")[2].dismissedAt).toBe("2026-11-26T14:00:00Z");
  });

  it("reads a record given back by the store with its keys in another order as unchanged", () => {
    const now: PullSeen = { head: "h", checks: [], reviews: [], approvals: 1, subjects: ["A"], through: { who: null } };
    const fromStore = JSON.parse('{"head":"h","checks":[],"reviews":[],"through":{"who":null},"subjects":["A"],"approvals":1}') as PullSeen;
    expect(seenChanged(fromStore, now)).toBe(false);
    expect(seenChanged(fromStore, { ...now, approvals: 2 })).toBe(true);
    expect(seenChanged(undefined, now)).toBe(true);
  });
});
