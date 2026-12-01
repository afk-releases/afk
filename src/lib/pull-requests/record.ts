import type { PullRequestMethod } from "../domain/products";
import type { TodoOutcome } from "../domain/todos";
import type { MergeMessage, PullBy } from "./github";

/**
 * What a landing through a pull request keeps on its row (AFK-10411), and
 * the words afk writes on GitHub for it. The row's `result.pullRequest`
 * holds the pull request, the head afk pushed and checked, the base its
 * gates ran on and the checked commits, oldest first; once a merge is judged
 * a checked landing, the commits it put on main too (`landed`), which are
 * all `judgeRange` counts as afk's on such a repo (AFK-10413).
 */

export interface PullRecord {
  number: number;
  url: string;
  /** The branch on GitHub: `s/<ref>/<branch>`, as on afk's remote. */
  branch: string;
  /** The head afk pushed and checked. */
  head: string;
  /** The main afk's gates last ran on, which the merge must go onto. */
  base: string;
  /** The checked commits, oldest first; afk's remote keeps them at {@link pullRef}. */
  commits: string[];
  /** When afk last pushed, from which its wait for checks to appear runs. */
  pushedAt: string;
  method: PullRequestMethod;
  /**
   * Whose credential pushed it and opened it on GitHub (AFK-10418): afk's
   * App on an installation, or a client's token connection. Absent on a
   * record from before it was kept, which was always a token connection's.
   */
  by?: PullBy;
  /**
   * Where afk added it to main's merge queue (AFK-10417): when, and the
   * commit on the queue's branch its checks run on, as afk last read it.
   */
  queue?: { at: string; head: string | null; position: number | null };
  /**
   * Where afk holds it as the lander's own step (AFK-10417, Verification
   * standard 2.36): since when and why, through no fault of the change.
   */
  held?: { since: string; why: string };
  /** The commits a checked landing put on main, oldest first. */
  landed?: string[];
  /** Who merged it on GitHub, by login. */
  mergedBy?: string | null;
  /**
   * Which of afk's pushes to the pull request this landing made, counted
   * from 1 (AFK-10412): each later `land` and each bringing up to date is
   * the next. A person's commit is no push of afk's, and isn't counted.
   */
  push?: number;
  /**
   * The head GitHub held when afk last read one it didn't push (AFK-10412):
   * a person's commit, or GitHub's *Update branch* merge, which the next
   * push leases on in place of `head`.
   */
  onGitHub?: string;
  /** People's commits on the pull request afk hasn't pushed over, oldest first: the next push must carry each by patch-id (AFK-10412). */
  theirs?: TheirCommit[];
  /** Set once afk closed the pull request, or GitHub said someone did: no later `land` takes it on (AFK-10412). */
  closed?: string;
  /** Why the watch sent it back to be brought up to date, which the next push of the same row was made for (AFK-10415). */
  updating?: string;
  /** Why this push was made, where it brought the pull request up to date with main (AFK-10415). */
  why?: string;
  /** This row's own pushes before its latest, oldest first: each bringing up to date is a push of the same row (AFK-10415). */
  earlier?: EarlierPush[];
  /** What the watch last read of the pull request on GitHub, which the landing's page draws (AFK-10415). */
  seen?: PullSeen;
}

/** One of a row's own pushes before its latest (AFK-10415). */
export interface EarlierPush {
  push: number;
  head: string;
  pushedAt: string;
  why?: string;
}

/** A check on GitHub at the head afk pushed, as the watch read it (AFK-10415): a check run or a commit status. */
export interface SeenCheck {
  name: string;
  state: "queued" | "running" | "passed" | "failed" | "skipped";
  /** GitHub's own word for how it ended: success, failure, neutral, cancelled… */
  conclusion: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** Its title and summary as GitHub gives them, markdown; a commit status's description is its title. */
  title: string | null;
  summary: string | null;
  url: string | null;
  /** The app that ran it, where GitHub names one. */
  app: string | null;
}

/** A comment on a line of the pull request (AFK-10415). */
export interface SeenLineComment {
  id: number;
  who: string;
  path: string;
  line: number | null;
  body: string;
  /** The comment it answers in its thread, where it is a reply. */
  replyTo: number | null;
}

/** A review, or a comment on the conversation, as the watch read it (AFK-10415). */
export interface SeenReview {
  id: number;
  kind: "review" | "comment";
  who: string;
  bot: boolean;
  /** GitHub's state for a review; `COMMENTED` for a comment on the conversation. */
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  /** The head it was made on, which says which push it was on; null on a comment on the conversation. */
  head: string | null;
  at: string | null;
  /** When the watch first read it dismissed, since GitHub keeps no time for that. */
  dismissedAt?: string;
  body: string;
  url: string | null;
  lines: SeenLineComment[];
}

/** What the watch last read of a pull request on GitHub (AFK-10415), kept on its record for the landing's page, never read by the page from GitHub. */
export interface PullSeen {
  /** The head the checks were read at. */
  head: string;
  checks: SeenCheck[];
  reviews: SeenReview[];
  /** The approving reviews main's rules require. */
  approvals: number;
  /** A merge GitHub refused that waiting can fix, until the next push. */
  refused?: { at: string; said: string };
  /** Who closed it without a merge, when, and what they said on closing. */
  closed?: { who: string; at: string | null; comment: string | null; url: string | null };
  /** The checked commits' subjects, oldest first, for the merge's list. */
  subjects?: string[];
  /** Who the host says a token connection's credential is, which `by` doesn't name (AFK-10418 records `by`). */
  through?: { who: string | null };
}

/**
 * What a later push's record carries from the one it follows (AFK-10415):
 * what the watch read, until it reads again; and where the push is the same
 * row's, bringing it up to date, that row's earlier pushes with the one it
 * follows, and why this one was made.
 */
export function pullCarried(prev: PullRecord, sameRow: boolean): Pick<PullRecord, "seen" | "earlier" | "why"> {
  return {
    ...(prev.seen ? { seen: prev.seen } : {}),
    ...(sameRow ? { earlier: [...(prev.earlier ?? []), { push: prev.push ?? 1, head: prev.head, pushedAt: prev.pushedAt, ...(prev.why ? { why: prev.why } : {}) }] } : {}),
    ...(sameRow && prev.updating ? { why: prev.updating } : {}),
  };
}

/** A person's commit on afk's pull request (AFK-10412). */
export interface TheirCommit {
  sha: string;
  /** Its author on GitHub's commit, by name. */
  who: string;
  /** Its author's address and date on GitHub's commit, which the commit lands under (AFK-10667); absent on one read before. */
  email?: string;
  date?: string;
  subject: string;
  /** `git patch-id --verbatim` of its change: a merge's against its first parent. */
  patchId: string | null;
  merge: boolean;
}

/** The branch on afk's remote holding a pull request's head as GitHub has it, for the Do to take a person's commit from (AFK-10412). */
export const pullHeadBranch = (ref: string, n: number) => `s/${ref}/pull-${n}`;

/** Where afk's remote keeps the commits a landing checked, while its pull request is open and after. */
export const pullRef = (landingId: string) => `refs/afk/pulls/${landingId}`;

/** The pull request a landing's result records, or null. */
export function pullOf(result: Record<string, unknown> | null | undefined): PullRecord | null {
  const p = result?.pullRequest as Partial<PullRecord> | undefined;
  if (!p || typeof p.number !== "number" || typeof p.head !== "string" || typeof p.base !== "string" || !Array.isArray(p.commits)) return null;
  return p as PullRecord;
}

/** How long after afk's push it waits for checks to appear before it merges (Decided 6 of AFK-10372's plan): CodeScene took about 2 minutes. */
export const CHECKS_APPEAR_MS = 5 * 60_000;

/** The pull request's title on GitHub: the todo's title, then its ref. */
export function pullTitle(todoTitle: string | null, ref: string): string {
  const title = (todoTitle ?? "").trim() || `Landing of ${ref}`;
  return `${title} (${ref})`.slice(0, 256);
}

/** The pull request's body on GitHub (the words table of AFK-10372's plan). */
export function pullBody(o: { ref: string; todoTitle: string | null; by: PullBy; round: number | null; method: string; merge?: string; subjects: string[] }): string {
  const what = o.todoTitle ? `${o.ref}, ${o.todoTitle}` : o.ref;
  const lines = [
    `Opened by afk for ${what}, through ${byWords(o.by)}.${o.round !== null ? ` afk's Verify passed it in round ${o.round}.` : ""} afk merges it ${mergeWhen(o.merge, o.method)}.`,
    "",
    ...o.subjects.map((s) => `- ${s}`),
  ];
  return lines.join("\n").slice(0, 60_000);
}

/** Whose credential writes on GitHub, as the pull request's body names it (AFK-10418): afk's App on its owner, or a client's connection. */
export function byWords(by: PullBy): string {
  return by.kind === "app" ? `afk's GitHub App ${by.app} on ${by.owner}` : `${by.clientName}'s connection ${by.connection}`;
}

/**
 * When and how afk merges, as the pull request's body, the Inbox item and
 * the briefing's landing line say it (AFK-10417), after "afk merges it".
 */
export function mergeWhen(merge: string | null | undefined, method: string): string {
  method = methodWords(method);
  if (merge === "rules") return `by ${method} as soon as the repo's rules allow, whatever checks they don't require`;
  if (merge === "auto") return `through GitHub's auto-merge, by ${method}, once the repo's rules allow`;
  return `by ${method} once the repo's rules and every check on it pass`;
}

/** A merge method as the words name it after "by" (AFK-10416): a merge commit, since "by merge" reads as a slip. */
export function methodWords(method: string): string {
  return method === "merge" ? "merge commit" : method;
}

/** The longest commit headline afk writes, as the lander holds a subject to (AFK-2219). */
const HEADLINE = 72;

/**
 * The message afk writes on a squash or merge commit (AFK-10416): the
 * landing's `what` with the ref in brackets at the end, cut to fit 72
 * characters, counted as characters; then each checked commit's subject,
 * oldest first, and afk's trailers as the checked head carries them, so
 * `judgeRange` reads the commit's `Afk-Session` as it reads a rebased one's.
 * A squash is one commit under the merging account, so after them it
 * credits each person whose commit it carries (`coAuthors`, as `Name
 * <email>`) with a `Co-authored-by` trailer, once each by address
 * (AFK-10844).
 */
export function mergeMessage(o: { what: string | null; ref: string; subjects: string[]; trailers: string[]; coAuthors?: string[] }): MergeMessage {
  const end = ` (${o.ref})`;
  // A line that already ends with the ref doesn't carry it twice.
  const bare = (line: string) => (line.endsWith(end.trim()) ? line.slice(0, -end.trim().length) : line).trim();
  const what = bare((o.what ?? "").replace(/\s+/g, " ").trim()) || bare((o.subjects.at(-1) ?? "").trim()) || `Landing of ${o.ref}`;
  const room = HEADLINE - [...end].length;
  const chars = [...what];
  const title = (chars.length > room ? `${chars.slice(0, room - 1).join("").trimEnd()}…` : what) + end;
  const seen = new Set<string>();
  const credits = (o.coAuthors ?? []).filter((who) => {
    const key = (/<([^>]*)>\s*$/.exec(who)?.[1] ?? who).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const ends = [...o.trailers, ...credits.map((who) => `Co-authored-by: ${who}`)];
  const body = [...o.subjects.map((s) => `* ${s}`), ...(ends.length ? ["", ...ends] : [])].join("\n");
  return { title, body };
}

/** `land`'s line once the pull request is open. */
export function openedWords(pr: Pick<PullRecord, "number" | "url">): string {
  return `opened pull request #${pr.number} on GitHub: ${pr.url}`;
}

/** The comment afk closes a pull request with once its todo closed without landing it again (AFK-10412). */
export function closedForTodoWords(ref: string, todoTitle: string | null, outcome: TodoOutcome | null): string {
  const what = todoTitle ? `${ref}, ${todoTitle}` : ref;
  const as = outcome === "wont_do" ? " as won't do" : outcome === "done" ? " as done" : "";
  return `afk closed this pull request: ${what}, closed${as} without landing it again, so nothing here merges.`;
}

/** A push branch or release branch refused beside the mode (AFK-10411). */
export function besidePullRequestsWords(repo: string): string {
  return `${repo} lands through pull requests on GitHub. Clear that first: a repo lands through pull requests or pushes a branch of its own, never both.`;
}

/** Who has an approval standing: each reviewer's latest review that isn't only a comment, where it approves. */
export function approvalsGiven(reviews: Pick<SeenReview, "kind" | "who" | "state" | "at">[]): string[] {
  const latest = new Map<string, string>();
  for (const r of [...reviews].filter((r) => r.kind === "review" && r.state !== "COMMENTED").sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? ""))) latest.set(r.who, r.state);
  return [...latest].filter(([, state]) => state === "APPROVED").map(([who]) => who);
}

/** Since when the pull request has waited for an approval: its latest checks' end on the live push, else that push. */
export function approvalSince(pull: { checks: Pick<SeenCheck, "state" | "endedAt">[]; pushedAt: string }): string {
  const ends = pull.checks.map((c) => c.endedAt).filter((x): x is string => !!x);
  if (ends.length === 0 || pull.checks.some((c) => c.state === "queued" || c.state === "running")) return pull.pushedAt;
  return ends.sort().at(-1)!;
}
