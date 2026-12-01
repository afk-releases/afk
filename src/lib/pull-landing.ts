import type { Landing, LandingGraphState, LandingGraphStep, PullOnCard, PullPushView, PullReplyView, PullReviewView, PullView } from "./domain/chrome-status";
import { approvalSince, approvalsGiven, pullOf, type PullRecord, type SeenReview } from "./pull-requests/record";
import { approvalsShort, githubWords, pushWhy, reviewDetail, reviewerName, reviewWords, theirWhy } from "./pull-landing-words";

/**
 * A landing through a pull request as its page draws it (AFK-10415, R6 of
 * AFK-10372's plan): each push to a pull request is a landing row of its
 * own (AFK-10412), and its page reads the rows of one pull request as the
 * one landing the design draws. Any row's address opens it; the newest row
 * drives the band and the steps; Push to GitHub lists every row's push,
 * numbered. What GitHub said is what the watch last kept on the record
 * (`pull-requests/seen.ts`), never read from GitHub here. Pure: the rows
 * come from `landing-read.ts`.
 */

type Row = Pick<Landing, "id" | "state" | "step" | "createdAt" | "startedAt" | "endedAt" | "landedSha" | "result">;

/** The rows of one pull request, newest first, the newest the live one, and the newest record a row keeps. */
export interface PullGroup<R extends Row = Row> {
  rows: R[];
  live: R;
  pr: PullRecord;
}

/** Whether a pull request's record says it will take no more pushes: closed, or merged by a landing that ended so. */
const takesNoMore = (row: Row, pr: PullRecord) => !!pr.closed || row.state === "landed" || row.state === "merged";

/**
 * The rows of the pull request a landing of a branch belongs to, from the
 * branch's rows newest first. A row with no record yet, a later push still
 * queued or running, or one that ended before it pushed, belongs to the
 * pull request the branch's newest record names, while that takes pushes.
 * Null where the landing belongs to none.
 */
export function pullGroup<R extends Row>(branchRows: R[], id: string): PullGroup<R> | null {
  const at = branchRows.findIndex((r) => r.id === id);
  if (at < 0) return null;
  const own = pullOf(branchRows[at].result);
  let number = own?.number ?? null;
  if (number === null) {
    // The nearest older row's record, where it still takes pushes.
    const older = branchRows.slice(at + 1).find((r) => pullOf(r.result));
    const pr = older ? pullOf(older.result)! : null;
    if (!older || !pr || takesNoMore(older, pr)) return null;
    number = pr.number;
  }
  const withIt = branchRows.filter((r) => pullOf(r.result)?.number === number);
  const newest = withIt[0];
  const newestPr = pullOf(newest.result)!;
  // Rows after its newest record, with none of their own, are its later pushes in flight, while it takes them.
  const later = takesNoMore(newest, newestPr) ? [] : branchRows.slice(0, branchRows.indexOf(newest)).filter((r) => !pullOf(r.result));
  const rows = [...later, ...withIt];
  return { rows, live: rows[0], pr: newestPr };
}

/** A wake's words without its "pull request #57: ", as the band and the push list say them. */
export function wakeCause(line: string): string {
  return line.replace(/^pull request #\d+: /, "");
}

const wokeOf = (row: Row): string | null => {
  const g = row.result?.github as { line?: unknown } | undefined;
  return typeof g?.line === "string" ? wakeCause(g.line) : null;
};

/** The pushes of a group, afk's numbered and people's commits unnumbered, newest first. */
function pushesOf(group: PullGroup, seenAt: (head: string) => string | null): PullPushView[] {
  const byPush = new Map<number, PullPushView & { row: Row | null }>();
  const theirs: { after: number; view: PullPushView }[] = [];
  // Oldest row first, so a newer row's word on a push stands.
  const rows = [...group.rows].reverse();
  rows.forEach((row, i) => {
    const pr = pullOf(row.result);
    if (!pr) return;
    // The row's first push follows the wake that ended the row before it, where one did.
    const before = rows.slice(0, i).reverse().find((r) => pullOf(r.result));
    const after = before ? wokeOf(before) : null;
    const own = [...(pr.earlier ?? []), { push: pr.push ?? 1, head: pr.head, pushedAt: pr.pushedAt, why: pr.why }];
    own.forEach((e, k) => byPush.set(e.push, { push: e.push, head: e.head, at: e.pushedAt, why: pushWhy(e.push, e.why ?? null, k === 0 ? after : null), came: null, who: null, row: k === own.length - 1 ? row : null }));
    const push = pr.push ?? 1;
    for (const t of pr.theirs ?? []) {
      if (theirs.some((x) => x.view.head === t.sha)) continue;
      theirs.push({ after: push, view: { push: null, head: t.sha, at: t.date ?? null, why: theirWhy(t.who, t.subject, t.merge), came: null, who: t.who } });
    }
  });
  // What came of each push: the wake that ended its row, else, for the newest, where GitHub has got to.
  for (const p of byPush.values()) {
    const woke = p.row && p.row.state === "failed" ? wokeOf(p.row) : null;
    if (woke && pullOf(p.row!.result)?.push === p.push) p.came = { text: woke, at: p.row!.endedAt, then: "and the Do woke" };
  }
  const newest = Math.max(...byPush.keys());
  const top = byPush.get(newest);
  if (top && !top.came) {
    const passed = seenAt(top.head);
    if (passed) top.came = { text: "Checks passed", at: passed, then: null };
  }
  const out: PullPushView[] = [];
  for (const n of [...byPush.keys()].sort((a, b) => b - a)) {
    for (const t of theirs.filter((x) => x.after === n)) out.push(t.view);
    const { row: _row, ...view } = byPush.get(n)!;
    out.push(view);
  }
  return out;
}

/** A Do's reply as its row records it (AFK-10414, `pull-requests/reply.ts`), read here without that module's server reads. */
interface RecordedReply {
  at: string;
  id: number;
  url: string | null;
  answers: { comment?: number; review?: number } | null;
  body: string;
}

const repliesOf = (result: Record<string, unknown> | null | undefined): RecordedReply[] => (Array.isArray(result?.replies) ? (result.replies as RecordedReply[]) : []);

/** The replies a group's rows record, oldest first. */
function repliesIn(rows: Row[]) {
  const seen = new Set<number>();
  return rows
    .flatMap((r) => repliesOf(r.result))
    .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** A group as its page reads it. */
export function pullView(group: PullGroup): PullView {
  const { live, pr } = group;
  const seen = pr.seen;
  const checks = seen && seen.head === pr.head ? seen.checks.map((c) => ({ ...c, sent: true })) : [];
  const checksPassedAt = (head: string) => {
    if (!seen || seen.head !== head || seen.checks.length === 0) return null;
    if (!seen.checks.every((c) => c.state === "passed" || c.state === "skipped")) return null;
    return seen.checks.map((c) => c.endedAt ?? "").sort().at(-1) || null;
  };
  const pushes = pushesOf(group, checksPassedAt);
  const pushOfHead = new Map(pushes.filter((p) => p.push !== null).map((p) => [p.head, p.push!]));
  const replies = repliesIn(group.rows);
  const view = (r: SeenReview): PullReviewView => ({
    key: `${r.kind}:${r.id}`,
    kind: r.kind,
    who: r.who,
    bot: r.bot,
    state: r.state,
    push: r.head ? (pushOfHead.get(r.head) ?? null) : null,
    at: r.at,
    dismissedAt: r.dismissedAt ?? null,
    body: r.body,
    url: r.url,
    lines: r.lines.map((l) => ({ ...l, replies: replies.filter((x) => x.answers?.comment === l.id).map(replyView) })),
    replies: replies.filter((x) => x.answers?.review === r.id).map(replyView),
    sent: true,
  });
  const reviews = (seen?.reviews ?? []).map(view);
  // A reply that answers nothing named is afk's own comment on the conversation.
  for (const r of replies.filter((x) => !x.answers?.review && !x.answers?.comment)) {
    reviews.push({ key: `afk:${r.id}`, kind: "comment", who: "afk", bot: false, state: "COMMENTED", push: null, at: r.at, dismissedAt: null, body: r.body, url: r.url, lines: [], replies: [], sent: true });
  }
  reviews.sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? ""));
  const unchecked = (live.result?.unchecked ?? null) as { cause?: { kind?: string; who?: string } } | null;
  return {
    number: pr.number,
    url: pr.url,
    method: pr.method,
    push: pr.push ?? 1,
    head: pr.head,
    pushedAt: pr.pushedAt,
    firstAt: group.rows.map((r) => r.createdAt).sort()[0],
    pushes,
    checks,
    reviews,
    approvals: { required: seen?.approvals ?? 0, given: approvalsGiven(seen?.reviews ?? []) },
    refused: live.state === "in_review" && seen?.refused ? seen.refused : null,
    closed: seen?.closed ?? null,
    merged:
      live.state === "landed" || live.state === "merged"
        ? { by: pr.mergedBy ?? null, at: live.endedAt, commits: (pr.landed ?? []).map((sha, i) => ({ sha, subject: seen?.subjects?.[i] ?? null })) }
        : null,
    unchecked: live.state === "merged" ? (unchecked?.cause?.kind === "commit" ? `a commit by ${unchecked.cause.who || "someone"} came in with it` : "main moved under it just before the merge") : null,
    woke: live.state === "failed" ? wokeOf(live) : null,
    // Whose credential pushed (AFK-10418's `by`); a record from before it names none.
    through: pr.by ? { by: pr.by, who: seen?.through?.who ?? null } : null,
    // The live row's own record says why it is being brought up to date; a later push in flight has none yet.
    updating: live.state === "queued" || live.state === "running" ? (pullOf(live.result)?.updating ?? null) : null,
    queue: pr.queue ? { position: pr.queue.position } : null,
    held: pr.held?.why ?? null,
    step: live.step ?? null,
  };
}

const replyView = (r: { at: string; body: string; url: string | null }): PullReplyView => ({ at: r.at, body: r.body, url: r.url });

const step = (o: Partial<LandingGraphStep> & Pick<LandingGraphStep, "id" | "label" | "stage" | "state">): LandingGraphStep => ({
  group: null,
  detail: null,
  startedAt: null,
  ms: null,
  waitingSince: null,
  waitedMs: null,
  usualMs: null,
  needs: [],
  ...o,
});

const checkState: Record<PullView["checks"][number]["state"], LandingGraphState> = { queued: "pending", running: "running", passed: "passed", failed: "failed", skipped: "not_run" };

/**
 * A landing's steps after its repo's checks, on a repo that lands through
 * pull requests (the design's columns): Push to GitHub, the checks on
 * GitHub, Review with a row for each review and the approval it waits for,
 * Merge on GitHub and Update afk's main. `pull` is null before the first
 * push opens one; `live` is the live row, whose state says how far it has
 * got.
 */
export function pullSteps(live: Pick<Landing, "state" | "step">, pull: PullView | null, now: number): LandingGraphStep[] {
  const state = live.state;
  const inFlight = state === "queued" || state === "running";
  // Back with the Do, its pull request stays open on GitHub, so what follows it is still to come.
  const open = state === "failed" && pull !== null && pull.woke !== null && !pull.closed;
  const ended = !inFlight && state !== "in_review" && !open;
  const pushing = state === "running" && (live.step ?? "").startsWith("pushing to GitHub");
  const merged = state === "landed" || state === "merged";
  const steps: LandingGraphStep[] = [];

  // Push to GitHub: the live push, once it is made.
  const pushed = pull !== null && !inFlight;
  // A person's commit on top, which the Do was woken to take in.
  const theirs = state === "failed" && pull?.pushes[0]?.push === null;
  steps.push(
    step({
      id: "push",
      label: "Push to GitHub",
      stage: "main",
      state: pushing ? "running" : theirs ? "commented" : pushed ? "passed" : ended ? "not_run" : "pending",
      detail: pull && !inFlight ? (pull.push === 1 ? `opened #${pull.number}` : `push ${pull.push}`) : pull ? `push ${pull.push + 1}` : null,
    }),
  );

  // The checks on GitHub, at the live head, under their box's own step: none drawn while a push is under way or before GitHub reports.
  const checks = pull && !inFlight ? pull.checks : [];
  steps.push(step({ id: "github", label: "Checks on GitHub", stage: "github", state: githubState(checks, state), detail: githubWords(checks, state) }));
  for (const c of checks) {
    const ms = c.startedAt ? (c.endedAt ? Date.parse(c.endedAt) : now) - Date.parse(c.startedAt) : null;
    const s = checkState[c.state];
    steps.push(
      step({
        id: `github:${c.name}`,
        label: c.name,
        stage: "github",
        group: "github",
        state: s,
        detail: c.state === "skipped" ? "skipped" : c.state === "queued" ? "queued" : c.state === "failed" ? c.title || c.conclusion || "failed" : null,
        startedAt: s === "running" || s === "passed" || s === "failed" ? c.startedAt : null,
        ms: s === "running" || s === "passed" || s === "failed" ? ms : null,
      }),
    );
  }

  // Review, under its own step: a row for each review and comment, the closer's, and the approvals it still waits for.
  const need = pull ? approvalsShort(pull) : 0;
  const waits = pull !== null && need > 0 && state === "in_review";
  const since = waits ? approvalSince(pull) : null;
  steps.push(
    step({
      id: "review",
      label: "Review",
      stage: "review",
      state: reviewState(pull, state, waits),
      detail: pull ? reviewWords(pull) : null,
      waitingSince: since,
      waitedMs: since ? now - Date.parse(since) : null,
    }),
  );
  if (pull) {
    for (const r of pull.reviews) {
      const s: LandingGraphState = r.state === "APPROVED" ? "passed" : r.state === "DISMISSED" ? "not_run" : "commented";
      steps.push(step({ id: `review:${r.key}`, label: reviewerName(r.who), stage: "review", group: "review", state: s, detail: reviewDetail(r), startedAt: r.at }));
    }
    if (pull.closed) steps.push(step({ id: "review:closed", label: pull.closed.who, stage: "review", group: "review", state: "commented", detail: "closed it", startedAt: pull.closed.at }));
    if (waits && since) steps.push(step({ id: "review:approval", label: need === 1 ? "An approval" : `${need} approvals`, stage: "review", group: "review", state: "waiting", waitingSince: since, waitedMs: now - Date.parse(since) }));
  }

  // Merge on GitHub, then Update afk's main.
  const following = state === "in_review" && (live.step ?? "").startsWith("merged on GitHub");
  const mergeState: LandingGraphState = merged || following ? "passed" : pull?.refused ? "failed" : ended ? "not_run" : "pending";
  steps.push(step({ id: "merge", label: "Merge on GitHub", stage: "after", state: mergeState, detail: mergeState === "passed" ? (pull?.method === "merge" ? "merge commit" : (pull?.method ?? null)) : pull?.refused ? "refused" : pull?.queue ? "in the merge queue" : null }));
  const updateState: LandingGraphState = state === "landed" ? "passed" : following ? "running" : ended ? "not_run" : "pending";
  steps.push(step({ id: "update", label: "Update afk's main", stage: "after", state: updateState }));
  return steps;
}

/** The box of checks on GitHub as one mark: failed, running, then passed, else still to come, or not run once the landing ended without them. */
function githubState(checks: PullView["checks"], state: Landing["state"]): LandingGraphState {
  if (checks.some((c) => c.state === "failed")) return "failed";
  if (checks.some((c) => c.state === "running" || c.state === "queued")) return "running";
  if (checks.length > 0) return "passed";
  return state === "in_review" ? "pending" : state === "landed" || state === "merged" ? "passed" : state === "queued" || state === "running" ? "pending" : "not_run";
}

/** Review as one mark: said something the Do woke with or closed it, waits for approvals, has them, else to come. */
function reviewState(pull: PullView | null, state: Landing["state"], waits: boolean): LandingGraphState {
  if (!pull) return state === "queued" || state === "running" ? "pending" : "not_run";
  if (pull.closed) return "commented";
  if (state === "failed" && pull.woke && pull.reviews.some((r) => r.push === pull.push && (r.state === "COMMENTED" || r.state === "CHANGES_REQUESTED"))) return "commented";
  if (waits) return "waiting";
  if (pull.approvals.given.length >= pull.approvals.required && (pull.approvals.required > 0 || pull.approvals.given.length > 0)) return "passed";
  if (state === "landed" || state === "merged") return "passed";
  return state === "in_review" || state === "queued" || state === "running" ? "pending" : "not_run";
}

/**
 * Where a landing's pull request stands, as its card says it (AFK-10415),
 * from its own row: null for a landing through none, and for a later push
 * still on the lander, whose card says what the lander does.
 */
export function pullCard(row: Pick<Landing, "state" | "step" | "landedSha" | "endedAt" | "result">): PullOnCard | null {
  const pr = pullOf(row.result);
  if (!pr) return null;
  const none = { since: null, approvals: 0, cause: null, sha: null };
  switch (row.state) {
    case "landed":
      return { ...none, kind: "merged", sha: row.landedSha };
    case "merged":
      return { ...none, kind: "unchecked" };
    case "in_review":
      break;
    default: {
      const woke = wokeOf(row as Row);
      return woke ? { ...none, kind: "woke", cause: woke, since: row.endedAt } : null;
    }
  }
  if ((row.step ?? "").startsWith("merged on GitHub")) return { ...none, kind: "following" };
  if (pr.held) return { ...none, kind: "held", since: pr.held.since };
  if (pr.queue) return { ...none, kind: "queue", since: pr.queue.at };
  const seen = pr.seen && pr.seen.head === pr.head ? pr.seen : null;
  if (seen?.refused) return { ...none, kind: "refused", since: seen.refused.at };
  if (!seen || seen.checks.some((c) => c.state === "queued" || c.state === "running")) return { ...none, kind: "checks", since: pr.pushedAt };
  const short = Math.max(0, seen.approvals - approvalsGiven(seen.reviews).length);
  if (short > 0) return { ...none, kind: "approval", approvals: short, since: approvalSince({ checks: seen.checks, pushedAt: pr.pushedAt }) };
  return { ...none, kind: "merging" };
}

/**
 * Which step's output a landing through a pull request opens on, as the
 * design's boards select it: a close's comment, the merge (or GitHub's
 * refusal of it), a person's commit under Push to GitHub, the failed check
 * or the review the Do woke with, a check on GitHub still running, else
 * Push to GitHub. Null while a push is on the lander, whose pick is the
 * lander's.
 */
export function pullPick(state: Landing["state"], pull: PullView, steps: Pick<LandingGraphStep, "id" | "stage" | "state">[]): string | null {
  if (state === "queued" || state === "running") return null;
  if (pull.closed && steps.some((s) => s.id === "review:closed")) return "review:closed";
  if (state === "landed" || state === "merged" || pull.refused) return "merge";
  const github = steps.filter((s) => s.stage === "github" && s.id !== "github");
  if (state === "failed" && pull.woke) {
    if (pull.pushes[0]?.push === null) return "push";
    const failed = github.find((s) => s.state === "failed");
    if (failed) return failed.id;
    const said = steps.filter((s) => s.stage === "review" && s.id !== "review" && s.state === "commented").at(-1);
    if (said) return said.id;
  }
  if (state === "in_review") {
    const at = github.find((s) => s.state === "running") ?? github.find((s) => s.state === "failed");
    if (at) return at.id;
  }
  return "push";
}

/**
 * A pull request's view with GitHub's words kept only for `shown`, the step
 * whose output the answer carries, as a check's output is (AFK-10415): each
 * other review's body, its comments' and the replies come empty, their
 * count kept, and each other check's summary, so a poll carries one long
 * review at most however many a pull request has.
 */
export function pullShown(pull: PullView, shown: string | null): PullView {
  return {
    ...pull,
    checks: pull.checks.map((c) => (`github:${c.name}` === shown ? c : { ...c, summary: null, sent: false })),
    reviews: pull.reviews.map((r) =>
      `review:${r.key}` === shown ? r : { ...r, body: "", lines: r.lines.map((l) => ({ ...l, body: "", replies: [] })), replies: [], sent: false },
    ),
  };
}
