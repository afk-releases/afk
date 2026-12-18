import type { RequestEvents, RequestView } from "../domain/requests";
import type { ListedTodo, Todo } from "../domain/todos";
import { needsForTodos } from "../store/bound/needs";
import { getClient } from "../store/bound/clients";
import { getProduct, getTodo } from "../store/bound/products";
import { getRequest, getTeam, requestEvents, teamStalls } from "../store/bound/teams";
import { requestStallWords } from "./position";
import { issueRepliesFor } from "../store/bound/upstream";
import { needIssue } from "../need-issue";
import type { StoredRequest } from "../store/requests";
import { todoSchedule } from "../todo-schedule";
import type { Sight } from "../sight";
import { listProductNames } from "../store/bound/products";
import { closedFor, eventsFor, mergedFor, namedFor } from "./tidy-cut";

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
  const [team, product, edges, part] = await Promise.all([getTeam(r.teamId), getProduct(todo.productId), needsForTodos([todo.id]), teamPart(stored, r.teamId)]);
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
    ...part,
    ...(await tidiedPart(r)),
  };
}

/** What a tidy wrote on the request (AFK-14298), whole, before a reader's cut: what it took in, and what it went into. */
async function tidiedPart(r: StoredRequest["request"]): Promise<Pick<RequestView, "mergedFrom" | "mergedInto">> {
  if (!r.mergedFrom?.length && !r.closed?.into) return {};
  const names = new Map((await listProductNames()).map((p) => [p.id, p.name]));
  const named = (m: { ref: string; productId: string }) => ({ ref: m.ref, productId: m.productId, productName: names.get(m.productId) ?? "" });
  return {
    ...(r.mergedFrom?.length ? { mergedFrom: { named: r.mergedFrom.map(named), hidden: 0 } } : {}),
    ...(r.closed?.into ? { mergedInto: named(r.closed.into) } : {}),
  };
}

/** What the team's Inbox item gives a request's page (AFK-14296): its raises and answers, its stall line while open, and the next conversation. */
async function teamPart(stored: StoredRequest, teamId: string): Promise<Pick<RequestView, "events" | "stall" | "nextConversationAt">> {
  const [events, stalls, team] = await Promise.all([requestEvents([stored.id]), teamStalls([teamId]), getTeam(teamId)]);
  const own = events.get(stored.id) ?? { raises: [], answers: [] };
  const stall = stored.state === "open" ? stallOn(stored, own, stalls.get(teamId) ?? []) : null;
  return { events: own, stall, nextConversationAt: team?.nextConversationAt ?? null };
}

/** The request's stall line where the daily check put one on it (AFK-14296), in words. */
function stallOn(stored: { id: string; createdAt: string }, events: RequestEvents, stalls: { key: string }[]): string | null {
  for (const kind of ["not_raised", "unanswered"] as const) {
    if (stalls.some((s) => s.key === `${kind}:${stored.id}`)) return requestStallWords(kind, { id: stored.id, createdAt: stored.createdAt, events }, new Date());
  }
  return null;
}

/** The team as the page names it: linking to its record and its Inbox item at its client, with whoever holds it. */
async function teamOf(team: { id: string; name: string; holder: { id: string; name: string } | null }, clientId: string | null): Promise<NonNullable<RequestView["team"]>> {
  const client = clientId ? await getClient(clientId) : null;
  return {
    id: team.id,
    name: team.name,
    href: client ? `/c/${client.slug}/teams/${team.id}` : "",
    holder: team.holder?.name ?? null,
    holderId: team.holder?.id ?? null,
    ...(clientId ? { clientId } : {}),
    ...(client ? { apart: client.productsApart } : {}),
    ...(client ? { inboxHref: `/c/${client.slug}/inbox?item=${encodeURIComponent(`team:${team.id}`)}` } : {}),
  };
}

/**
 * A request's pane cut for one reader (AFK-14296): whether they hold its
 * team, which draws its presses; and, with their sight, what a tidy wrote
 * on it, cut as the team's item cuts it (AFK-14298).
 */
export function requestFor(view: RequestView, personId: string | null, sight?: Sight): RequestView {
  const holds = personId !== null && view.team?.holderId === personId;
  const held = view.team ? { ...view, team: { ...view.team, holds } } : view;
  if (!sight) return held;
  const reader = { sight, holds, apart: view.team?.apart ?? true };
  return {
    ...held,
    closed: closedFor(held.closed),
    ...(held.events ? { events: eventsFor(held.events, reader) } : {}),
    ...(held.mergedFrom ? { mergedFrom: mergedFor(held.mergedFrom, reader) } : {}),
    ...(held.mergedInto ? { mergedInto: namedFor(held.mergedInto, reader) } : {}),
  };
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
export async function neededBy(requestId: string, productId: string, hard: { date: string; source: string } | null, waiting: ListedTodo[]): Promise<RequestView["neededBy"]> {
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
