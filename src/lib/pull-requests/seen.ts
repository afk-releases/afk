import { execFile } from "node:child_process";
import { getConnection } from "../store/bound/connections";
import { github, type CheckRun, type CommitStatus, type MainRules, type PullHost } from "./github";
import type { PullRecord, PullSeen, SeenCheck, SeenLineComment, SeenReview } from "./record";
import { AFKS_OWN, whoOf, type GitHubUser } from "./reviews";

/**
 * What the watch keeps of a pull request on GitHub (AFK-10415): its checks
 * at the head afk pushed, its reviews and comments with their comments on
 * lines, the approvals main requires, and the checked commits' subjects,
 * kept on the landing's record so its page reads afk's store and never
 * GitHub. Every read here is one the watch makes anyway or a conditional
 * one, so an unchanged pull request costs nothing against the token's
 * hourly limit. afk's own words on GitHub, its replies and its closing
 * comment, are left out: the page draws a reply from the row's own record.
 */

/** The most of GitHub's text one body keeps: CodeScene's reviews run to 7,500 characters. */
const BODY_MAX = 20_000;
/** The most reviews and comments, and checks, a record keeps: the newest. */
const MOST = 60;
/** The most comments on lines one review keeps. */
const LINES_MOST = 30;

interface ReviewRead {
  id: number;
  user: GitHubUser | null;
  body: string | null;
  state: string;
  commit_id: string | null;
  submitted_at?: string | null;
  html_url?: string;
}

interface LineCommentRead {
  id: number;
  pull_request_review_id: number | null;
  in_reply_to_id?: number | null;
  user: GitHubUser | null;
  body: string;
  path: string;
  line?: number | null;
  original_line?: number | null;
}

interface IssueCommentRead {
  id: number;
  user: GitHubUser | null;
  body: string;
  created_at: string;
  html_url?: string;
}

const cut = (text: string | null | undefined) => {
  const t = (text ?? "").trim();
  return t.length > BODY_MAX ? `${t.slice(0, BODY_MAX)}… (cut)` : t;
};

/** The checks at afk's head as the page draws them, check runs and commit statuses alike, by name. */
export function seenChecks(runs: CheckRun[], statuses: CommitStatus[]): SeenCheck[] {
  const out: SeenCheck[] = [];
  for (const r of runs) {
    const ended = r.status === "completed";
    const c = r.conclusion ?? null;
    const state: SeenCheck["state"] = !ended ? (r.status === "in_progress" ? "running" : "queued") : c === "skipped" ? "skipped" : c === "success" || c === "neutral" ? "passed" : "failed";
    out.push({
      name: r.name,
      state,
      conclusion: c,
      startedAt: r.started_at ?? null,
      endedAt: ended ? (r.completed_at ?? null) : null,
      title: r.output?.title?.trim() || null,
      summary: cut(r.output?.summary) || null,
      url: r.html_url || r.details_url || null,
      app: r.app?.name || r.app?.slug || null,
    });
  }
  for (const s of statuses) {
    const ended = s.state !== "pending";
    out.push({
      name: s.context,
      state: !ended ? "running" : s.state === "success" ? "passed" : "failed",
      conclusion: ended ? s.state : null,
      startedAt: s.created_at ?? null,
      endedAt: ended ? (s.updated_at ?? null) : null,
      title: s.description?.trim() || null,
      summary: null,
      url: s.target_url || null,
      app: null,
    });
  }
  // By name, so the box keeps its order whichever reported last.
  return out.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MOST);
}

/**
 * Its reviews and the comments on its conversation, oldest first, each
 * review with its comments on lines and the replies people made in their
 * threads. A review dismissed keeps the time the watch first read it so,
 * from the record it last kept.
 */
export function seenReviews(reviews: ReviewRead[], lines: LineCommentRead[], comments: IssueCommentRead[], was: SeenReview[], now: string): SeenReview[] {
  const before = new Map(was.map((r) => [`${r.kind}:${r.id}`, r]));
  // A reply in a thread hangs under the review its thread opened in.
  const threadOf = new Map<number, number | null>();
  for (const c of lines) if (!c.in_reply_to_id) threadOf.set(c.id, c.pull_request_review_id);
  const out: SeenReview[] = [];
  for (const r of reviews) {
    const body = cut(r.body);
    if (AFKS_OWN.test(body)) continue;
    const onLines: SeenLineComment[] = lines
      .filter((c) => !AFKS_OWN.test(c.body.trim()) && (c.in_reply_to_id ? threadOf.get(c.in_reply_to_id) : c.pull_request_review_id) === r.id)
      .slice(0, LINES_MOST)
      .map((c) => ({ id: c.id, who: whoOf(c.user), path: c.path, line: c.line ?? c.original_line ?? null, body: cut(c.body), replyTo: c.in_reply_to_id ?? null }));
    // A review that only carries replies in threads others opened is GitHub's frame for them, not a review of its own.
    if (r.state === "COMMENTED" && !body && onLines.every((c) => c.replyTo !== null)) continue;
    const state = (["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const).find((s) => s === r.state) ?? "COMMENTED";
    const kept = before.get(`review:${r.id}`);
    out.push({
      id: r.id,
      kind: "review",
      who: whoOf(r.user),
      bot: r.user?.type === "Bot",
      state,
      head: r.commit_id,
      at: r.submitted_at ?? null,
      ...(state === "DISMISSED" ? { dismissedAt: kept?.dismissedAt ?? now } : {}),
      body,
      url: r.html_url ?? null,
      lines: onLines,
    });
  }
  for (const c of comments) {
    const body = cut(c.body);
    if (AFKS_OWN.test(body)) continue;
    out.push({ id: c.id, kind: "comment", who: whoOf(c.user), bot: c.user?.type === "Bot", state: "COMMENTED", head: null, at: c.created_at, body, url: c.html_url ?? null, lines: [] });
  }
  return out.sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? "")).slice(-MOST);
}

/** Who a token connection's credential is, as the host names it, read once and kept from then; none for afk's App, which names itself. */
async function throughOf(host: PullHost, was: PullSeen["through"]): Promise<PullSeen["through"]> {
  // afk's App names itself on GitHub; only a token connection's person needs reading.
  if (host.via.kind !== "token") return undefined;
  if (was) return was;
  const connection = await getConnection(host.via.route.connectionId).catch(() => null);
  return { who: connection?.identity.name ?? null };
}

/** The checked commits' subjects, from afk's remote, read once a head. */
async function subjectsOf(bare: string, pr: PullRecord): Promise<string[]> {
  if (pr.seen?.head === pr.head && pr.seen.subjects) return pr.seen.subjects;
  if (pr.commits.length === 0) return [];
  return new Promise((resolve) =>
    execFile("git", ["log", "--no-walk=unsorted", "--format=%s", ...pr.commits], { cwd: bare, maxBuffer: 4 * 1024 * 1024 }, (e, out) => resolve(e ? [] : String(out).split("\n").filter(Boolean))),
  );
}

/**
 * What the watch reads of one pull request now, from the checks it already
 * read at afk's head: the reviews and comments are read here, each read
 * conditional. A refused merge stays until afk pushes again.
 */
export async function seenOn(o: { host: PullHost; bare: string; pr: PullRecord; rules: Pick<MainRules, "approvals">; runs: CheckRun[]; statuses: CommitStatus[]; now: string }): Promise<PullSeen> {
  const { host, pr } = o;
  const was = pr.seen;
  const [reviews, lines, comments, through, subjects] = await Promise.all([
    github<ReviewRead[]>(host, "GET", `/pulls/${pr.number}/reviews?per_page=100`),
    github<LineCommentRead[]>(host, "GET", `/pulls/${pr.number}/comments?per_page=100`),
    github<IssueCommentRead[]>(host, "GET", `/issues/${pr.number}/comments?per_page=100`),
    throughOf(host, was?.through),
    subjectsOf(o.bare, pr),
  ]);
  return {
    head: pr.head,
    checks: seenChecks(o.runs, o.statuses),
    reviews: seenReviews(reviews ?? [], lines ?? [], comments ?? [], was?.reviews ?? [], o.now),
    approvals: o.rules.approvals,
    ...(was?.refused && was.head === pr.head ? { refused: was.refused } : {}),
    subjects,
    ...(through ? { through } : {}),
  };
}

/**
 * Who closed a pull request, when, and the comment they closed it with:
 * their newest comment on the conversation within a minute of the close.
 */
export async function closedOn(host: PullHost, number: number, who: string, at: string | null): Promise<NonNullable<PullSeen["closed"]>> {
  const comments = await github<IssueCommentRead[]>(host, "GET", `/issues/${number}/comments?per_page=100`).catch(() => [] as IssueCommentRead[]);
  const closedAt = at ? Date.parse(at) : null;
  const theirs = (comments ?? []).filter((c) => whoOf(c.user) === who && !AFKS_OWN.test(c.body.trim()) && (closedAt === null || Math.abs(Date.parse(c.created_at) - closedAt) <= 60_000));
  const said = theirs.at(-1) ?? null;
  return { who, at, comment: said ? cut(said.body) : null, url: said?.html_url ?? null };
}

/** A value as JSON with every object's keys sorted, since the store's jsonb gives keys back in an order of its own. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Whether what the watch read differs from what the record keeps, so a write is due. */
export function seenChanged(was: PullSeen | undefined, now: PullSeen): boolean {
  return canonical(was ?? null) !== canonical(now);
}
