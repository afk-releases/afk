import type { Landing } from "../domain/chrome-status";
import type { ProductRepo } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { killSwitchRefusal } from "../kill-switch";
import { guardWords, publicGuard, scanChange } from "../public-guard";
import { redactText } from "../redaction";
import { currentRules } from "../redaction-rules";
import { addLandingReply, listLandings } from "../store/bound/landings";
import { getProduct } from "../store/bound/products";
import { recordRouteOf } from "../lander";
import { github, GitHubRefused, GitHubUnreached, pullHostFor, type Pull } from "./github";
import { pullOf } from "./record";

/**
 * A Do's reply on the pull request its own landing opened (AFK-10414,
 * AFK-10372's plan, Decided 10). afk's server posts it, through the token
 * the repo's landing goes through, so on GitHub it shows as the person
 * whose token that is; its first line names afk and the todo, so it never
 * reads as that person speaking. In the thread of a comment on a line, or
 * on the conversation, answering a review there where one is named, since a
 * review's own body has no thread.
 *
 * Before anything is posted the reply passes the redaction rules, which a
 * match refuses rather than redacts, as a comment on an issue upstream does,
 * and on a public repo the public guard over each of its lines. Each reply
 * is recorded on the newest landing of its pull request, in
 * `result.replies`, apart from `result.pullRequest`, which a later push
 * takes on.
 */

/** A reply as a landing records it. */
export interface PullReply {
  at: string;
  pull: number;
  /** GitHub's id for the comment afk posted. */
  id: number;
  url: string | null;
  /** `thread`: in a comment on a line's thread; `comment`: on the conversation. */
  kind: "thread" | "comment";
  /** What it answers, where it answers something: a review, or a comment on a line. */
  answers: { review: number } | { comment: number } | null;
  /** The text as posted, its opening line included. */
  body: string;
  sessionId: string;
}

/** A reply refused before anything was posted, in words naming why. */
export class ReplyRefused extends Error {}

/** A reply's opening line on GitHub (the plan's words, R5), which the watch reads as afk's own words. */
export const replyOpening = (ref: string) => `**afk, for ${ref}:**`;

/** The whole text afk posts: the opening line, a link to the review answered where there is one, and the Do's words. */
export function replyText(ref: string, body: string, review?: { who: string; url: string | null }): string {
  const answering = review ? ` In answer to ${review.url ? `[${review.who}'s review](${review.url})` : `${review.who}'s review`}.` : "";
  return `${replyOpening(ref)}${answering}\n\n${body.trim()}`;
}

/** Why the redaction rules refuse `text`, or null. */
export async function secretIn(text: string): Promise<string | null> {
  return redactText(text, await currentRules()).count > 0 ? "it holds something afk's redaction rules match, and afk never posts a secret on GitHub" : null;
}

/** Why a public repo's guard refuses `text`, judged line by line as an added file is, or null. */
export async function guardedIn(product: Parameters<typeof publicGuard>[0], repo: ProductRepo, text: string): Promise<string | null> {
  if (!repo.public) return null;
  const guard = await publicGuard(product, repo, bareRepoPath(product.slug, repo.name), "HEAD");
  const added = text.split("\n").map((t, i) => ({ line: i + 1, text: t }));
  const findings = scanChange({ base: "", head: "", files: [{ path: "the reply", status: "M", added: added.length, deleted: 0, patch: { text, added, removed: [] } }] }, guard);
  const words = guardWords(findings);
  if (words.why.length === 0) return null;
  return `${repo.name} is public, and ${words.why.join(", and ").replace(/what it adds/g, "the reply")}: ${[...words.names, ...words.identifiers].join("; ")}. ${words.next[0]}`;
}

interface ReviewRead {
  id: number;
  user: { login?: string } | null;
  html_url?: string;
}
interface LineCommentRead {
  id: number;
  in_reply_to_id?: number;
}
interface Posted {
  id: number;
  html_url?: string;
}

/** The newest landing of `ref` on `repo` that carries pull request `pull`, or null. */
async function ownPullLanding(productId: string, repo: string, ref: string, pull: number): Promise<Landing | null> {
  return (await listLandings(productId, repo, 200)).find((l) => l.ref === ref && pullOf(l.result)?.number === pull) ?? null;
}

/**
 * Post a Do's reply on its own pull request and record it, or throw
 * `ReplyRefused` naming why nothing was posted. `reviewComment` names a
 * comment on a line, whose thread the reply goes in (the thread's first
 * comment, where it names a reply); `review` a review, which the reply
 * answers on the conversation.
 */
export async function replyOnPull(o: { productId: string; sessionId: string; ref: string; repo: string; pull: number; body: string; reviewComment?: number; review?: number }): Promise<PullReply> {
  const refused = (why: string) => new ReplyRefused(`Nothing was posted: ${why.replace(/\.$/, "")}.`);
  if (o.reviewComment !== undefined && o.review !== undefined) throw refused("name a comment on a line or a review, not both");
  if (!o.body.trim()) throw refused("the reply is empty");
  const product = await getProduct(o.productId);
  const repo = product?.repos.find((r) => r.name === o.repo);
  if (!product || !repo) throw refused(`this product has no repo ${o.repo}`);
  if (!repo.pullRequests) throw refused(`${repo.name} lands straight onto main, not through pull requests, so no landing of yours opened one there`);
  const landing = await ownPullLanding(product.id, repo.name, o.ref, o.pull);
  if (!landing) throw refused(`pull request #${o.pull} on ${repo.name} isn't one a landing of ${o.ref} opened, and a Do replies only on its own`);
  const pr = pullOf(landing.result)!;
  if (pr.closed) throw refused(`pull request #${o.pull} is no longer open: ${pr.closed}`);
  const thrown = await killSwitchRefusal("Replying on GitHub");
  if (thrown) throw refused(thrown);

  const host = await pullHostFor(product, repo, await recordRouteOf(product, repo));
  const said = (e: unknown): never => {
    if (e instanceof GitHubRefused) throw refused(`GitHub answered ${e.status}: ${e.said}`);
    if (e instanceof GitHubUnreached) throw refused(`GitHub wasn't reached (${e.message}), so try again shortly`);
    throw e;
  };
  const pull = await github<Pull>(host, "GET", `/pulls/${o.pull}`).catch(said);
  if (pull.state !== "open") throw refused(`pull request #${o.pull} is no longer open on GitHub: it was ${pull.merged ? "merged" : "closed"}`);

  // What the reply answers, read from GitHub so only something on this pull request is named.
  let root: number | null = null;
  let review: ReviewRead | null = null;
  if (o.reviewComment !== undefined) {
    const lines = await github<LineCommentRead[]>(host, "GET", `/pulls/${o.pull}/comments?per_page=100`).catch(said);
    const named = lines.find((c) => c.id === o.reviewComment);
    if (!named) throw refused(`comment ${o.reviewComment} isn't a comment on a line of pull request #${o.pull}`);
    // GitHub takes a reply only to a thread's first comment.
    root = named.in_reply_to_id ?? named.id;
  } else if (o.review !== undefined) {
    const reviews = await github<ReviewRead[]>(host, "GET", `/pulls/${o.pull}/reviews?per_page=100`).catch(said);
    review = reviews.find((r) => r.id === o.review) ?? null;
    if (!review) throw refused(`review ${o.review} isn't a review of pull request #${o.pull}`);
  }

  const text = replyText(o.ref, o.body, review ? { who: review.user?.login || "someone", url: review.html_url ?? null } : undefined);
  const why = (await secretIn(text)) ?? (await guardedIn(product, repo, text));
  if (why) throw refused(why);

  const posted =
    root !== null
      ? await github<Posted>(host, "POST", `/pulls/${o.pull}/comments/${root}/replies`, { body: text }).catch(said)
      : await github<Posted>(host, "POST", `/issues/${o.pull}/comments`, { body: text }).catch(said);
  const reply: PullReply = {
    at: new Date().toISOString(),
    pull: o.pull,
    id: posted.id,
    url: posted.html_url ?? null,
    kind: root !== null ? "thread" : "comment",
    answers: o.reviewComment !== undefined ? { comment: o.reviewComment } : o.review !== undefined ? { review: o.review } : null,
    body: text,
    sessionId: o.sessionId,
  };
  await addLandingReply(landing.id, reply as unknown as Record<string, unknown>);
  return reply;
}

/** The replies a landing records, oldest first. */
export function repliesOf(result: Record<string, unknown> | null | undefined): PullReply[] {
  return Array.isArray(result?.replies) ? (result.replies as PullReply[]) : [];
}
