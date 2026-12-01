import type { ClockSpec } from "../clock";
import type { Landing } from "../domain/chrome-status";
import type { PullWake } from "../landing-wait";
import { log } from "../log";
import { killSwitchRefusal } from "../kill-switch";
import { execFile } from "node:child_process";
import { getProduct, getTodo, listProducts } from "../store/bound/products";
import { endedPullLandings, getLanding, landingRequest, landingsInReview, newestLandingOf, setLandingPullSeen, updateLanding } from "../store/bound/landings";
import { bareRepoPath } from "../git-remote";
import { checkDrift, raiseQueueMethod, raiseUncheckedMerge } from "../lander-sweep";
import { afkMainOf, bringUpToDate, followGitHubMain, queueMergedPull, recordRouteOf, wakeFromPull, type FollowResult } from "../lander";
import type { Product, ProductRepo } from "../domain/products";
import { branchHead, checksAt, enableAutoMerge, enqueuePull, github, GitHubRefused, mainRules, pullHostFor, pullQueue, type CheckRun, type CommitStatus, type MainRules, type MergeMessage, type Pull, type PullHost, type PullQueue } from "./github";
import { CHECKS_APPEAR_MS, closedForTodoWords, mergeMessage, methodWords, pullHeadBranch, pullOf, type PullRecord } from "./record";
import { findingLine, findingsOn, findingsSent } from "./reviews";
import { fetchPullHead, readForeignHead } from "./theirs";
import { closedOn, seenChanged, seenOn } from "./seen";
import { LANDER_TRAILERS } from "../public-guard";
import { CHECKS_BY_REBASE } from "./setting";

/**
 * The watch over every pull request a landing opened (AFK-10411, AFK-10372's
 * plan, *Watching* and *Merging*): each minute, on the hub's leader, it
 * reads each one through GitHub's REST API with conditional requests, so an
 * unchanged read costs nothing against the token's hourly limit, and:
 *
 * - a merge, by afk or anyone, is judged against what afk checked
 *   (`settleMergedPull`), on the repo's queue, which the tick puts it on
 *   and never waits for (AFK-10615, Verification standard 2.37);
 * - a pull request closed without a merge, and a failed check on afk's
 *   head, wake the Do (`wakeFromPull`), GitHub's text quoted as data;
 * - where main on GitHub has moved past the base afk's gates ran on, or
 *   GitHub says the branch is behind or conflicts, the landing goes back on
 *   the repo's queue to be brought up to date (`bringUpToDate`), every gate
 *   again;
 * - once GitHub says it may merge, every check that reported on afk's head
 *   has passed and five minutes have passed since afk's push, afk reads main
 *   again and merges by the repo's method with `sha` set to the head it
 *   checked, writing a squash's or merge commit's message itself
 *   (`messageFor`, AFK-10416).
 *
 * Later pushes (AFK-10412):
 *
 * - a review that asks for changes, and a review or comment on afk's latest
 *   push, wake the Do (`reviews.ts`), with a failed check where both came;
 * - a head afk didn't push is GitHub's *Update branch*, which afk replaces
 *   with its own rebase, or a person's commit, which afk keeps on its remote
 *   as `s/<ref>/pull-<n>` and wakes the Do to take in (`theirs.ts`);
 * - the pull request of an ended landing whose todo closed without a later
 *   `land` is closed, with a comment naming the todo's outcome
 *   (`closeLeftPulls`).
 *
 * A repo's `merge` setting (AFK-10417) changes the first list's last two: under `rules`
 * afk merges as soon as GitHub says it may, waking only for a failed check
 * main requires; under `auto` it turns on GitHub's auto-merge as soon as the
 * pull request is open and GitHub merges. Where main needs a merge queue,
 * afk adds the pull request to it at the moment its rule would merge, in
 * place of merging it and of bringing it up to date (`enqueue`,
 * `watchQueued`).
 *
 * Then, for every repo landing through pull requests, open pull request or
 * none, afk's main follows main on GitHub where it moved (AFK-10413,
 * `followMain`).
 */

/** Conclusions GitHub counts as passing, as its rules do. */
const PASSING = new Set(["success", "neutral", "skipped"]);

/** A merge refusal that waiting can fix: an approval, a check still due, a base or head that moved, mergeability still computing. */
const WAITING_HELPS = /approving review|review is required|changes have been requested|status check|is expected|is failing|not up to date|head branch was modified|base branch was modified|not mergeable|mergeable state|try again/i;

export interface WatchReads {
  now(): number;
}

const realReads: WatchReads = { now: () => Date.now() };

/** What one look at one landing's pull request came to, for the log and the suite. */
export type WatchStep =
  | { kind: "gone" }
  | { kind: "settling"; queued: boolean }
  | { kind: "woke"; line: string }
  | { kind: "updating"; why: string }
  | { kind: "queued"; position: number | null }
  | { kind: "waiting"; why: string };

/** The checks that reported on `sha`, as one list: failed, still running, or passed. */
export function checksVerdict(runs: CheckRun[], statuses: CommitStatus[]): { failed: { name: string; summary: string; sent: string }[]; pending: string[]; passed: string[] } {
  const failed: { name: string; summary: string; sent: string }[] = [];
  const pending: string[] = [];
  const passed: string[] = [];
  for (const r of runs) {
    if (r.status !== "completed") pending.push(r.name);
    else if (r.conclusion && PASSING.has(r.conclusion)) passed.push(r.name);
    else {
      const title = r.output?.title?.trim() || r.conclusion || "failed";
      const link = r.html_url || r.details_url;
      failed.push({ name: r.name, summary: title, sent: [r.output?.title, r.output?.summary, link].filter((x): x is string => !!x && !!x.trim()).join("\n\n") || title });
    }
  }
  for (const s of statuses) {
    if (s.state === "pending") pending.push(s.context);
    else if (s.state === "success") passed.push(s.context);
    else failed.push({ name: s.context, summary: s.description?.trim() || s.state, sent: [s.description, s.target_url].filter((x): x is string => !!x && !!x.trim()).join("\n\n") || s.state });
  }
  return { failed, pending, passed };
}

/** Look at one landing's pull request once, and act on what it says. */
export async function watchLanding(landing: Landing, reads: WatchReads = realReads): Promise<WatchStep> {
  const record = pullOf(landing.result);
  const product = await getProduct(landing.productId);
  const repo = product?.repos.find((r) => r.name === landing.repoName);
  if (!record || !product || !repo) return { kind: "gone" };
  // What the watch reads this look joins the record as it goes (AFK-10415).
  let pr: PullRecord = record;
  // A held repo's pull requests wait (AFK-10411's Verify, F1): afk writes nothing on its git of record, which the store never lets stand beside the mode.
  if (!repo.autoPush) return { kind: "waiting", why: `${repo.name} holds its push, so afk merges nothing there` };
  const mode = repo.pullRequests ?? CHECKS_BY_REBASE;
  const host = await pullHostFor(product, repo, await recordRouteOf(product, repo));
  const pull = await github<Pull>(host, "GET", `/pulls/${pr.number}`);
  const at = `pull request #${pr.number}`;
  // The kill switch stops afk writing a client's main, as it stops a landing's push (AFK-10411's Verify, F2): it neither merges,
  // brings a pull request up to date, nor follows a merge while it is thrown; each stays in review, saying why.
  const stopped = async () => {
    const thrown = await killSwitchRefusal("Merging on GitHub");
    return thrown ? ({ kind: "waiting", why: thrown } as const) : null;
  };
  if (pull.merged) {
    if (!pull.merge_commit_sha) return { kind: "waiting", why: `${at} merged, and GitHub hasn't named its commit yet` };
    const held = await stopped();
    if (held) return held;
    return settling(landing, pull.merge_commit_sha, pull.merged_by?.login ?? null);
  }
  if (pull.state === "closed") {
    // Who closed it, from the issue behind it: GitHub's pull request names no closer.
    const issue = await github<{ closed_by?: { login?: string } | null }>(host, "GET", `/issues/${pr.number}`).catch(() => null);
    const who = issue?.closed_by?.login ?? "someone";
    // Who closed it and what they said, for the landing's page (AFK-10415).
    const closed = await closedOn(host, pr.number, who, pull.closed_at);
    // Closed before the watch read it at all, it reads the checks and reviews now, as the page draws them beside the close.
    const before = pr.seen ?? (await seenOn({ host, bare: bareRepoPath(product.slug, repo.name), pr, rules: { approvals: 0 }, ...(await checksAt(host, pr.head)), now: new Date(reads.now()).toISOString() }));
    const seen = { ...before, closed };
    return woke(
      landing,
      {
        line: `${at}: ${who} closed it without a merge`,
        next: "afk doesn't reopen it, and nothing landed: call land again with the same branch to open another",
        sent: `${pull.title}\n${pull.html_url}`,
      },
      // A closed pull request is never taken on again (AFK-10412).
      { ...pr, closed: `${who} closed it on GitHub`, seen },
    );
  }
  // A head afk didn't push (AFK-10412): GitHub's Update branch, replaced by afk's own rebase, or a person's commit, which the Do takes in.
  if (pull.head.sha !== pr.head) {
    const bare = bareRepoPath(product.slug, repo.name);
    const branch = pullHeadBranch(landing.ref, pr.number);
    const main = await branchHead(host, pull.base.ref);
    if (!main) return { kind: "waiting", why: `${at}'s base ${pull.base.ref} isn't on GitHub` };
    const head = await fetchPullHead(host, bare, pull.head.ref, pull.base.ref, branch);
    const read = await readForeignHead(bare, pr.head, head, main, pr.onGitHub ? [pr.onGitHub] : []);
    if (read.kind === "update") {
      await deleteRef(bare, branch);
      return (await stopped()) ?? updating(landing, `GitHub's Update branch merged main into it as ${head.slice(0, 7)}, which afk replaces with its own rebase`, { ...pr, onGitHub: head });
    }
    const theirs = [...(pr.theirs ?? []), ...read.commits.filter((c) => !(pr.theirs ?? []).some((t) => t.sha === c.sha))];
    const first = read.commits[0] ?? theirs[0];
    return woke(
      landing,
      {
        line: `${at}: ${first?.who ?? "someone"} added a commit`,
        next: `Nothing landed, and afk won't push over it: fetch ${branch} from afk's remote, take ${read.commits.length === 1 ? "the commit" : "each commit"} into your branch (${read.commits.map((c) => `git cherry-pick ${c.merge ? "-m 1 " : ""}${c.sha}`).join(" && ") || "git merge"}), push and call land again. Your Verify asks a new round, since the patch changed, and afk pushes to the pull request only once your push carries every such commit`,
        sent: read.commits.map((c) => `${c.sha.slice(0, 7)} by ${c.who}: ${c.subject}`).join("\n") || head,
      },
      { ...pr, onGitHub: head, theirs },
    );
  }
  // Main's rules (AFK-10417): the checks it requires, and its merge queue, read through GraphQL, which a token that isn't an admin's may read.
  const rules = await mainRules(host, pull.base.ref);
  const { runs, statuses } = await checksAt(host, pr.head);
  // What it read is kept on the record for the landing's page, written only where it changed (AFK-10415).
  const seen = await seenOn({ host, bare: bareRepoPath(product.slug, repo.name), pr, rules, runs, statuses, now: new Date(reads.now()).toISOString() });
  if (seenChanged(pr.seen, seen)) await setLandingPullSeen(landing.id, seen as unknown as Record<string, unknown>);
  pr = { ...pr, seen };
  if (pr.queue) return watchQueued(landing, pr, host, rules);
  const found = await findingsOn(host, pr);
  const verdict = checksVerdict(runs, statuses);
  // Under `checks` every check that reported counts; otherwise only those main requires, as GitHub's rules count them (AFK-10417).
  const failed = mode.merge === "checks" ? verdict.failed : verdict.failed.filter((x) => rules.required.includes(x.name));
  if (failed.length > 0 || found.length > 0) {
    const f = failed[0];
    const push = pr.push ?? 1;
    const sent = [...failed.map((x) => `${x.name}: ${x.sent}`), ...(found.length > 0 ? [findingsSent(found)] : [])].join("\n\n");
    return woke(landing, {
      line: f ? `${at}: ${f.name} failed: ${f.summary}` : findingLine(pr.number, push, found[0]),
      next: f
        ? "Nothing landed, and the pull request stays open: fix it, push to the same branch and call land again, and afk pushes your fix to the same pull request"
        : `Nothing landed, and the pull request stays open: fix what it asks, push to the same branch and call land again, and afk pushes it to the same pull request as push ${push + 1}; where nothing needs changing, say why with reply_on_pull_request and call land again as it is`,
      sent,
    });
  }
  // Main on GitHub moved past what afk's gates ran on, or GitHub says so: every gate again on main as it stands (Decided 8).
  // Main's merge queue brings a pull request up to date itself, so there only a conflict, which no queue takes, sends it back (AFK-10417).
  const main = await branchHead(host, pull.base.ref);
  const behind = rules.queue
    ? pull.mergeable_state === "dirty"
      ? "GitHub reads it as dirty"
      : null
    : main && main !== pr.base
      ? `main on GitHub moved to ${main.slice(0, 7)}`
      : pull.mergeable_state === "behind" || pull.mergeable_state === "dirty"
        ? `GitHub reads it as ${pull.mergeable_state}`
        : null;
  if (behind) return (await stopped()) ?? updating(landing, behind, pr);
  // Auto-merge goes on as soon as the pull request is open, and GitHub merges once its rules allow (AFK-10417).
  if (mode.merge === "auto" && !rules.queue) {
    if (pull.auto_merge) return { kind: "waiting", why: `auto-merge is on: GitHub merges ${at} once the repo's rules allow` };
    const held = await stopped();
    if (held) return held;
    try {
      await enableAutoMerge(host, pullNode(pull), pr.method, pr.head, await messageFor(landing, pr, bareRepoPath(product.slug, repo.name)));
      return { kind: "waiting", why: `afk turned on auto-merge by ${methodWords(pr.method)}: GitHub merges ${at} once the repo's rules allow` };
    } catch (e) {
      if (!(e instanceof GitHubRefused)) throw e;
      // GitHub turns auto-merge on only for a pull request that can't merge yet: one that can merges now, as under rules.
      if (!/clean status/i.test(e.said)) {
        return woke(landing, {
          line: `${at}: GitHub refused to turn on auto-merge: ${e.said}`,
          next: "Nothing landed, and the pull request stays open. Waiting won't change GitHub's answer: put it to your ops manager where the repo's settings need changing",
          sent: e.said,
        });
      }
    }
  }
  if (mode.merge === "checks") {
    if (verdict.pending.length > 0) return { kind: "waiting", why: `checks running on GitHub: ${verdict.pending.join(", ")}` };
    const since = reads.now() - Date.parse(pr.pushedAt);
    if (since < CHECKS_APPEAR_MS) return { kind: "waiting", why: `waiting ${Math.ceil((CHECKS_APPEAR_MS - since) / 1000)} s more for checks to appear` };
  }
  // A queue brings the branch up to date itself, so behind is no bar to queueing it.
  const mayMerge = ["clean", "has_hooks", "unstable", ...(rules.queue ? ["behind"] : [])];
  if (pull.mergeable !== true || !mayMerge.includes(pull.mergeable_state ?? "")) {
    return { kind: "waiting", why: `GitHub doesn't say it may merge yet (${pull.mergeable_state ?? "unknown"})` };
  }
  const held = await stopped();
  if (held) return held;
  if (rules.queue) return enqueue(landing, pr, host, pull, product, repo, rules.queue.method, reads);
  // Main again, just before merging: where it moved, up to date first.
  const now = await branchHead(host, pull.base.ref);
  if (now && now !== pr.base) return updating(landing, `main on GitHub moved to ${now.slice(0, 7)} just before the merge`, pr);
  let done: { sha: string; merged: boolean; message?: string };
  try {
    const message = await messageFor(landing, pr, bareRepoPath(product.slug, repo.name));
    done = await github(host, "PUT", `/pulls/${pr.number}/merge`, { merge_method: pr.method, sha: pr.head, ...(message ? { commit_title: message.title, commit_message: message.body } : {}) });
  } catch (e) {
    if (!(e instanceof GitHubRefused)) throw e;
    if (WAITING_HELPS.test(e.said)) {
      // The page says so until afk pushes again (AFK-10415): the first refusal's time, its newest words.
      const refused = { at: pr.seen?.refused?.at ?? new Date(reads.now()).toISOString(), said: e.said };
      if (pr.seen && (pr.seen.refused?.said !== e.said || !pr.seen.refused)) await setLandingPullSeen(landing.id, { ...pr.seen, refused } as unknown as Record<string, unknown>);
      return { kind: "waiting", why: `GitHub refused the merge for now: ${e.said}` };
    }
    return woke(landing, {
      line: `${at}: GitHub refused the merge: ${e.said}`,
      next: "Nothing landed, and the pull request stays open. Waiting won't change GitHub's answer: put it to your ops manager where the repo's settings need changing",
      sent: e.said,
    });
  }
  return settling(landing, done.sha, null);
}

/**
 * The message afk writes on a squash or merge commit (AFK-10416), from the
 * checked commits afk's remote keeps: their subjects, and the lander's
 * trailers as the checked head carries them; for a squash, each person a
 * checked commit is authored by, read as an author other than afk, its
 * committer (AFK-10667's rebase, AFK-10844). Null for a rebase, which keeps
 * each commit's own message; a merge commit keeps each person's commit as
 * authored.
 */
async function messageFor(landing: Landing, pr: PullRecord, bare: string): Promise<MergeMessage | null> {
  if (pr.method === "rebase") return null;
  const out = (args: string[]) => new Promise<string>((resolve, reject) => execFile("git", args, { cwd: bare, maxBuffer: 16 * 1024 * 1024 }, (e, stdout) => (e ? reject(e) : resolve(String(stdout)))));
  const subjects = pr.commits.length ? (await out(["log", "--no-walk=unsorted", "--format=%s", ...pr.commits])).split("\n").filter(Boolean) : [];
  const keys = LANDER_TRAILERS.map((k) => `key=${k}`).join(",");
  const trailers = (await out(["log", "-1", `--format=%(trailers:${keys},unfold)`, pr.head])).split("\n").filter((l) => l.trim());
  const asked = typeof landing.result?.todoRef === "string" ? landing.result.todoRef : (await landingRequest(landing.id))?.todoRef;
  const ref = typeof asked === "string" ? asked : landing.ref;
  const coAuthors =
    pr.method === "squash" && pr.commits.length
      ? (await out(["log", "--no-walk=unsorted", "--format=%an%x00%ae%x00%ce", ...pr.commits]))
          .split("\n")
          .map((l) => l.split("\0"))
          .filter(([name, email, committer]) => name && email && email !== committer)
          .map(([name, email]) => `${name} <${email}>`)
      : [];
  return mergeMessage({ what: typeof landing.result?.what === "string" ? landing.result.what : null, ref, subjects, trailers, coAuthors });
}

/** A merge to follow, put on the repo's queue and never waited for here (AFK-10615): `queued` false where an earlier tick's is still there. */
function settling(landing: Landing, sha: string, mergedBy: string | null): WatchStep {
  return { kind: "settling", queued: queueMergedPull(landing.id, sha, mergedBy, (as) => merged(landing, as)) === "queued" };
}

/** The GraphQL id the mutations take. */
function pullNode(pull: Pull): string {
  if (!pull.node_id) throw new Error(`GitHub gave pull request #${pull.number} no node_id`);
  return pull.node_id;
}

/** How long a landing held by a queue's method waits for the cause before it goes back to its Do (Verification standard 2.36). */
export const QUEUE_HOLD_MS = 2 * 60 * 60_000;

/**
 * Add the pull request to main's merge queue in place of merging it
 * (AFK-10417). A queue that merges by another method than the repo's holds
 * the landing as the lander's own step (AFK-10372's answer, Verification
 * standard 2.36): no fault of the change, so the Do isn't woken; the ops
 * manager hears both methods, once, and after two hours the landing goes
 * back to its Do saying nothing in it is the Do's to fix.
 */
async function enqueue(landing: Landing, pr: PullRecord, host: PullHost, pull: Pull, product: Product, repo: ProductRepo, queueMethod: string, reads: WatchReads): Promise<WatchStep> {
  const at = `pull request #${pr.number}`;
  if (queueMethod !== pr.method) {
    const why = `main's merge queue merges by ${methodWords(queueMethod)}, and afk merges ${repo.name} by ${methodWords(pr.method)}, so afk added nothing to the queue`;
    const since = pr.held?.since ?? new Date(reads.now()).toISOString();
    if (reads.now() - Date.parse(since) >= QUEUE_HOLD_MS) {
      return woke(landing, {
        line: `${at}: ${why}, and the ops manager hasn't brought them in line in two hours`,
        next: "Nothing in your change is yours to fix, and the pull request stays open: call land again with the same branch once the ops manager says the methods agree",
        sent: `queue: ${queueMethod}; repo: ${pr.method}`,
      });
    }
    if (!pr.held) await updateLanding(landing.id, { step: `held: ${why}`, result: { ...(landing.result ?? {}), pullRequest: { ...pr, held: { since, why } } } });
    await raiseQueueMethod(product, repo, landing, queueMethod, pr.method).catch((e) => log.warn("pull-requests", `${landing.ref}: the queue's method wasn't told: ${(e as Error).message}`));
    return { kind: "waiting", why };
  }
  let entry: PullQueue["entry"];
  try {
    entry = await enqueuePull(host, pullNode(pull), pr.head);
  } catch (e) {
    if (!(e instanceof GitHubRefused)) throw e;
    if (WAITING_HELPS.test(e.said)) return { kind: "waiting", why: `GitHub refused to queue it for now: ${e.said}` };
    return woke(landing, {
      line: `${at}: GitHub refused to add it to main's merge queue: ${e.said}`,
      next: "Nothing landed, and the pull request stays open. Waiting won't change GitHub's answer: put it to your ops manager where the repo's settings need changing",
      sent: e.said,
    });
  }
  const queue = { at: new Date().toISOString(), head: entry?.head ?? null, position: entry?.position ?? null };
  const { held: _held, ...rest } = pr;
  await updateLanding(landing.id, { step: `in main's merge queue on GitHub${queue.position ? ` at ${queue.position}` : ""}`, result: { ...(landing.result ?? {}), pullRequest: { ...rest, queue } } });
  return { kind: "queued", position: queue.position };
}

/**
 * A pull request afk added to main's merge queue (AFK-10417): afk neither
 * merges it nor brings it up to date, and reads its entry each look. Once
 * the queue removes it, the Do wakes with GitHub's reason, the required
 * checks that failed on the queue's branch and those that never reported
 * there; a merge is caught before this, as any merge is.
 */
async function watchQueued(landing: Landing, pr: PullRecord, host: PullHost, rules: MainRules): Promise<WatchStep> {
  const at = `pull request #${pr.number}`;
  const q = await pullQueue(host, pr.number);
  const queued = pr.queue!;
  if (q.entry) {
    if (q.entry.head !== queued.head || q.entry.position !== queued.position) {
      const queue = { ...queued, head: q.entry.head ?? queued.head, position: q.entry.position };
      await updateLanding(landing.id, { step: `in main's merge queue on GitHub${queue.position ? ` at ${queue.position}` : ""}`, result: { ...(landing.result ?? {}), pullRequest: { ...pr, queue } } });
    }
    return { kind: "waiting", why: `in main's merge queue${q.entry.position ? ` at ${q.entry.position}` : ""}` };
  }
  // Out of the queue and not merged: removed, once GitHub says why, after afk queued it.
  const removed = q.removed && Date.parse(q.removed.at) >= Date.parse(queued.at) - 60_000 ? q.removed : null;
  if (!removed) return { kind: "waiting", why: `${at} left main's merge queue, and GitHub hasn't said why yet` };
  const parts = [`${at}: main's merge queue removed it: ${removed.reason}`];
  let silent = false;
  const sent = [`Removed from the merge queue: ${removed.reason}`];
  if (queued.head) {
    const { runs, statuses } = await checksAt(host, queued.head);
    const verdict = checksVerdict(runs, statuses);
    const reported = new Set([...runs.map((r) => r.name), ...statuses.map((s) => s.context)]);
    const failed = verdict.failed.filter((f) => rules.required.includes(f.name));
    const never = rules.required.filter((name) => !reported.has(name));
    for (const f of failed) parts.push(`${f.name} failed on the queue's branch: ${f.summary}`);
    if (never.length > 0) parts.push(`${never.join(", ")} never reported on the queue's branch`);
    silent ||= never.length > 0;
    sent.push(...failed.map((f) => `${f.name}: ${f.sent}`));
    if (never.length > 0) sent.push(`Required, with no report at ${queued.head}: ${never.join(", ")}`);
  }
  return woke(landing, {
    line: parts.join(". "),
    next: `Nothing landed, and the pull request stays open: fix it, push to the same branch and call land again, and afk queues your fix.${silent ? " A check that never reports on the queue's branches needs its workflow to run on merge_group: put that to your ops manager where it isn't yours" : ""}`,
    sent: sent.join("\n\n"),
  });
}

/** A merge settled: an unchecked one is told to the ops manager, once (F3 and F4 of AFK-10372's plan). */
async function merged(landing: Landing, as: "landed" | "merged" | null): Promise<void> {
  if (as !== "merged") return;
  const ended = await getLanding(landing.id);
  const product = ended ? await getProduct(ended.productId) : null;
  const repo = product?.repos.find((r) => r.name === landing.repoName);
  if (ended && product && repo) await raiseUncheckedMerge(product, repo, ended).catch((e) => log.warn("pull-requests", `${landing.ref}: an unchecked merge wasn't told: ${(e as Error).message}`));
}

async function woke(landing: Landing, wake: PullWake, pr?: PullRecord): Promise<WatchStep> {
  await wakeFromPull(landing.id, wake, pr);
  return { kind: "woke", line: wake.line };
}

/** Back to the repo's queue to be brought up to date, the record saying why, which the next push of the row is made for (AFK-10415). */
async function updating(landing: Landing, why: string, pr: PullRecord): Promise<WatchStep> {
  return (await bringUpToDate(landing.id, why, { ...pr, updating: why })) ? { kind: "updating", why } : { kind: "gone" };
}

async function deleteRef(bare: string, branch: string): Promise<void> {
  await new Promise<void>((resolve) => execFile("git", ["update-ref", "-d", `refs/heads/${branch}`], { cwd: bare }, () => resolve()));
}

/**
 * Close the pull request of every ended landing whose todo closed without a
 * later `land` (AFK-10412), with a comment naming the todo's outcome, so no
 * pull request of afk's is left open for someone to merge unchecked. The
 * newest landing of a pull request speaks for it, and its mark goes on
 * every row of it; only on a repo that lands through pull requests, and
 * none while a later landing of the branch is in flight. One already closed
 * or merged on GitHub is only marked.
 */
export async function closeLeftPulls(): Promise<string[]> {
  const closed: string[] = [];
  for (const product of await listProducts()) {
    for (const repo of product.repos.filter((r) => r.pullRequests && r.autoPush)) {
      // Each pull request's rows, newest first: the newest speaks for it, and its mark goes on every one.
      const pulls = new Map<string, Landing[]>();
      for (const l of await endedPullLandings(product.id, repo.name)) {
        const key = `${l.ref}/${l.branch}#${pullOf(l.result)?.number}`;
        pulls.set(key, [...(pulls.get(key) ?? []), l]);
      }
      for (const rows of pulls.values()) {
        const landing = rows[0];
        const pr = pullOf(landing.result);
        if (!pr || pr.closed) continue;
        // A later landing of the branch still in flight is the pull request's next push.
        const newest = await newestLandingOf(product.id, repo.name, landing.ref, landing.branch);
        if (newest && (newest.state === "queued" || newest.state === "running" || newest.state === "in_review")) continue;
        const todoRef = typeof landing.result?.todoRef === "string" ? landing.result.todoRef : (await landingRequest(landing.id))?.todoRef;
        const todo = typeof todoRef === "string" ? await getTodo(todoRef) : null;
        if (!todo || todo.state !== "closed") continue;
        try {
          if (await killSwitchRefusal("Closing a pull request on GitHub")) continue;
          const host = await pullHostFor(product, repo, await recordRouteOf(product, repo));
          const pull = await github<Pull>(host, "GET", `/pulls/${pr.number}`);
          let mark = pull.merged ? "merged on GitHub" : "closed on GitHub";
          if (pull.state === "open") {
            await github(host, "POST", `/issues/${pr.number}/comments`, { body: closedForTodoWords(todo.ref, todo.title, todo.outcome ?? null) });
            await github(host, "PATCH", `/pulls/${pr.number}`, { state: "closed" });
            mark = `afk closed it once ${todo.ref} closed`;
            closed.push(landing.id);
          }
          for (const r of rows) await updateLanding(r.id, { result: { ...(r.result ?? {}), pullRequest: { ...pullOf(r.result)!, closed: mark } } });
          await deleteRef(bareRepoPath(product.slug, repo.name), pullHeadBranch(landing.ref, pr.number));
        } catch (e) {
          log.warn("pull-requests", `${landing.ref} on ${repo.name}: pull request #${pr.number} wasn't closed: ${(e as Error).message}`);
        }
      }
    }
  }
  return closed;
}

/** The repos whose follow of main on GitHub is under way, so a slow one never starts twice nor holds up the tick. */
const following = new Set<string>();

/**
 * afk's main follows main on GitHub for one repo landing through pull
 * requests (AFK-10413): a conditional read of main's head there, which costs
 * nothing while it hasn't moved, and where it differs from afk's main, the
 * follow on the repo's queue (`followGitHubMain`), which records each commit
 * afk didn't land before afk's main takes it. A main it can't fast-forward
 * to is raised to the ops manager as drift is, once a tip (`checkDrift`).
 * Null where main on GitHub is afk's main.
 */
export async function followMain(product: Product, repo: ProductRepo): Promise<FollowResult | null> {
  const ours = await afkMainOf(repo);
  if (!ours) return null;
  const theirs = await branchHead(await pullHostFor(product, repo, await recordRouteOf(product, repo)), ours.main);
  if (!theirs || theirs === ours.sha) return null;
  const followed = await followGitHubMain(product, repo);
  if (followed.state === "diverged") await checkDrift(product, repo);
  return followed;
}

/** Each repo landing through pull requests, its follow started and never awaited (rule 2.37): the tick never waits on a repo's queue. */
function followEach(products: Product[]): void {
  for (const product of products) {
    for (const repo of product.repos) {
      if (!repo.pullRequests || !repo.autoPush || !repo.remoteUrl || !repo.lander || !repo.cloned) continue;
      const key = `${product.id}/${repo.name}`;
      if (following.has(key)) continue;
      following.add(key);
      void followMain(product, repo)
        .then((f) => {
          if (f && f.state !== "aligned") log.info("pull-requests", `${product.slug}/${repo.name}: main on GitHub ${f.state === "followed" ? `followed to ${f.to.slice(0, 7)}, ${f.commits.length} commit(s) afk didn't land` : f.state === "diverged" ? `can't be followed: ${f.drift.record.slice(0, 7)} isn't afk's ${f.drift.main.slice(0, 7)} plus commits` : `not followed: ${f.why}`}`);
        })
        .catch((e) => log.warn("pull-requests", `${product.slug}/${repo.name}: main on GitHub wasn't followed: ${(e as Error).message}`))
        .finally(() => following.delete(key));
    }
  }
}

/** One tick: every open pull request, one after another, each failure its own; then each repo's main follows GitHub's. */
export async function watchPullRequests(reads: WatchReads = realReads): Promise<Map<string, WatchStep>> {
  const steps = new Map<string, WatchStep>();
  for (const landing of await landingsInReview()) {
    try {
      const step = await watchLanding(landing, reads);
      steps.set(landing.id, step);
      if (step.kind !== "waiting" && !(step.kind === "settling" && !step.queued)) log.info("pull-requests", `${landing.ref} on ${landing.repoName}: ${JSON.stringify(step)}`);
    } catch (e) {
      log.warn("pull-requests", `${landing.ref} on ${landing.repoName}: its pull request wasn't read: ${(e as Error).message}`);
    }
  }
  await closeLeftPulls().catch((e) => log.warn("pull-requests", `left pull requests weren't closed: ${(e as Error).message}`));
  followEach(await listProducts("active"));
  return steps;
}

/** The watch's clock: each minute, on the leader. */
export const pullRequestsClock: ClockSpec = {
  name: "pull requests",
  everyMs: 60_000,
  first: 60_000,
  tick: () => watchPullRequests(),
};
