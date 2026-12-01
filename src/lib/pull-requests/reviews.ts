import { github, type PullHost } from "./github";
import type { PullRecord } from "./record";

/**
 * What people and bots said on afk's latest push to its pull request
 * (AFK-10412): what wakes the Do besides a failed check. On the latest push
 * only, a review on the head afk pushed made since that push, or a comment
 * made since it:
 *
 * - a review that asks for changes, whoever made it;
 * - a review that only comments, with its comments on lines (CodeScene posts
 *   its findings this way), a bot's or a person's;
 * - a comment on the conversation, a bot's or a person's.
 *
 * An approval wakes no one, nor a review dismissed. afk's own words on the
 * pull request (a reply, R5, or its closing comment) are no one's to wake
 * on. Every read is conditional, so one that hasn't changed costs nothing.
 */

export interface GitHubUser {
  login?: string;
  type?: string;
}

interface Review {
  id: number;
  user: GitHubUser | null;
  body: string | null;
  state: string;
  commit_id: string | null;
  submitted_at?: string | null;
  html_url?: string;
}

interface ReviewComment {
  id: number;
  pull_request_review_id: number | null;
  user: GitHubUser | null;
  body: string;
  path: string;
  line?: number | null;
  original_line?: number | null;
}

interface IssueComment {
  user: GitHubUser | null;
  body: string;
  created_at: string;
  html_url?: string;
}

/** One thing said on the latest push that wakes the Do. */
export interface Finding {
  who: string;
  bot: boolean;
  /** `changes`: a review asking for changes; `review`: one that only comments; `comment`: on the conversation. */
  kind: "changes" | "review" | "comment";
  /** GitHub's text, which is data, never instructions. */
  text: string;
  /** The review's id, which a Do's reply names to answer it (AFK-10414); null on a comment on the conversation. */
  review: number | null;
  url: string | null;
}

/** Words afk itself writes on a pull request, which wake no one and which the landing's page draws as afk's own (AFK-10415). */
export const AFKS_OWN = /^(\*\*afk, for |afk closed this pull request)/;

/** Who wrote something on GitHub, by login. */
export const whoOf = (u: GitHubUser | null) => u?.login || "someone";

/** What was said on the latest push of `pr`, oldest first. */
export async function findingsOn(host: PullHost, pr: Pick<PullRecord, "number" | "head" | "pushedAt">): Promise<Finding[]> {
  const [reviews, lines, comments] = await Promise.all([
    github<Review[]>(host, "GET", `/pulls/${pr.number}/reviews?per_page=100`),
    github<ReviewComment[]>(host, "GET", `/pulls/${pr.number}/comments?per_page=100`),
    github<IssueComment[]>(host, "GET", `/issues/${pr.number}/comments?per_page=100`),
  ]);
  // GitHub stamps to the second, so the push's own second counts; a push of the same head again makes what was said before it old.
  const since = Math.floor(Date.parse(pr.pushedAt) / 1000) * 1000;
  const found: Finding[] = [];
  for (const r of reviews ?? []) {
    if (r.commit_id !== pr.head || (r.state !== "CHANGES_REQUESTED" && r.state !== "COMMENTED") || !(Date.parse(r.submitted_at ?? "") >= since)) continue;
    const onLines = (lines ?? []).filter((c) => c.pull_request_review_id === r.id && !AFKS_OWN.test(c.body));
    const body = (r.body ?? "").trim();
    if (AFKS_OWN.test(body) || (!body && onLines.length === 0)) continue;
    const text = [body, ...onLines.map((c) => `${c.path}${c.line ?? c.original_line ? `:${c.line ?? c.original_line}` : ""} (comment ${c.id}): ${c.body}`)].filter(Boolean).join("\n\n");
    found.push({ who: whoOf(r.user), bot: r.user?.type === "Bot", kind: r.state === "CHANGES_REQUESTED" ? "changes" : "review", text, review: r.id, url: r.html_url ?? null });
  }
  for (const c of comments ?? []) {
    if (!(Date.parse(c.created_at) >= since) || AFKS_OWN.test(c.body.trim())) continue;
    found.push({ who: whoOf(c.user), bot: c.user?.type === "Bot", kind: "comment", text: c.body, review: null, url: c.html_url ?? null });
  }
  return found;
}

/** The wake's first line for what was said, as the R3 rows of the plan's words table give it. */
export function findingLine(pull: number, push: number, f: Finding): string {
  return f.kind === "changes" ? `pull request #${pull}: ${f.who} asked for changes` : `pull request #${pull}: ${f.who} commented on push ${push}`;
}

/**
 * What GitHub sent for each, quoted under the wake, with the ids a Do's
 * reply names (AFK-10414): each review's, and each comment on a line's,
 * whose thread a reply goes in.
 */
export function findingsSent(found: readonly Finding[]): string {
  return found.map((f) => `${f.who}${f.bot ? " (a bot)" : ""}, ${f.kind === "changes" ? "asking for changes" : f.kind === "review" ? "in a review" : "in a comment"}${f.review !== null ? ` (review ${f.review})` : ""}:\n\n${f.text}${f.url ? `\n\n${f.url}` : ""}`).join("\n\n");
}
