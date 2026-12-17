import type { RequestView } from "../domain/requests";
import type { ListedTodo, Todo } from "../domain/todos";
import { needsForTodos } from "../store/bound/needs";
import { getClient } from "../store/bound/clients";
import { getProduct, getTodo } from "../store/bound/products";
import { getRequest, getTeam } from "../store/bound/teams";
import { issueRepliesFor } from "../store/bound/upstream";
import { needIssue } from "../need-issue";
import { todoSchedule } from "../todo-schedule";

/**
 * A request's own part of its page (AFK-14295, part B of the request page
 * design): its kind, the need, why and what we know, its team and holder,
 * when it is needed, and on the tracker route the issue its linked todo
 * stands for. Read for the todo pane alone, so no list pays for it.
 */
export async function requestViewFor(todo: Pick<Todo, "id" | "productId" | "hold">): Promise<RequestView | null> {
  if (todo.hold !== "request") return null;
  const stored = await getRequest(todo.id);
  if (!stored) return null;
  const r = stored.request;
  const [team, product, edges] = await Promise.all([getTeam(r.teamId), getProduct(todo.productId), needsForTodos([todo.id])]);
  const waiting = (edges.get(todo.id)?.neededBy ?? []).filter((w) => w.state === "open");
  return {
    kind: r.kind,
    need: r.need,
    why: r.why,
    known: r.known,
    team: team && (await teamOf(team, product?.clientId ?? null)),
    neededBy: stored.state === "open" ? await neededBy(todo.id, todo.productId, r.neededBy, waiting) : null,
    tracker: r.linkedTodoId ? await trackerOf(r.linkedTodoId) : null,
    closed: r.closed,
  };
}

/** The team as the page names it: linking to its record at its client, with whoever holds it. */
async function teamOf(team: { id: string; name: string; holder: { name: string } | null }, clientId: string | null): Promise<NonNullable<RequestView["team"]>> {
  const client = clientId ? await getClient(clientId) : null;
  return { id: team.id, name: team.name, href: client ? `/c/${client.slug}/teams/${team.id}` : "", holder: team.holder?.name ?? null };
}

/** A waiting work's ref where it sits on the request's own list, which every reader of the request reads; null elsewhere. */
const named = (w: ListedTodo, productId: string): string | null => (w.productId === productId ? w.ref : null);

/** Whether a Do on this work is parked on the request: on it by name, or on every need the work has. */
function parkedOn(w: ListedTodo, requestId: string): boolean {
  const wait = w.onActivityAt !== null && !w.waitMetAt ? w.waitOn : null;
  if (wait?.kind === "needs") return true;
  return wait?.kind === "todo" && wait.todoId === requestId;
}

/** Now where a Do is parked on it; else the team's hard date; else Plan's earliest start for the waiting work. */
async function neededBy(requestId: string, productId: string, hard: { date: string; source: string } | null, waiting: ListedTodo[]): Promise<RequestView["neededBy"]> {
  const parked = waiting.find((w) => parkedOn(w, requestId));
  if (parked) return { now: true, work: named(parked, productId) };
  if (hard) return { date: hard.date, set: "team", source: hard.source };
  const first = await firstStart(waiting);
  return first ? { date: first.date, set: "plan", work: named(first.work, productId) } : null;
}

/** The earliest start Plan's schedule gives the waiting work, and which work starts then. */
async function firstStart(waiting: ListedTodo[]): Promise<{ date: string; work: ListedTodo } | null> {
  const starts = await Promise.all(waiting.map(async (work) => ({ date: (await todoSchedule(work))?.startsAt ?? null, work })));
  const dated = starts.filter((s): s is { date: string; work: ListedTodo } => s.date !== null);
  return dated.reduce<{ date: string; work: ListedTodo } | null>((first, s) => (first === null || s.date < first.date ? s : first), null);
}

/** The linked todo as a need, with its issue and the replies on it, as `IssueThread` draws one under Needs. */
async function trackerOf(linkedId: string): Promise<RequestView["tracker"]> {
  const linked = await getTodo(linkedId);
  if (!linked?.issue) return null;
  const product = await getProduct(linked.productId);
  const issue = needIssue(linked);
  const replies = issue.restricted ? [] : ((await issueRepliesFor([linked.id])).get(linked.id) ?? []);
  return {
    need: { ref: linked.ref, id: linked.id, title: linked.title, state: linked.state, outcome: linked.outcome, productId: linked.productId, productName: product?.name ?? "", issue: { ...issue, replies } },
    filedAt: linked.createdAt,
  };
}
