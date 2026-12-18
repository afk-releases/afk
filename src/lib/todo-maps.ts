import { amendedDocumentsOf } from "./store/bound/amendments";
import { docsOwnedByTodos } from "./store/bound/docs";
import { epicsByIds, liveEpicsOn } from "./store/bound/epics";
import { needsClosure, needsForTodos } from "./store/bound/needs";
import { askOutputs, sentBackOutput, getProduct, getTodo, listProductNames, epicMemberCounts, todosByIds } from "./store/bound/products";
import { currentRules } from "./redaction-rules";
import { issueRepliesFor } from "./store/bound/upstream";
import type { RequestView } from "./domain/requests";
import { requestViewFor } from "./requests/view";
import { needIssue } from "./need-issue";
import { requestReadsFor } from "./requests/signal-read";
import type { RequestSignal } from "./domain/requests";
import type { PersonState } from "./domain/person-state";
import { personStates } from "./store/bound/teams";
import { paneState } from "./person-state/read";
import { getSession, sessionsByIds } from "./store/bound/sessions";
import { verifyRoundsOf } from "./store/bound/verifications";
import { type EpicWithMembers } from "./store/epics";
import { epicHref, hrefForSession, hrefsForSessions, todoHref } from "./session-where";
import { liveSessions } from "./live-sessions";
import { liveStatus } from "./live-status";
import { todosBeingClassified } from "./todo-kind";
import { holdInboxOf } from "./hold-inbox";
import { isSentBack } from "./holds";
import { plansOfSessions, type SessionPlans } from "./plans";
import { designCardsOf } from "./design-cards";
import { answersQueued, cardState, columnFor, owesAnswersFor, restsOver, waitChainsFor } from "./activity";
import type { TodoReading, TodoVerify } from "./domain/activity";
import { type AmendedDocument, writesAgreement } from "./domain/amendments";
import type { DocMeta } from "./domain/documents";
import type { RoleScope } from "./domain/jobs";
import type { EpicSummary, ProductTodoMaps, TodoPane } from "./domain/route-contracts";
import type { HarnessSession, TodoSessionSummary } from "./domain/sessions";
import type { AskOutput, Epic, EpicMember, EpicProgress, ExplorationYield, ProductEpic, TodoEpic, Todo, ListedTodo, TodoFiledBySession, EpicDrawer, TodoNeed, TodoNeeds, TodoPlacing, IssueReply, NeedIssue } from "./domain/todos";
import { activityWord } from "./domain/activity";
import { isLiveStatus } from "./domain/sessions";
import { isStalled, liveTodoSessions, readyClosuresOver, type ReadyClosure } from "./ready";
import { sharedOrders, type Orders } from "./order-read";
import { ownerElsewhere, rowName, rowOwner, rowRef, UPKEEP } from "./order";
import { fixHoldsFor } from "./range-hold";
import { NO_NEEDS, NO_PLACING, listedMaps, readingOf, yieldPlacing, type ReadingMaps } from "./todo-reading";
import { todoRevivesFor } from "./todo-revive";
import { epicPlace } from "./place-steps";

export { NO_NEEDS, NO_PLACING };

/**
 * The per-todo maps a board is drawn from, keyed by ref.
 *
 * Two surfaces render todos with everything about them in hand — a product's
 * master list, and Activity — and both send the maps whole rather than
 * fetching per todo, because opening a row must not cost a request. That is
 * one assembly, so it lives here rather than inline in the route that happened
 * to need it first.
 *
 * Keyed by **ref** throughout: refs are globally unique (`idx_todos_ref` is
 * UNIQUE and numbers are never reused), the board has no view of ids on a row,
 * and a global surface can therefore use the same maps a product-scoped one
 * does without a second keying.
 */

/**
 * Todo ref → the session doing it, for every todo one is live on.
 *
 * Live in the sense the session manager means it: a row this instance can
 * still stream. Sessions never reach `ended` on their own (TODO-56), so a
 * marker built from stored status alone would show every todo ever started as
 * forever in flight.
 */
export async function todoSessionsFor(
  todos: Pick<ListedTodo, "id" | "ref">[],
  sessions: HarnessSession[],
  asks?: Map<string, number>,
): Promise<Record<string, TodoSessionSummary>> {
  const refById = new Map(todos.map((t) => [t.id, t.ref]));
  const out: Record<string, TodoSessionSummary> = {};
  for (const session of await liveStatus.withLiveStatus(sessions, asks)) {
    const ref = refById.get(session.attachId);
    if (!ref || session.status === "ended" || session.status === "error") continue;
    // On its way out (AFK-2366): it asked to finish and its process is
    // going, so its card reads what it will once it has gone — the rest or
    // wait it asked for — never an idle session needing you. The ready sweep
    // still counts it live, so nothing starts beside it.
    if (liveSessions.get(session.id)?.leaving) continue;
    out[ref] = {
      id: session.id,
      status: session.status,
      mode: session.mode ?? "do",
      // Why it stopped, where a classifier has said (AFK-266). Every surface
      // drawing one of these rows reads it beside the status: the board's
      // grounds, the backlog row's wash, a ref's hover card.
      rest: session.rest ?? null,
      // Its stored cards (AFK-588), which read Needs you whatever it rests on.
      asks: session.asks,
    };
  }
  return out;
}

/**
 * The rows of the sessions this instance holds live on these todos, oldest
 * first: the live map says which sessions those are, and one read gives their
 * rows (AFK-721). What `todoSessionsFor` needs, where a board read every
 * session its products had ever had to find the few still running.
 */
export async function liveSessionsOn(todos: Pick<ListedTodo, "id">[]): Promise<HarnessSession[]> {
  const ids = new Set(todos.map((t) => t.id));
  const live = liveSessions.listLive();
  if (ids.size === 0 || live.length === 0) return [];
  const rows = await sessionsByIds(live.map((s) => s.id));
  return [...rows.values()]
    .filter((s) => s.altitude === "todo" && ids.has(s.attachId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Todo ref → the session doing it, for these todos, from the live map alone. */
export async function liveTodoSessionsFor(
  todos: Pick<ListedTodo, "id" | "ref">[],
  asks?: Map<string, number>,
): Promise<Record<string, TodoSessionSummary>> {
  return await todoSessionsFor(todos, await liveSessionsOn(todos), asks);
}

/**
 * Todo ref → its attached documents, for the todos that have any.
 *
 * Sent whole rather than fetched per todo: the list is short (a thinking pass
 * leaves one or two), and the alternative is a request every time a selection
 * moves.
 */
export async function todoDocsFor(todos: ListedTodo[]): Promise<Record<string, DocMeta[]>> {
  // One read for the list: per todo, it was a round trip for each of a
  // product's hundreds of todos on every refetch (AFK-653).
  const byId = await docsOwnedByTodos(todos.map((t) => t.id));
  const out: Record<string, DocMeta[]> = {};
  for (const todo of todos) if (byId[todo.id]) out[todo.ref] = byId[todo.id];
  return out;
}

/**
 * Todo ref → its needs edges both ways, for the todos with any (AFK-170).
 *
 * One read of the edge table for the whole list, whichever end of an edge each
 * todo is at, and each product named once however many ends sit on it: an
 * edge may cross products, and a chip for another product's todo says whose.
 */
export async function todoNeedsFor(todos: ListedTodo[], { requests: withSignals = false }: { requests?: boolean } = {}): Promise<Record<string, TodoNeeds>> {
  const named = needNamer();
  const [edges, asNeed, holds] = await Promise.all([
    needsForTodos(todos.map((t) => t.id), todos),
    named,
    // A failed release Verify's open fix holds its target, and what waits on it (AFK-2246).
    named.then((asNeed) => fixHoldsFor(todos, asNeed)),
  ]);
  // Where each request needed stands, and the issue of each raised in a tracker, read only where a list needs one (AFK-14299).
  // Where each Ask needed has its person's word (AFK-14300), read only where a pane draws the rows, beside the requests.
  const [requests, states] = await Promise.all([
    requestNeedsFor([...edges.values()].flatMap((e) => e.needs), withSignals),
    askStatesFor([...edges.values()].flatMap((e) => e.needs), withSignals),
  ]);
  // The replies on the issues linked todos stand for, read only where a list needs one (AFK-2656), a tracker request's among them.
  const linked = [...[...edges.values()].flatMap((e) => e.needs), ...requests.linked.values()].filter((t) => t.issue && !t.issue.restricted);
  const replies = linked.length ? await issueRepliesFor([...new Set(linked.map((t) => t.id))]) : undefined;
  const need = (t: ListedTodo): TodoNeed => withPerson(withReplies(withRequest(asNeed(t), requests, asNeed), replies), states);
  const out: Record<string, TodoNeeds> = {};
  for (const todo of todos) {
    const found = edges.get(todo.id);
    const held = holds.get(todo.id);
    if (found || held) {
      out[todo.ref] = { needs: found?.needs.map(need) ?? [], neededBy: found?.neededBy.map(asNeed) ?? [], ...(held ? { holds: held } : {}) };
    }
  }
  return out;
}

/** The requests among a list's needs: where each stands, and the linked todo of each raised in a team's tracker, by the request's id (AFK-14299). */
async function requestNeedsFor(all: ListedTodo[], read: boolean): Promise<{ signals: Map<string, RequestSignal>; linked: Map<string, Todo> }> {
  // Only a pane, which draws each need's row, reads them: a list's needs mark no position (AFK-14299).
  const needs = read ? all.filter((t) => t.hold === "request") : [];
  if (needs.length === 0) return { signals: new Map(), linked: new Map() };
  const { signals, linked } = await requestReadsFor(needs.map((t) => t.id));
  const todos = linked.size > 0 ? await todosByIds([...new Set(linked.values())]) : new Map<string, Todo>();
  const out = new Map<string, Todo>();
  for (const [requestId, linkedId] of linked) {
    const todo = todos.get(linkedId);
    if (todo?.issue) out.set(requestId, todo);
  }
  return { signals, linked: out };
}

/**
 * A request need with where it stands, and, where it was raised in a team's
 * tracker, its linked todo's issue, the replies on it read under the linked
 * todo's id, and that todo's product, whose cut the issue takes (AFK-14299).
 */
function withRequest(need: TodoNeed, requests: { signals: Map<string, RequestSignal>; linked: Map<string, Todo> }, asNeed: (t: ListedTodo) => TodoNeed): TodoNeed & { issueOf?: string } {
  const signal = requests.signals.get(need.id);
  if (!signal) return need;
  const linked = requests.linked.get(need.id);
  return { ...need, request: signal, ...(linked ? { issue: needIssue(linked), issueProductId: linked.productId, issueProductName: asNeed(linked).productName, issueOf: linked.id } : {}) };
}

/** Where the person on each Ask among a list's needs stands, by the Ask's id (AFK-14300): read only where a pane draws the rows, and never on a click op. */
async function askStatesFor(all: ListedTodo[], read: boolean): Promise<Map<string, PersonState>> {
  const asks = read ? all.filter((t) => t.hold === "ask" && !t.clickOp) : [];
  return asks.length > 0 ? await personStates(asks.map((t) => t.id)) : new Map();
}

/** An Ask need with where its person stands on it, once one is set (AFK-14300): its row says it. */
function withPerson(need: TodoNeed, states: Map<string, PersonState>): TodoNeed {
  const person = need.state === "open" ? states.get(need.id) : undefined;
  return person ? { ...need, person } : need;
}

/** A todo → the need it is, every product named from one read (AFK-721); a linked todo's with its issue, and the replies on it where they were read (AFK-2656). */
export async function needNamer(): Promise<(t: ListedTodo) => TodoNeed> {
  const names = new Map((await listProductNames()).map((p) => [p.id, p.name]));
  return (t) => {
    return {
      ref: t.ref,
      id: t.id,
      title: t.title,
      state: t.state,
      outcome: t.outcome,
      productId: t.productId,
      productName: names.get(t.productId) ?? "",
      ...(t.issue ? { issue: needIssue(t) } : {}),
    };
  };
}

/** A need with the replies on its issue, where they were read. A restricted issue's stay where only those it names see them. */
function withReplies(need: TodoNeed & { issueOf?: string }, replies: Map<string, IssueReply[]> | undefined): TodoNeed {
  // A tracker request's replies are its linked todo's (AFK-14299); the id that read them leaves with the need.
  const { issueOf, ...bare } = need;
  const id = issueOf ?? need.id;
  if (!bare.issue || bare.issue.restricted || !replies?.has(id)) return bare;
  return { ...bare, issue: { ...bare.issue, replies: replies.get(id)! } };
}



/** The todos this instance has a live session on — the manager's map, never rows. */
export async function liveTodoIds(): Promise<Set<string>> {
  return new Set((await liveTodoSessions(liveSessions.listLive())).map((s) => s.todoId));
}

/**
 * Todo ref → its placing (AFK-1184), for the open todos not on Activity:
 * where its row stands in its product's order, and what a press of Place
 * meets. A started or closed todo, and a hold, has none.
 */
export async function todoPlacingFor(
  todos: ListedTodo[],
  given?: ReadonlySet<string>,
  read?: Orders,
  { queuedOnly = false }: { queuedOnly?: boolean } = {},
): Promise<Record<string, TodoPlacing>> {
  const eligible = todos.filter((t) => t.state === "open" && t.onActivityAt === null && t.hold === null);
  if (eligible.length === 0) return {};
  const liveOn = given ?? (await liveTodoIds());
  // Every product's order, not only the todos' own: a need placed on another
  // product is in the order, and brings nothing (AFK-2042). A nudge's read
  // shares one reading of them (AFK-1814).
  const orders = read ?? (await sharedOrders());
  const inOrder = new Set(orders.orders.flatMap((o) => [...o.inOrder]));
  // A list that draws only `stalled` walks only the queued todos' closures,
  // since only a queued todo stalls (`isStalled`); the rest read empty (AFK-1814).
  const ids = eligible.filter((t) => !queuedOnly || inOrder.has(t.id)).map((t) => t.id);
  const reached = ids.length > 0 ? await needsClosure(ids, [...todos, ...orders.todos.values()]) : new Map<string, ListedTodo[]>();
  const [closures, asNeed] = await Promise.all([
    ids.length > 0 ? readyClosuresOver(reached, ids, liveOn, inOrder) : new Map<string, ReadyClosure>(),
    needNamer(),
  ]);
  const out: Record<string, TodoPlacing> = {};
  for (const todo of eligible) {
    const order = orders.byProduct.get(todo.productId);
    const key = order?.rowOf.get(todo.id);
    if (!order || !key) continue;
    const closure = closures.get(todo.id) ?? NO_CLOSURE;
    const queued = order.inOrder.has(todo.id);
    let row: TodoPlacing["row"];
    if (key === UPKEEP) {
      row = { key, name: "Upkeep", state: todo.upkeepPosition !== null ? "upkeep" : "upkeep_unordered", place: null };
    } else {
      const r = order.rows.find((x) => x.key === key)!;
      const ref = rowRef(r, orders, todo.ref);
      row = { key, name: rowName(r, orders, todo.ref), ...(ref ? { ref } : {}), state: r.state, place: r.place, ...ownerElsewhere(rowOwner(r, orders), todo.productId) };
    }
    out[todo.ref] = {
      row,
      queued,
      stopped: todo.stoppedAt !== null,
      // The milestone it starts with, where that is its item (AFK-3591); the milestone itself is no milestone's need.
      milestone: key.startsWith("milestone:") && key !== `milestone:${todo.id}` ? (orders.todos.get(key.slice("milestone:".length))?.ref ?? null) : null,
      marks: closure.marks.map(asNeed),
      blockedBy: closure.blockedBy.map(({ todo: t, why }) => ({ ...asNeed(t), why })),
      stalled: isStalled(queued, closure),
    };
  }
  return out;
}

/** A todo whose closure was not walked: nothing to bring, so nothing stalls it. */
const NO_CLOSURE: ReadyClosure = { marks: [], blockedBy: [] };

/** One todo's placing — what the place route answers with; `read` the orders a press decides from, fresh. */
export async function placingOfTodo(todo: ListedTodo, read?: Orders): Promise<TodoPlacing> {
  return (await todoPlacingFor([todo], undefined, read))[todo.ref] ?? NO_PLACING;
}

/** One todo's edges, both ways — what the needs route answers with. */
export async function needsOfTodo(todo: ListedTodo): Promise<TodoNeeds> {
  return (await todoNeedsFor([todo], { requests: true }))[todo.ref] ?? NO_NEEDS;
}

/**
 * Todo ref → the session that filed it, named, linked, and cited by its own
 * ref where it is an exploration minted one (AFK-174).
 *
 * Resolved server-side because only the server can turn a session id into a
 * name and a page — `hrefForSession` is the one thing that knows how a session
 * link is spelled (TODO-104), and it reaches any altitude, so a todo filed by
 * a client session or by a session on another product links just as well as
 * one filed next door.
 *
 * Deduped by session id: one session commonly files a handful of loose ends in
 * a turn, and resolving each row separately would walk the same three lookups
 * again on every poll.
 */
export async function todoFiledByFor(todos: ListedTodo[]): Promise<Record<string, TodoFiledBySession>> {
  const resolved = await sessionsNamed(todos.flatMap((t) => (t.creatorSessionId ? [t.creatorSessionId] : [])));
  const out: Record<string, TodoFiledBySession> = {};
  for (const todo of todos) {
    const filer = todo.creatorSessionId ? resolved.get(todo.creatorSessionId) : undefined;
    if (filer) out[todo.ref] = filer;
  }
  return out;
}

/**
 * Session ids → each session named and linked, in one read of the sessions
 * and one per kind of place they sit on (AFK-721). An id with no session is
 * absent.
 */
export async function sessionsNamed(ids: string[]): Promise<Map<string, TodoFiledBySession>> {
  const sessions = [...(await sessionsByIds(ids)).values()];
  const [hrefs, todos] = await Promise.all([
    hrefsForSessions(sessions),
    todosByIds(sessions.filter((s) => s.altitude === "todo").map((s) => s.attachId)),
  ]);
  return new Map(
    sessions.map((session) => [
      session.id,
      {
        ref: session.ref,
        todoRef: session.altitude === "todo" ? (todos.get(session.attachId)?.ref ?? null) : null,
        sessionId: session.id,
        title: session.title,
        href: hrefs.get(session.id) ?? null,
        scope: sessionScopeOf(session, (id) => todos.get(id)?.productId),
      },
    ]),
  );
}

/** The scope a session is at (AFK-1131): its product or client, or its todo's product. */
function sessionScopeOf(session: HarnessSession, productOfTodo: (id: string) => string | undefined): RoleScope | null {
  if (session.altitude === "client") return { kind: "client", id: session.attachId };
  if (session.altitude === "product") return { kind: "product", id: session.attachId };
  const productId = productOfTodo(session.attachId);
  return productId ? { kind: "product", id: productId } : null;
}

/** A session id → the session named and linked, cached for one assembly. */
export function sessionResolver(): (sessionId: string | null) => Promise<TodoFiledBySession | null> {
  const cache = new Map<string, TodoFiledBySession | null>();
  return async (sessionId) => {
    if (!sessionId) return null;
    let resolved = cache.get(sessionId);
    if (resolved === undefined) {
      const session = await getSession(sessionId);
      const todo = session?.altitude === "todo" ? await getTodo(session.attachId) : null;
      resolved = session
        ? {
            ref: session.ref,
            todoRef: todo?.ref ?? null,
            sessionId: session.id,
            title: session.title,
            href: await hrefForSession(session),
            scope: sessionScopeOf(session, () => todo?.productId),
          }
        : null;
      cache.set(sessionId, resolved);
    }
    return resolved;
  };
}

/**
 * Todo ref → the epic it is in, named and linked (AFK-205) — the sibling of
 * `todoFiledByFor`, and what a row wears its pill from. One read of the
 * epics for the whole list, and one of their members for the pane's
 * `N of M done` (AFK-215).
 */
export async function todoEpicFor(todos: ListedTodo[]): Promise<Record<string, TodoEpic>> {
  const ids = todos.flatMap((t) => (t.epicId ? [t.epicId] : []));
  const epics = await epicsByIds(ids);
  // Counted by aggregate (AFK-724): the members were read whole to be counted.
  const counts = await epicMemberCounts([...epics.keys()]);
  const out: Record<string, TodoEpic> = {};
  for (const todo of todos) {
    const epic = todo.epicId ? epics.get(todo.epicId) : undefined;
    if (!epic) continue;
    out[todo.ref] = {
      ref: epic.ref,
      title: epic.title,
      productId: epic.productId,
      label: epic.label,
      colour: epic.colour,
      href: epicHref(epic.ref),
      members: counts[epic.id]?.members ?? 0,
      done: counts[epic.id]?.done ?? 0,
      acceptance: epic.acceptance,
    };
  }
  return out;
}

/**
 * Epics as the Todos tab's containers draw them (AFK-724): each one's counts
 * by aggregate and in flight from the manager's map, so the board's read does not grow with an epic's closed members. Its pane
 * reads the rest from `/api/epics/[id]`.
 */
export async function epicSummariesFor(epics: Epic[]): Promise<EpicSummary[]> {
  if (epics.length === 0) return [];
  const ids = epics.map((e) => e.id);
  const [counts, names, liveIds] = await Promise.all([
    epicMemberCounts(ids),
    listProductNames(),
    liveTodoIds(),
  ]);
  // The few todos something is live on, read to learn their epic.
  const live = await todosByIds([...liveIds]);
  const productName = new Map(names.map((p) => [p.id, p.name]));
  return epics.map(({ body: _body, acceptance: _acceptance, ...epic }) => {
    const members = counts[epic.id]?.members ?? 0;
    const done = counts[epic.id]?.done ?? 0;
    return {
      ...epic,
      productName: productName.get(epic.productId) ?? "",
      progress: {
        members,
        open: members - done,
        done,
        inFlight: [...live.values()].filter((t) => t.epicId === epic.id && t.state === "open").length,
      },
    };
  });
}

/**
 * Todo ref → its Verify (AFK-1747), for the todos a Verify was asked of: one
 * read of their rounds, without their words, and the session manager's map
 * for whether the newest round's session is live. One statement whatever
 * the list, and only a todo a Do asked a Verify of has an entry.
 */
export async function todoVerifyFor(todos: ListedTodo[]): Promise<Record<string, TodoVerify>> {
  const rounds = await verifyRoundsOf(todos.map((t) => t.id));
  if (rounds.length === 0) return {};
  const live = new Set(liveSessions.listLive().filter((s) => isLiveStatus(s.status)).map((s) => s.id));
  const refOf = new Map(todos.map((t) => [t.id, t.ref]));
  const out: Record<string, TodoVerify> = {};
  for (const r of rounds) {
    const ref = refOf.get(r.todoId);
    if (!ref) continue;
    const sessions = (out[ref]?.sessions ?? 0) + (r.sessionId ? 1 : 0);
    out[ref] = {
      round: r.round,
      state: r.state,
      sessionId: r.sessionId,
      live: r.state === "running" && r.sessionId !== null && live.has(r.sessionId),
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      findings: r.state === "sent_back" ? r.findings : 0,
      sessions,
      startFailedAt: r.startFailedAt,
      startFailures: r.startFailures,
    };
  }
  return out;
}

/**
 * Todo ref → the document its newest amendment edits (AFK-2064), for the
 * trust todos among these: one read, and none where the list holds no trust
 * todo.
 */
export async function todoAmendsFor(todos: ListedTodo[]): Promise<Record<string, AmendedDocument>> {
  const trusts = todos.filter((t) => t.hold === "trust");
  if (trusts.length === 0) return {};
  const documents = await amendedDocumentsOf(trusts.map((t) => t.id));
  return Object.fromEntries(trusts.flatMap((t) => (documents.has(t.id) ? [[t.ref, documents.get(t.id)!]] : [])));
}

/**
 * What each trust todo's ref icon names (AFK-11181), keyed by ref: the
 * document its amendment edits, and `agreement` where that is an ops
 * manager's on an unmanaged product, whose document is its Working agreement.
 * Two statements whatever the list, the products' read only where an ops
 * manager's is among them.
 */
export async function trustWordsFor(todos: ListedTodo[]): Promise<Record<string, { amends: AmendedDocument; agreement?: true }>> {
  const amends = await todoAmendsFor(todos);
  const productOf = new Map(todos.map((t) => [t.ref, t.productId]));
  const products = Object.values(amends).includes("ops_manager") ? new Map((await listProductNames()).map((p) => [p.id, p])) : new Map<string, { managed?: boolean }>();
  return Object.fromEntries(
    Object.entries(amends).map(([ref, document]) => [
      ref,
      writesAgreement(products.get(productOf.get(ref)!), document) ? { amends: document, agreement: true as const } : { amends: document },
    ]),
  );
}

/** What a reading's batch read may be handed rather than read again. */
export interface ReadingOptions {
  /** The orders already read, where the caller has them (Backlog). */
  orders?: Orders;
  /** Each session's stored cards, where the caller has them (the Inbox). */
  asks?: Map<string, number>;
  /** Where each need that is a request stands, and a tracker request's issue (AFK-14299): a pane's, which draws the rows. */
  requests?: boolean;
}

/**
 * The batch reads behind every todo's reading (AFK-1098), each over the whole
 * list at once and keyed by ref: the one place the list of them is spelled,
 * so a field added to `TodoReading` is added once. `todoReadingsFor` zips them
 * per todo, and the Todos tab sends them as they are (AFK-724).
 */
async function readingMaps(todos: ListedTodo[], { orders, asks, requests }: ReadingOptions = {}): Promise<ReadingMaps> {
  const classifying = todosBeingClassified();
  // What each Start would revive (AFK-11146) reads which todos have nothing live, so it follows the live sessions.
  const [[todoSessions, todoRevive], todoDocs, todoNeeds, todoPlacing, todoFiledBy, todoEpic, todoVerify, todoAmends] = await Promise.all([
    liveTodoSessionsFor(todos, asks).then(async (live) => [live, await todoRevivesFor(todos, live)] as const),
    todoDocsFor(todos),
    todoNeedsFor(todos, { requests }),
    todoPlacingFor(todos, undefined, orders),
    todoFiledByFor(todos),
    todoEpicFor(todos),
    todoVerifyFor(todos),
    todoAmendsFor(todos),
  ]);
  return {
    todoSessions,
    todoVerify,
    todoAmends,
    ...(Object.keys(todoRevive).length > 0 ? { todoRevive } : {}),
    todoDocs,
    todoNeeds,
    todoPlacing,
    todoFiledBy,
    todoEpic,
    // By ref, like every other todo map — the board has no view of ids on a row.
    todosClassifying: todos.filter((t) => classifying.has(t.id)).map((t) => t.ref),
  };
}

/**
 * Todo ref → its reading (AFK-1098), for every one of these todos: what
 * Backlog, Activity, the Inbox and a todo's own pane send beside each todo.
 */
export async function todoReadingsFor(todos: ListedTodo[], options?: ReadingOptions): Promise<Record<string, TodoReading>> {
  const maps = await readingMaps(todos, options);
  return Object.fromEntries(todos.map((t) => [t.ref, readingOf(maps, t.ref)]));
}

/**
 * Every map a list of a product's todos carries beside its rows (AFK-724),
 * over these rows alone: the Todos tab's open halves, or one closed page.
 * Lean (AFK-1769): what only the pane draws, it reads with the todo.
 */
export async function productTodoMapsFor(todos: ListedTodo[]): Promise<ProductTodoMaps> {
  return listedMaps(await readingMaps(todos));
}

/**
 * One todo whole, with what its pane draws (AFK-724): what a list row
 * opens into, now that rows carry no body, and what a link to a todo no
 * loaded list holds opens with.
 */
export async function todoPaneFor(todo: Todo): Promise<TodoPane> {
  const [readings, holdInbox, outputs, sentBack, request, person] = await Promise.all([
    todoReadingsFor([todo], { requests: true }),
    holdInboxOf(todo),
    outputsOf(todo),
    sentBackOutputOf(todo),
    requestOf(todo),
    paneState(todo),
  ]);
  return {
    todo,
    ...readings[todo.ref],
    ...((await agreementOf(todo, readings[todo.ref].amends)) ? { agreement: true as const } : {}),
    ...(holdInbox ? { holdInbox } : {}),
    ...(outputs.length > 0 ? { outputs } : {}),
    ...(sentBack !== null ? { sentBackOutput: sentBack } : {}),
    ...(request ? { request } : {}),
    ...(person ? { person } : {}),
  };
}

/** A request's own part of its page (AFK-14295), read only for a request, so no other todo's pane sends its statements. */
async function requestOf(todo: Todo): Promise<RequestView | null> {
  return todo.hold === "request" ? await requestViewFor(todo) : null;
}

/**
 * Whether a trust todo's amendment edits its product's Working agreement
 * (AFK-11833), for its pane alone: the product is read only where the
 * amendment is the ops manager's, so no list's reading pays for it.
 */
async function agreementOf(todo: Todo, amends: AmendedDocument | undefined): Promise<boolean> {
  if (amends !== "ops_manager") return false;
  return writesAgreement(await getProduct(todo.productId), amends);
}

/**
 * What the command printed, as the user sent the ask back with it
 * (AFK-10869), redacted with the rules of this read: read only while the ask
 * is sent back, so no other todo's pane sends the statement.
 */
async function sentBackOutputOf(todo: Todo): Promise<string | null> {
  if (!isSentBack(todo)) return null;
  return await sentBackOutput(todo.id, await currentRules());
}

/**
 * What a command printed on an ask's steps (AFK-10868), redacted with the
 * rules of this read, read only where a tick marks an output, so no other
 * todo's pane sends the statement.
 */
async function outputsOf(todo: Todo): Promise<AskOutput[]> {
  if (!todo.askTicks?.some((t) => t.fields?.some((f) => f.kind === "output" && t.answers?.[f.name] !== undefined))) return [];
  return await askOutputs(todo.id, await currentRules());
}

/**
 * What an epic has come to, counted off its members now. In flight is asked
 * of the open members' own sessions, whatever product each is on, and in the
 * manager's sense — the reason this is not a store read.
 */
export async function epicProgress(members: EpicMember[], live?: Record<string, TodoSessionSummary>): Promise<EpicProgress> {
  const open = members.filter((t) => t.state === "open");
  const inFlight = live ?? (await liveTodoSessionsFor(open));
  return {
    members: members.length,
    open: open.length,
    done: members.length - open.length,
    inFlight: open.filter((t) => inFlight[t.ref]).length,
  };
}

/**
 * Epics with their members, as a product's payload carries them — and what
 * the epic pane draws (AFK-208): the session that made it, every member as a
 * yield row, and who drew it (AFK-1318).
 */
export async function productEpicsFor(epics: EpicWithMembers[]): Promise<ProductEpic[]> {
  // Every epic's members, creators and live sessions read once for the lot
  // (AFK-721), not once per epic.
  const allMembers = epics.flatMap((e) => e.members);
  const [names, creators, live, neighbours] = await Promise.all([
    listProductNames(),
    sessionsNamed(epics.flatMap((e) => (e.epic.creatorSessionId ? [e.epic.creatorSessionId] : []))),
    liveTodoSessionsFor(allMembers),
    Promise.all([...new Set(epics.map((e) => e.epic.productId))].map(async (p) => [p, await liveEpicsOn(p)] as const)),
  ]);
  const productName = new Map(names.map((p) => [p.id, p.name]));
  const nameOf = async (productId: string) => productName.get(productId) ?? "";
  const liveOn = new Map(neighbours);
  const rows = await wholeYieldRows(allMembers, nameOf, live);
  const rowOf = new Map(rows.map((r) => [r.todo.id, r]));
  return await Promise.all(epics.map(async ({ epic, members }) => ({
    ...epic,
    productName: productName.get(epic.productId) ?? "",
    members: {
      open: members.filter((t) => t.state === "open").map((t) => t.ref),
      closed: members.filter((t) => t.state === "closed").map((t) => t.ref),
    },
    progress: await epicProgress(members, live),
    createdBy: (epic.creatorSessionId ? creators.get(epic.creatorSessionId) : undefined) ?? null,
    // Each member's closure goes into the pane's one Place, not its row (AFK-1773).
    todos: members.map((t) => leanYieldRow(rowOf.get(t.id)!)),
    place: epicPlace(members.map((t) => rowOf.get(t.id)!)),
    drawnBy: await drawersOf(members),
    neighbours: (liveOn.get(epic.productId) ?? [])
      .filter((e) => e.id !== epic.id)
      .map((e) => ({ ref: e.ref, label: e.label, colour: e.colour })),
  })));
}

/**
 * Each session that filed one of an epic's members, with the plans it made
 * and the designs it made plans (AFK-1318, ADR 0089): where an epic's plans
 * are, now that it owns none. Ordered by each one's first filing among the
 * members; a todo a person filed names nobody. The one reading of who drew
 * an epic (AFK-2118): the pane draws it as `drawersOf`, with each design's
 * card, and `read_todo`'s `drawnBy` says it as it is. It reads the same
 * number of statements whatever the number of filers.
 */
export async function filersOf(
  members: Pick<Todo, "creatorSessionId" | "createdAt" | "ref">[],
): Promise<(TodoFiledBySession & SessionPlans)[]> {
  // Two todos filed in one millisecond tie on `createdAt`; a ref's number is
  // minted in filing order, so it settles them.
  const minted = (ref: string) => Number(ref.slice(ref.lastIndexOf("-") + 1)) || 0;
  const ids = [
    ...new Set(
      [...members]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || minted(a.ref) - minted(b.ref))
        .flatMap((t) => (t.creatorSessionId ? [t.creatorSessionId] : [])),
    ),
  ];
  if (ids.length === 0) return [];
  const [named, plansBy] = await Promise.all([sessionsNamed(ids), plansOfSessions(ids)]);
  return ids.flatMap((id) => {
    const session = named.get(id);
    return session ? [{ ...session, ...plansBy.get(id)! }] : [];
  });
}

/** Who drew an epic, as its pane draws them: `filersOf`, with each plan design's card. */
export async function drawersOf(members: Pick<Todo, "creatorSessionId" | "createdAt" | "ref">[]): Promise<EpicDrawer[]> {
  const filers = await filersOf(members);
  const cards = new Map((await designCardsOf(filers.flatMap((f) => f.designs.map((d) => d.id)))).map((c) => [c.id, c]));
  return filers.map((filer) => ({
    ...filer,
    designs: filer.designs.flatMap((d) => {
      const card = cards.get(d.id);
      return card ? [card] : [];
    }),
  }));
}

/**
 * Todos as yield rows: each with its product, its link, where its card is on
 * Activity, whether a session is live on it, and what it needs.
 *
 * It reads the answers off each todo's own sessions, for a surface that has no
 * board to hand — an epic's pane. A Done card is read as on Activity until the
 * sweep takes it off, which is within five minutes of its hours being up.
 */
export async function yieldRowsFor(
  todos: ListedTodo[],
  nameOf: (productId: string) => Promise<string>,
  given?: Record<string, TodoSessionSummary>,
): Promise<ExplorationYield[]> {
  return (await wholeYieldRows(todos, nameOf, given)).map(leanYieldRow);
}

/** A yield row with its whole placing, as the server reads it before an epic's Place is drawn from it. */
type WholeYieldRow = Omit<ExplorationYield, "placing"> & { placing: TodoPlacing };

/**
 * A yield row as a list sends it (AFK-1773): its todo without its words, as
 * `ListedTodo` says, which a member's whole body had been (most of an epic's
 * pane), and its placing counting the closure rather than naming it.
 */
function leanYieldRow({ todo, ...row }: WholeYieldRow): ExplorationYield {
  const { body: _body, acceptance: _acceptance, sentBackReason: _sentBack, accountModel: _model, ...listed } = todo as ListedTodo &
    Partial<Pick<Todo, "body" | "acceptance" | "sentBackReason" | "accountModel">>;
  return { ...row, todo: listed, placing: yieldPlacing(row.placing, row.needs) };
}

async function wholeYieldRows(
  todos: ListedTodo[],
  nameOf: (productId: string) => Promise<string>,
  given?: Record<string, TodoSessionSummary>,
): Promise<WholeYieldRow[]> {
  // The live sessions from the manager's map, and the chains and owed answers
  // for the whole list at once (AFK-721): each was a read per product or per
  // todo.
  const { due, held } = await restsOver();
  const [needs, placing, lives, chains, owes, verify] = await Promise.all([
    todoNeedsFor(todos),
    todoPlacingFor(todos),
    given ?? liveTodoSessionsFor(todos),
    waitChainsFor(todos, new Set(held.keys())),
    owesAnswersFor(todos),
    // Its Verify, as the board reads it (AFK-2011): a parked Do whose Verify reads its change is at work.
    todoVerifyFor(todos.filter((t) => t.waitOn?.kind === "verify")),
  ]);
  return await Promise.all(todos.map(async (todo) => {
    const live = lives[todo.ref] ?? null;
    const productName = await nameOf(todo.productId);
    const state = cardState(todo, live, verify[todo.ref] ?? null);
    const column = columnFor(todo, live, chains.get(todo.id) ?? null, owes.has(todo.id), due.has(todo.id), held.has(todo.id));
    // Its Do resumes by itself once a slot frees (AFK-4932), as the standing's `resumes` reads it.
    const resumes = !live && !held.has(todo.id) && (due.has(todo.id) || answersQueued(todo, false, owes.has(todo.id)));
    return {
      todo,
      product: productName ? { id: todo.productId, name: productName } : null,
      href: productName ? todoHref(todo.ref) : null,
      line:
        todo.onActivityAt === null
          ? null
          : {
              column,
              state,
              word: activityWord(state, column, live?.status ?? null, resumes),
            },
      live: live !== null,
      needs: needs[todo.ref]?.needs ?? [],
      placing: placing[todo.ref] ?? NO_PLACING,
    };
  }));
}
