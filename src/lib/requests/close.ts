import type { RequestClosing, RequestRef } from "../domain/requests";
import { BY_PLATFORM, type Todo, type TodoActor } from "../domain/todos";
import { log } from "../log";
import type { PlatformText } from "../platform-text";
import { needsForTodos } from "../store/bound/needs";
import { getTodo } from "../store/bound/products";
import { getRequest, getTeam, reopenBehindTeam, requestsRaisedBy, setRequestClosed, unneededRequests } from "../store/bound/teams";
import { setTodoState } from "../store/bound/todo-writes";
import type { StoredRequest } from "../store/requests";
import { requestNotWantedMessage } from "../wakes";
import { recordRequest, type RequestActor } from "./record";

/**
 * How a request closes (AFK-14295): answered in full closes it done, and
 * the waiting work starts by the ordinary rule; the team's no closes it
 * won't do with their reason, and wakes the Do on each work that needs it
 * to re-plan; and a request no open work needs any more closes won't do by
 * itself. One set of functions, reached by the tracker route's linked todo
 * (`upstream/follow.ts`), by `close_todo`, by a person's close on the
 * request's page, and by the sweep here.
 */

/** Who hears a no: a seam a test plays. */
export interface RequestTellers {
  /** Tell the Do on this todo; whether one heard, live or parked. */
  doOnTodo(todoId: string, text: PlatformText): Promise<boolean>;
}

const sessionTellers: RequestTellers = {
  async doOnTodo(todoId, text) {
    const { sessionTells } = await import("../session-tells");
    return await sessionTells.tellDoOnTodo(todoId, text, { type: "request_closed", payload: { todoId } });
  },
};

/** How a request closed: how, the team's reason or the answer's source where there is one, and who closed it, as Audit names them. */
export interface Closing {
  how: RequestClosing;
  reason: string | null;
  by: RequestActor;
  /** Merged by a tidy (AFK-14298): the request kept, and the conversation's date it tidied for. */
  merged?: { into: RequestRef; tidiedFor: string };
}

const AFK: RequestActor = { name: "afk" };

/** The outcome each closing gives the request's todo. */
const OUTCOME: Record<RequestClosing, "done" | "wont_do"> = { answered: "done", no: "wont_do", unneeded: "wont_do", withdrawn: "wont_do", merged: "wont_do" };

/** How Audit says each closing. */
const CLOSED_WORDS: Record<RequestClosing, string> = { answered: "answered", no: "the team said no", unneeded: "no open work needs it", withdrawn: "withdrawn, its issue closed by afk", merged: "merged" };

/** Close an open request as `closing` says, by `by` as its history names them, and do what the closing asks. */
export async function closeRequest(request: StoredRequest, closing: Closing, by: { actor: TodoActor | null; closedBy: string | null }, tell: RequestTellers = sessionTellers): Promise<void> {
  if (request.state === "open") await setTodoState(by.actor, request.id, "closed", OUTCOME[closing.how], by.closedBy);
  await requestClosed(request, closing, tell);
}

/**
 * What follows a request's todo closing however it closed: its closing kept
 * on the request, Audit's row, and on a no the Do on each open work that
 * needs it told. A wake that reaches nobody is logged, never thrown.
 */
export async function requestClosed(request: StoredRequest, closing: Closing, tell: RequestTellers = sessionTellers): Promise<void> {
  await setRequestClosed(request.id, { how: closing.how, reason: closing.reason, at: new Date().toISOString(), ...(closing.merged ? { into: closing.merged.into, tidiedFor: closing.merged.tidiedFor } : {}) });
  await requestClosedTold(request, closing, tell);
}

/**
 * What a request's closing tells once it is written (AFK-14296): Audit's
 * row, on a no the Do on each open work that needs it, and each Ask
 * blocked on it (AFK-14300). A press that
 * writes the closing in its own transaction calls this after the commit.
 */
export async function requestClosedTold(request: StoredRequest, closing: Closing, tell: RequestTellers = sessionTellers): Promise<void> {
  await recordRequest({ productId: request.productId, on: request.ref, by: closing.by, what: `Closed ${request.ref}: ${CLOSED_WORDS[closing.how]}${closing.reason ? ` (${closing.reason})` : ""}` });
  if (closing.how === "no") await tellNo(request, closing.reason, tell);
  // An Ask blocked on it is back to On it once it is answered, or waits on the request a tidy kept (AFK-14300).
  const { blocksOnClosedRequest } = await import("../person-state/filing");
  await blocksOnClosedRequest(request, closing.how, closing.merged?.into ?? null);
}

/** The Do on each open work that needs the request hears the team's no. */
async function tellNo(request: StoredRequest, reason: string | null, tell: RequestTellers): Promise<void> {
  const team = await getTeam(request.request.teamId);
  for (const work of await openWorkOf(request.id)) {
    const heard = await tell.doOnTodo(work.id, requestNotWantedMessage({ requestRef: request.ref, team: team?.name ?? "The team", reason, workRef: work.ref }));
    if (!heard) log.info("requests", `${request.ref} closed on a no, and no Do on ${work.ref} heard it`);
  }
}

/** The open work that needs a request. */
async function openWorkOf(requestId: string) {
  return ((await needsForTodos([requestId])).get(requestId)?.neededBy ?? []).filter((w) => w.state === "open");
}

/**
 * A request whose todo closed by a session's `close_todo` or a person's
 * press: done is the answer they learned, which the body gives with where it
 * came from; won't do is the team's no, or, where no open work needs it any
 * more, a request nothing waits on.
 */
export async function requestClosedBy(request: StoredRequest, outcome: "done" | "wont_do" | null, by: RequestActor, reason: string | null = null): Promise<void> {
  const how: RequestClosing = outcome !== "wont_do" ? "answered" : (await openWorkOf(request.id)).length > 0 ? "no" : "unneeded";
  await requestClosed(request, { how, reason, by });
}

/** Why `close_todo` doesn't close a request raised in a tracker done: the team marks its issue done there, and the request follows. */
function trackerDoneRefusal(ref: string, linked: Todo | null): string {
  return `${ref} is a request raised as ${linked?.issue ? linked.issue.key : "an issue afk filed in their tracker"}: the team marks it done there, and the request closes done when they do. To drop it, close it with outcome wont_do, which closes the issue there as not planned.`;
}

/**
 * `close_todo` before it closes a request: one raised in a tracker follows
 * its linked todo, so done is refused, and won't do closes the issue there
 * (`closeIssue`, through its gates) and the linked todo first. The request,
 * for `requestsAfterClose`; null where the todo is no open request.
 */
export async function requestBeforeClose(target: Todo, outcome: "done" | "wont_do", by: { actor: TodoActor | null; closedBy: string | null }, closeIssue: (linked: Todo) => Promise<unknown>): Promise<StoredRequest | null> {
  if (target.state !== "open" || target.hold !== "request") return null;
  const request = await getRequest(target.id);
  if (!request?.request.linkedTodoId) return request;
  const linked = await getTodo(request.request.linkedTodoId);
  if (outcome === "done") throw new Error(trackerDoneRefusal(target.ref, linked));
  if (linked?.state === "open") {
    await closeIssue(linked);
    await setTodoState(by.actor, linked.id, "closed", "wont_do", by.closedBy, null, false);
  }
  return request;
}

/**
 * `close_todo` after it closed a todo: a request records how it closed,
 * and a linked todo a session dropped
 * takes the requests it raised with it, so the two never disagree.
 */
export async function requestsAfterClose(a: { target: Todo; todo: Todo; request: StoredRequest | null; reopen: boolean; by: { actor: TodoActor | null; closedBy: string | null }; byName: () => Promise<string> }): Promise<void> {
  // A request's reopen cleared its closing as it wrote the todo (`reopenRequest`).
  if (a.reopen) return;
  if (a.request) await closedBySession(a.request, a.todo.outcome, { name: await a.byName() });
  if (a.target.hold !== "issue" || a.todo.state !== "closed") return;
  for (const raised of await requestsRaisedBy({ id: a.todo.id, productId: a.todo.productId })) {
    if (raised.state !== "open") continue;
    await setTodoState(a.by.actor, raised.id, "closed", "wont_do", a.by.closedBy, null, false);
    await requestClosed(raised, { how: "withdrawn", reason: null, by: { name: await a.byName() } });
  }
}

/**
 * A request a session closed with `close_todo`: one raised in a tracker,
 * whose issue the session had afk close as not planned, was withdrawn, and
 * nobody is told the team said no; any other is read as `requestClosedBy`
 * reads a close.
 */
async function closedBySession(request: StoredRequest, outcome: "done" | "wont_do" | null, by: RequestActor): Promise<void> {
  if (request.request.linkedTodoId && outcome === "wont_do") return await requestClosed(request, { how: "withdrawn", reason: null, by });
  await requestClosedBy(request, outcome, by);
}

/** Why a closed request stays closed once its team is gone (AFK-14676), as a person or a session reads it. */
export function teamGoneRefusal(ref: string): string {
  return `${ref} was a request to a team that has since been removed, so it stays closed. Raise what it asked with another team in a new request.`;
}

/**
 * Reopen a closed request (AFK-14676), the one way every reopen of one
 * goes: `reopen` writes its todo open, as the caller writes any todo's, and
 * its closing is cleared, in one transaction behind its team's lock. Where
 * the team was removed since it closed, nothing is written and `refused`
 * says why, since an open request would wait on a team nobody can raise it
 * with (AFK-14412).
 */
export async function reopenRequest(request: StoredRequest, reopen: () => Promise<Todo | null>): Promise<{ todo: Todo | null; refused: null } | { todo: null; refused: string }> {
  const written = await reopenBehindTeam(request, reopen);
  return written ? { todo: written.reopened, refused: null } : { todo: null, refused: teamGoneRefusal(request.ref) };
}

/**
 * Write a todo's state as `write` does, but a closed request's reopen
 * behind its team (`reopenRequest`), throwing its refusal where the team is
 * gone (AFK-14676): `close_todo`'s write, and each of Backlog's selection.
 */
export async function writeTodoState(todo: Todo, state: "open" | "closed", write: () => Promise<Todo | null>): Promise<Todo | null> {
  const request = state === "open" && todo.hold === "request" && todo.state === "closed" ? await getRequest(todo.id) : null;
  if (!request) return await write();
  const { todo: reopened, refused } = await reopenRequest(request, write);
  if (refused) throw new Error(refused);
  return reopened;
}

/** Backlog's check before it reopens a selection (AFK-14676): the refusal for the first closed request in it whose team is gone, before any row is written; null where none is. */
export async function selectionReopenRefusal(todos: readonly Todo[]): Promise<string | null> {
  for (const todo of todos.filter((t) => t.hold === "request" && t.state === "closed")) {
    const request = await getRequest(todo.id);
    if (request && !(await getTeam(request.request.teamId))) return teamGoneRefusal(todo.ref);
  }
  return null;
}

/**
 * The requests a linked todo raised move as it does (`upstream/follow.ts`):
 * closed by the issue's state, or reopened with it, but for one whose team
 * is gone, which stays closed, logged (AFK-14676).
 */
export async function moveRaisedRequests(linked: Todo, move: { close: Omit<Closing, "by"> } | { reopen: true }, tell?: RequestTellers): Promise<void> {
  for (const r of await requestsRaisedBy({ id: linked.id, productId: linked.productId })) {
    if ("reopen" in move && r.state === "closed") {
      const { refused } = await reopenRequest(r, () => setTodoState(BY_PLATFORM, r.id, "open", undefined, null, null, false));
      if (refused) log.info("requests", `${linked.ref} reopened, and ${r.ref} stays closed: its team has since been removed`);
    } else if ("close" in move && r.state === "open") {
      await closeRequest(r, { ...move.close, by: AFK }, { actor: BY_PLATFORM, closedBy: "platform" }, tell);
    }
  }
}

/**
 * The sweep: every open request that no open work needs any more closes
 * won't do by itself, saying so. One that fails is logged and the rest go on.
 */
export async function closeUnneededRequests(): Promise<number> {
  let closed = 0;
  for (const request of await unneededRequests()) {
    try {
      await closeRequest(request, { how: "unneeded", reason: null, by: AFK }, { actor: BY_PLATFORM, closedBy: "platform" });
      closed++;
    } catch (e) {
      log.warn("requests", `could not close ${request.ref}, which no open work needs: ${(e as Error).message}`);
    }
  }
  return closed;
}
