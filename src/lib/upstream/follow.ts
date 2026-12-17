import { adapterFor } from "../connections/check";
import { readConnectionCredential } from "../connections/credential";
import { TOOLS, type ConnectionContext, type IssueChange, type TrackerPort } from "../connections/types";
import type { Product } from "../domain/products";
import { BY_PLATFORM, type IssueReply, type ListedTodo, type Todo } from "../domain/todos";
import { log } from "../log";
import { listConnections, setIssuesSeenAt } from "../store/bound/connections";
import { deferQuestion } from "../store/bound/deferred-questions";
import { getProduct, listProducts, patchTodoIssue } from "../store/bound/products";
import { setTodoState } from "../store/bound/todo-writes";
import { moveRaisedRequests, type RequestTellers } from "../requests/close";
import { addIssueReplies, agreementPausedAt, lastTeamReplyAt } from "../store/bound/upstream";
import type { ConnectionRow } from "../store/connections";
import { AGREEMENT_DEFAULTS } from "../working-agreement";
import { commentUpstream, type UpstreamDeps } from "./file";
import { issueNotWantedMessage, upstreamAskedMessage, upstreamRestrictedReplyMessage } from "../wakes";
import type { PlatformText } from "../platform-text";
import { followUpComment, issueWhere, replyCard, silenceCard, TEAM_ANSWERS } from "./issue-words";
import { agreementTermsOf, askPaused, ctxOf, linkedOf, notePause, ownerKey, placesAsked, stopLabelOf, waiting, worksOf, type AskedPlace } from "./pause";

/**
 * Linked todos follow their issues (AFK-2656, U9 of AFK-2418's plan). Every
 * five minutes the issue sweep (`issue-sweep.ts`) asks each tracker
 * connection of an unmanaged product what moved among afk's issues since its
 * last look, and here each linked todo follows its issue:
 * - **done** in the tracker closes it as done, and the work that needs it
 *   starts by the ordinary rule;
 * - **closed as not wanted** closes it as won't do, which leaves the need
 *   unmet, and the session that filed it hears the reason, unless afk closed
 *   it itself (`close_todo`, AFK-9058), which wakes nobody;
 * - **reopened** reopens it;
 * - **a reply** from the team is kept once, for the todo pane, and reaches
 *   the Do on the work that needs it, else the session that filed it, else
 *   the work's owner by card, fenced as untrusted;
 * - **silence** past the agreement's days draws afk's one comment, and past
 *   as many again a card to the work's owner, after which afk says nothing
 *   more upstream;
 * - **moved or deleted**, which no list of changes shows, is found by an
 *   hourly look at each issue open work needs: a move the connection still
 *   reaches is followed under its new key; anything else marks the issue
 *   gone, and the park sweep reads a parked Do's wait on it as impossible.
 *
 * The team's stop label is read first, at every sweep (`pause.ts`).
 *
 * The linked todos followed are the product's at the tracker's tool and
 * place, whichever of its client's connections afk filed each through, and
 * the tracker is asked about those filed under another account by key, so
 * moving the tracker to another connection drops none of them (AFK-12404).
 * Those the use filed at a place *Change where…* pointed it away from are
 * followed there, asked about by key alone, and looked up there each hour
 * (AFK-12462). Each such place is read from a seen time of its own, kept on
 * its linked todos' issues, so one that can't be asked never holds back the
 * use's own (AFK-12986).
 */

/** How often a linked todo's issue is looked up by its key. */
export const LOOK_EVERY_MS = 60 * 60_000;

/** The longest reply kept: the rest is cut, with a mark saying so. */
const REPLY_MAX = 4_000;

const DAY_MS = 24 * 60 * 60_000;

/** Who hears a reply, and the filer of a not-wanted issue: a seam a test plays. */
export interface Tellers {
  /** Tell the Do on this todo; whether one heard, live or parked. */
  doOnTodo(todoId: string, text: PlatformText): Promise<boolean>;
  /** Tell the session that filed a linked todo; whether it heard, or will at its revive. */
  filer(sessionId: string, text: PlatformText): Promise<boolean>;
}

const sessionTellers: Tellers = {
  async doOnTodo(todoId, text) {
    const { sessionTells } = await import("../session-tells");
    return await sessionTells.tellDoOnTodo(todoId, text, { type: "upstream_issue", payload: { todoId } });
  },
  async filer(sessionId, text) {
    const { sessionTells } = await import("../session-tells");
    const asker = await sessionTells.askerOfSession(sessionId);
    if (!asker) return false;
    return (await sessionTells.tellAsker(asker, () => text, { type: "upstream_issue", payload: { sessionId } })) !== "gone";
  },
};

export interface FollowDeps extends UpstreamDeps {
  tell?: Tellers;
  /** Who hears a request's no (AFK-14295), in tests. */
  requestTell?: RequestTellers;
}

/** What one sweep did, for its log line and for tests. */
export interface SweepTally {
  moved: number;
  replies: number;
  closed: number;
  reopened: number;
  nudged: number;
  gone: number;
  paused: number;
  resumed: number;
}

/** The sweep over every unmanaged product's tracker connection. One that fails is logged and the rest go on. */
export async function sweepIssues(now: Date = new Date(), deps: FollowDeps = {}): Promise<SweepTally> {
  const tally: SweepTally = { moved: 0, replies: 0, closed: 0, reopened: 0, nudged: 0, gone: 0, paused: 0, resumed: 0 };
  for (const product of await listProducts()) {
    if (product.managed !== false || product.status === "archived") continue;
    const conn = (await listConnections(product.id)).find((c) => c.kind === "tracker");
    if (!conn) continue;
    try {
      await followConnection(product, conn, now, deps, tally);
    } catch (e) {
      log.warn("issue-sweep", `${product.slug}: the issue sweep failed: ${(e as Error).message}`);
    }
  }
  return tally;
}

/** One tracker connection's look: the stop label, what moved since the last look, the follow-ups owed, and the hourly looks. */
export async function followConnection(product: Product, conn: ConnectionRow, now: Date, deps: FollowDeps = {}, tally?: SweepTally): Promise<void> {
  const t = tally ?? { moved: 0, replies: 0, closed: 0, reopened: 0, nudged: 0, gone: 0, paused: 0, resumed: 0 };
  const adapter = adapterFor(conn.tool);
  if (!adapter?.tracker) return;
  const tracker = adapter.tracker;
  const ctx: ConnectionContext = { tool: conn.tool, place: conn.place, reach: conn.reach, credential: await readConnectionCredential(conn.credentialRef), clientId: product.clientId };
  const terms = await agreementTermsOf(product.id);
  const label = stopLabelOf(terms);
  const by = await askPaused(adapter, ctx, conn, label);
  if (by !== undefined) {
    const moved = await notePause(product, conn, by, label, now);
    if (moved === "paused") t.paused++;
    if (moved === "resumed") t.resumed++;
  }
  // From before the call, so what moves while it runs is read again next time; a reply read twice is kept and told once.
  const lookedAt = now.toISOString();
  const since = conn.issuesSeenAt ?? conn.createdAt;
  const where = issueWhere(product.name, TOOLS[conn.tool].name);
  // Each old place's seen time is written before the use's own, so a failed write leaves both where they were (AFK-12986).
  const read: PlaceRead = { product, conn, tracker, since, lookedAt, where, deps, t };
  for (const p of placesAsked(conn, ctx, await linkedOf(conn))) {
    if (p.alone) await followOldPlace(p, read);
    else await followPlace(p, read, since);
  }
  await setIssuesSeenAt(conn.id, lookedAt);
  const open = (await linkedOf(conn)).filter((l) => l.state === "open" && l.issue && !l.issue.gone);
  if (open.length === 0) return;
  const works = await worksOf(open);
  if ((await agreementPausedAt(product.id)) === null) {
    const days = terms?.followUp.nudgeAfterDays ?? AGREEMENT_DEFAULTS.followUp.nudgeAfterDays;
    for (const todo of open) {
      try {
        await followUp(todo, works.get(todo.id) ?? [], days, where, now, deps, t);
      } catch (e) {
        log.error("issue-sweep", `${product.slug}: could not follow up ${todo.ref}: ${(e as Error).message}`);
      }
    }
  }
  for (const todo of open) {
    if ((works.get(todo.id) ?? []).length === 0) continue;
    if (todo.issue!.lookedAt && now.getTime() - Date.parse(todo.issue!.lookedAt) < LOOK_EVERY_MS) continue;
    try {
      await look(tracker, ctxOf(ctx, todo), todo, now, t);
    } catch (e) {
      log.warn("issue-sweep", `${product.slug}: could not look up ${todo.ref} (${todo.issue!.key}): ${(e as Error).message}`);
    }
  }
}

/** What one sweep of a tracker use carries to each place it reads. */
interface PlaceRead {
  product: Product;
  conn: ConnectionRow;
  tracker: TrackerPort;
  /** The use's seen time as this sweep read it, and the time this sweep stamps. */
  since: string;
  lookedAt: string;
  where: string;
  deps: FollowDeps;
  t: SweepTally;
}

/**
 * A place *Change where…* pointed the use away from, read from its own seen
 * time: the earliest of its todos' `seenAt`, which the Change stamps with the
 * use's seen time from before it (AFK-13015), or the use's for one a Change
 * before that left without one. Asked, each todo's is stamped with this
 * sweep's time; where it can't be asked, each that has none keeps the use's,
 * so what moved there meanwhile is read once it can be (AFK-12462,
 * AFK-12986).
 */
async function followOldPlace(p: AskedPlace, r: PlaceRead): Promise<void> {
  const since = p.todos.map((t) => t.issue?.seenAt ?? r.since).reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
  const asked = await followPlace(p, r, since);
  for (const t of p.todos) {
    if (asked) await patchTodoIssue(t.id, { seenAt: r.lookedAt });
    else if (!t.issue?.seenAt) await patchTodoIssue(t.id, { seenAt: r.since });
  }
}

/** What moved at one place the tracker is asked about since then, each change followed on its linked todo; false where an old place couldn't be asked. */
async function followPlace(p: AskedPlace, r: PlaceRead, since: string): Promise<boolean> {
  const changes = await changesAt(p, r, since);
  if (!changes) return false;
  // By key within its place: a GitHub issue's number names another issue at another place.
  const byKey = new Map(p.todos.filter((l) => l.issue).map((l) => [l.issue!.key, l]));
  for (const change of changes) {
    const todo = byKey.get(change.key);
    if (todo) await followLogged(todo, change, r);
  }
  return true;
}

/** What moved at the place since the last look, or null where an old place couldn't be asked, which is logged; the use's own place's failure fails the sweep. */
async function changesAt(p: AskedPlace, r: PlaceRead, since: string): Promise<IssueChange[] | null> {
  try {
    return await r.tracker.changedSince(p.ctx, since, p.also, p.alone);
  } catch (e) {
    if (!p.alone) throw e;
    log.warn("issue-sweep", `${r.product.slug}: could not read what moved on ${p.also.join(", ")} in ${p.ctx.place}: ${(e as Error).message}`);
    return null;
  }
}

/** One change followed, a failure logged so the rest go on. */
async function followLogged(todo: Todo, change: IssueChange, r: PlaceRead): Promise<void> {
  try {
    await follow(r.conn, todo, change, r.where, r.deps, r.t);
  } catch (e) {
    log.error("issue-sweep", `${r.product.slug}: could not follow ${todo.ref} (${change.key}): ${(e as Error).message}`);
  }
}

/** One issue that moved: its state and when, the team's new replies, and what its state means for the linked todo. */
async function follow(conn: ConnectionRow, todo: Todo, change: IssueChange, where: string, deps: FollowDeps, t: SweepTally): Promise<void> {
  t.moved++;
  // afk's own not-planned close (AFK-9058) is the one move its stamp answers for; any other is the team's, and clears it.
  const ownClose = !!todo.issue?.closedByAfkAt && change.state === "wont_do";
  await patchTodoIssue(todo.id, { raw: change.raw, movedAt: change.updatedAt, ...(todo.issue?.closedByAfkAt && !ownClose ? { closedByAfkAt: null } : {}) });
  const team = change.comments.filter((c) => c.author.trim().toLowerCase() !== conn.identity.name.trim().toLowerCase());
  const kept = await addIssueReplies(
    todo.id,
    team.map((c): IssueReply => ({ author: c.author || "someone", body: c.body.length > REPLY_MAX ? `${c.body.slice(0, REPLY_MAX)} […]` : c.body, at: c.at, byAfk: false, forRef: null })),
  );
  if (kept.length > 0) {
    t.replies += kept.length;
    const works = (await worksOf([todo])).get(todo.id) ?? [];
    for (const reply of kept) await tellReply(todo, reply, works, where, deps);
  }
  if (change.state === "done" && todo.state === "open") {
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done", "platform");
    t.closed++;
    await moveRaisedRequests(todo, { close: { how: "answered", reason: `${change.key} closed done in ${where}` } }, deps.requestTell);
  } else if (change.state === "wont_do" && todo.state === "open") {
    const works = (await worksOf([todo])).get(todo.id) ?? [];
    await setTodoState(BY_PLATFORM, todo.id, "closed", "wont_do", "platform");
    t.closed++;
    if (ownClose) return;
    await moveRaisedRequests(todo, { close: { how: "no", reason: change.reason ?? null } }, deps.requestTell);
    if (todo.creatorSessionId) {
      const heard = await (deps.tell ?? sessionTellers).filer(todo.creatorSessionId, issueNotWantedMessage({ linkedRef: todo.ref, key: change.key, where, reason: change.reason ?? null, work: works }));
      if (!heard) log.warn("issue-sweep", `${todo.ref} closed won't do, and the session that filed it can't hear it`);
    }
  } else if (change.state === "open" && todo.state === "closed") {
    await setTodoState(BY_PLATFORM, todo.id, "open", undefined, null, null, false);
    t.reopened++;
    await moveRaisedRequests(todo, { reopen: true });
  }
}

/**
 * A team's reply, to whoever can act on it: the Do on each work that needs
 * the issue, a parked one woken by it; else the session that filed the
 * issue; else the work's owner, by card. A restricted issue's words go only
 * to the Do on the work its footer names and to the filer (AFK-6185): a Do
 * on any other work that needs it, which may be on another product, hears
 * only that a reply came.
 */
async function tellReply(todo: Todo, reply: IssueReply, works: readonly ListedTodo[], where: string, deps: FollowDeps): Promise<void> {
  const tell = deps.tell ?? sessionTellers;
  const issue = todo.issue!;
  const words = (workRef: string | null) => upstreamAskedMessage({ linkedRef: todo.ref, key: issue.key, where, author: reply.author, body: reply.body, workRef });
  const named = (work: ListedTodo) => !issue.restricted || work.ref === issue.forRef;
  let heard = false;
  for (const work of works) {
    if (named(work)) {
      if (await tell.doOnTodo(work.id, words(work.ref))) heard = true;
    } else {
      await tell.doOnTodo(work.id, upstreamRestrictedReplyMessage({ linkedRef: todo.ref, key: issue.key, where, author: reply.author, workRef: work.ref }));
    }
  }
  if (heard) return;
  const filerWork = issue.restricted ? (works.find(named)?.ref ?? null) : (works[0]?.ref ?? null);
  if (todo.creatorSessionId && (await tell.filer(todo.creatorSessionId, words(filerWork)))) return;
  const work = works[0];
  if (!work || !todo.creatorSessionId) {
    log.warn("issue-sweep", `${reply.author}'s reply on ${todo.issue!.key} (${todo.ref}) reached no session and no owner`);
    return;
  }
  const card = replyCard({ where, author: reply.author, body: reply.body, restricted: todo.issue!.restricted, item: waiting(work, todo) });
  await deferQuestion({ productId: work.productId, todoId: work.id, sessionId: todo.creatorSessionId, question: card.question, header: card.header, options: [{ label: TEAM_ANSWERS.take }, { label: TEAM_ANSWERS.leave }] });
}

/**
 * Silence on one open issue: past the agreement's days without a reply, afk
 * comments once, through the gates as the session that filed it; past as
 * many days again with still none, a card tells each owner of the work that
 * needs it, once. Then nothing more is said upstream.
 */
async function followUp(todo: Todo, works: readonly ListedTodo[], days: number, where: string, now: Date, deps: FollowDeps, t: SweepTally): Promise<void> {
  const issue = todo.issue!;
  if (issue.ownerToldAt) return;
  const replied = await lastTeamReplyAt(todo.id);
  const quietSince = Math.max(Date.parse(todo.createdAt), replied ? Date.parse(replied) : 0);
  const quiet = now.getTime() - quietSince;
  if (!issue.nudgedAt) {
    if (quiet < days * DAY_MS || !todo.creatorSessionId) return;
    // Stamped first: a comment whose outcome afk can't tell may have been posted, and is never posted twice.
    await patchTodoIssue(todo.id, { nudgedAt: now.toISOString() });
    try {
      const workProduct = works[0] ? ((await getProduct(works[0].productId))?.name ?? null) : null;
      await commentUpstream({ todo: todo.id, body: followUpComment(days, workProduct), sessionId: todo.creatorSessionId, forRef: works[0]?.ref ?? null }, deps);
      t.nudged++;
    } catch (e) {
      log.warn("issue-sweep", `${todo.ref}: afk's one follow-up on ${issue.key} wasn't posted: ${(e as Error).message}`);
    }
    return;
  }
  if (replied && Date.parse(replied) > Date.parse(issue.nudgedAt)) return;
  if (now.getTime() - Date.parse(issue.nudgedAt) < days * DAY_MS || !todo.creatorSessionId) return;
  await patchTodoIssue(todo.id, { ownerToldAt: now.toISOString() });
  const told = new Set<string>();
  for (const work of works) {
    const key = ownerKey(work);
    if (told.has(key)) continue;
    told.add(key);
    const card = silenceCard({ where, days: Math.round((now.getTime() - quietSince) / DAY_MS), item: waiting(work, todo) });
    await deferQuestion({ productId: work.productId, todoId: work.id, sessionId: todo.creatorSessionId, question: card.question, header: card.header, options: [{ label: TEAM_ANSWERS.take }, { label: TEAM_ANSWERS.leave }] });
  }
}

/** The hourly look: a move the connection reaches is followed under its new key; one out of reach, or a deletion, marks the issue gone. */
async function look(tracker: TrackerPort, ctx: ConnectionContext, todo: Todo, now: Date, t: SweepTally): Promise<void> {
  if (!tracker.look) return;
  const issue = todo.issue!;
  const seen = await tracker.look(ctx, issue.key);
  if (seen.found) {
    await patchTodoIssue(todo.id, { lookedAt: now.toISOString(), ...(seen.key !== issue.key ? { key: seen.key, url: seen.url } : {}) });
    if (seen.key !== issue.key) log.info("issue-sweep", `${todo.ref}: ${issue.key} moved to ${seen.key} in ${ctx.place}, and afk follows it there`);
    return;
  }
  await patchTodoIssue(todo.id, { lookedAt: now.toISOString(), gone: { why: seen.why, at: now.toISOString() } });
  t.gone++;
  log.info("issue-sweep", `${todo.ref}: ${seen.why}`);
}
