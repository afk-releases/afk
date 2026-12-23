import { onHub } from "./hub";
import { BRIEF_ANSWERED_DAYS, BRIEF_ANSWERED_MAX, TEAM_CONVERSATIONS_SHOWN, type BriefAsk, type BriefIssue, type BriefRequest, type BriefUnread, type BriefWork, type StoredTeamIssue, type StoredTeamPause, type TeamBrief } from "./domain/teams";
import { tickCount } from "./domain/ask-ticks";
import type { ConversationHow, RequestEvents } from "./domain/requests";
import type { Actor } from "./domain/jobs";
import { holderKey } from "./domain/team-holder";
import type { ListedTodo } from "./domain/todos";
import { guestAt, may, seesProduct, type Sight } from "./sight";
import { liveReaders, teamFor, wholeTeam } from "./teams";
import type { StoredRequest } from "./store/requests";
import type { StoredTeam } from "./store/teams";
import { requestStallWords, stallOf, teamStallWords } from "./requests/position";
import { toolName, trackerLines } from "./requests/team-figures";
import { silenceOf } from "./asked";
import { noReplyLine, pausedLine } from "./upstream/issue-words";
import { format } from "date-fns/format";
import { closedFor, eventsFor, mergedFor, tidyHolds } from "./requests/tidy-cut";

/**
 * The team's Inbox item's pane (AFK-14296, part C of AFK-14150's plan): the
 * brief that is always current. Read whole once for every reader
 * (`briefPayload`) and cut for each (`briefCut`): what each request
 * unblocks shows by ref where the reader opens it, by title and product as
 * plain words to the team's holder, and to its people who hold Guest
 * (AFK-14304), within the Security lead's three bounds
 * (AFK-14302), and as a count to everyone else; and where the client keeps
 * its products apart, requests on products the reader can't open are
 * counted, not drawn. Its open linked issues, requests raised through the
 * team's tracker (AFK-14305), are drawn where the reader opens the unmanaged
 * product each is on, and counted otherwise, their waiting work cut as a
 * request's is, each with its
 * No reply line where afk's one follow-up drew none, and a Working agreement
 * the team paused is one of the team's own lines.
 * The open Asks naming the team (AFK-14303) are cut as requests are.
 */

/** A waiting work as the whole brief keeps it, before a reader's cut. */
type WholeWork = { id: string; ref: string; title: string; productId: string; productName: string };

/**
 * A request as the whole brief keeps it: as everyone who reads everything
 * sees it, with its product and its waiting work whole for the cut. A Mac's
 * one person, whom no cut reads for, is sent it so.
 */
type WholeRequest = BriefRequest & { productId: string; waiting: WholeWork[] };

/** A linked issue as the whole brief keeps it, its product and waiting work whole for the cut. */
type WholeIssue = BriefIssue & { productId: string; waiting: WholeWork[] };

/** An Ask naming the team as the whole brief keeps it, with its product and its waiting work whole for the cut. */
type WholeAsk = BriefAsk & { productId: string; waiting: WholeWork[] };

/** The brief before a reader's cut: as a reader of everything sees it, with what the cut reads beside it. */
export type WholeBrief = Omit<TeamBrief, "requests" | "answered" | "issues" | "asks"> & { apart: boolean; requests: WholeRequest[]; answered: WholeRequest[]; issues: WholeIssue[]; asks: WholeAsk[]; under: string[]; members: string[] };

type ClientOf = { id: string; slug: string; name: string; productsApart: boolean };

/** The brief of one team, whole. */
export async function briefPayload(team: StoredTeam, client: ClientOf, now: Date = new Date()): Promise<WholeBrief> {
  const { openRequestsOfTeam, closedRequestsOfTeamSince, requestEvents, lastConversations, teamStalls, openAsksOfTeam, unreadConversations } = await import("./store/bound/teams");
  const since = new Date(now.getTime() - BRIEF_ANSWERED_DAYS * 86_400_000).toISOString();
  const { teamIssues, teamPauses } = await import("./store/bound/teams");
  const [open, closed, last, stalls, issues, pauses, naming, unread] = await Promise.all([
    openRequestsOfTeam(team.id),
    closedRequestsOfTeamSince(team.id, since, BRIEF_ANSWERED_MAX),
    lastConversations([team.id]),
    teamStalls([team.id]),
    teamIssues([team.id]),
    teamPauses([team.id]),
    openAsksOfTeam(team.id),
    unreadConversations(team.id, TEAM_CONVERSATIONS_SHOWN).then(readingOf),
  ]);
  const all = [...open, ...closed];
  const { needsForTodos } = await import("./store/bound/needs");
  const { listProductNames, listedTodosByIds } = await import("./store/bound/products");
  const askIds = naming.map((a) => a.id);
  const [events, edges, names, trackers, asks, members, named] = await Promise.all([
    requestEvents(all.map((r) => r.id)),
    needsForTodos([...all.map((r) => r.id), ...issues.map((i) => i.id), ...askIds]),
    listProductNames(),
    trackersOf(all),
    listedTodosByIds(askIds),
    guestMembers(team),
    namedHolder(team.id),
  ]);
  const nameOf = new Map(names.map((p) => [p.id, p.name]));
  const lastMet = last.get(team.id) ?? null;
  const lines = new Map((stalls.get(team.id) ?? []).map((s) => [s.key, s] as const));
  const waitingOf = (r: { id: string }): ListedTodo[] => (edges.get(r.id)?.neededBy ?? []).filter((w) => w.state === "open");
  const whole = (r: StoredRequest, stall: string | null) => wholeRequest(r, { events: events.get(r.id)!, waiting: waitingOf(r), nameOf, stall, trackers });
  const requests = await Promise.all(
    open.map(async (r) => ({ ...(await whole(r, requestLine(r, events.get(r.id)!, lines, now))), neededBy: await neededByOf(r, waitingOf(r)) })),
  );
  // A tidy's order, while it holds for the team's next conversation (AFK-14298).
  const ranks = new Map(open.flatMap((r) => (r.request.tidy && tidyHolds(r.request.tidy.for, team.nextConversationAt, now) ? [[r.id, r.request.tidy.rank] as const] : [])));
  return {
    client: { id: client.id, slug: client.slug, name: client.name },
    apart: client.productsApart,
    team: wholeTeam(team),
    lastMet: lastMet ? { at: lastMet.at, how: lastMet.how, title: lastMet.title } : null,
    named,
    stalls: [...lines.keys()].flatMap((key) => {
      const { kind } = stallOf(key);
      if (kind !== "quiet" && kind !== "kickoff") return [];
      return [{ key, words: teamStallWords(kind, { name: team.name, lastConversationAt: lastMet?.at ?? null, waiting: open.length }, now) }];
    }).concat(pausedLines(pauses)),
    requests: requests.sort(tidiedFirst(ranks)),
    order: ranks.size > 0 ? { for: team.nextConversationAt!, later: ranks.size < requests.length } : null,
    // Oldest first, as filed: a linked issue reads no Needed by, which would read Plan's schedule for each work waiting on it.
    issues: issues.map((i) => wholeIssue(i, waitingOf(i), nameOf, now)),
    asks: (await Promise.all(askIds.flatMap((id) => (asks.has(id) ? [wholeAsk(asks.get(id)!, waitingOf(asks.get(id)!), nameOf)] : [])))).sort(soonestFirst),
    answered: await Promise.all(closed.filter((r) => r.request.closed?.how === "answered" || r.request.closed?.how === "no").map((r) => whole(r, null))),
    unread,
    hiddenRequests: 0,
    presses: true,
    answersTyped: false,
    holds: false,
    admin: true,
    steers: true,
    steersUnder: true,
    under: names.filter((p) => p.clientId === client.id).map((p) => p.id),
    members,
  };
}

/** The filings afk hasn't read, as one reader is sent them: its holder's and its steerers' to read again, so one of its people who holds Guest gets none (AFK-14460). */
const unreadFor = (unread: BriefUnread[], onlyMember: boolean): BriefUnread[] => (onlyMember ? [] : unread);

/** Each filed conversation not read yet as the item lists it (AFK-14460): `reading` while its reader is live, else `not_read`, as the record reads it (`readStates`). */
async function readingOf(rows: { id: string; at: string; how: ConversationHow; title: string | null; readerSessionId: string | null }[]): Promise<BriefUnread[]> {
  const live = await liveReaders(rows.map((r) => r.readerSessionId));
  return rows.map(({ readerSessionId, ...r }) => ({ ...r, read: readerSessionId && live.has(readerSessionId) ? "reading" : "not_read" }));
}

/** The holder an Admin named before their first sign-in (AFK-14304), by `holderKey`'s id, or null. */
async function namedHolder(teamId: string): Promise<Actor | null> {
  const { pendingGuestsOfTeams } = await import("./store/bound/roles");
  const named = (await pendingGuestsOfTeams([teamId])).find((e) => e.asHolder);
  return named ? { id: holderKey({ pendingId: named.id }), name: named.name } : null;
}

/** The team's people who hold Guest at its client, but its holder (AFK-14304): they read its item and record answers typed in afk. */
async function guestMembers(team: StoredTeam): Promise<string[]> {
  // Guests are a hub's alone: a Mac's one person holds every role.
  if (!onHub()) return [];
  const { keptRoleWorld, teamGuests } = await import("./roles");
  return teamGuests(await keptRoleWorld(), team).filter((id) => id !== team.holder?.id);
}

/** A request's stall line, where the daily check put one on it, in words. */
function requestLine(r: StoredRequest, events: RequestEvents, lines: Map<string, unknown>, now: Date): string | null {
  for (const kind of ["not_raised", "unanswered"] as const) {
    if (lines.has(`${kind}:${r.id}`)) return requestStallWords(kind, { id: r.id, createdAt: r.createdAt, events }, now);
  }
  return null;
}

async function neededByOf(r: StoredRequest, waiting: ListedTodo[]): Promise<BriefRequest["neededBy"]> {
  const { neededBy } = await import("./requests/view");
  return neededBy(r.id, r.productId, r.request.neededBy, waiting);
}


/** A linked issue whole: where it is, what the tracker last said of it, its No reply line, and the work waiting on it. */
function wholeIssue(i: StoredTeamIssue, waiting: ListedTodo[], nameOf: Map<string, string>, now: Date): WholeIssue {
  const quiet = trackerLines([i], [], now).length > 0 ? silenceOf(i.createdAt, i.issue, i.lastTeamReplyAt, now) : null;
  return {
    id: i.id,
    ref: i.ref,
    opens: true,
    title: i.title,
    key: i.issue.key,
    tool: toolName(i.issue.tool),
    url: i.issue.restricted ? null : i.issue.url,
    restricted: i.issue.restricted,
    raw: i.issue.raw ?? null,
    filedAt: i.createdAt,
    lastReplyAt: i.lastTeamReplyAt,
    gone: i.issue.gone?.why ?? null,
    silence: quiet ? noReplyLine(quiet.days) : null,
    unblocks: waiting.map((w) => ({ ref: w.ref, title: w.title, product: nameOf.get(w.productId) ?? "" })),
    hidden: 0,
    productId: i.productId,
    waiting: waiting.map((w) => ({ id: w.id, ref: w.ref, title: w.title, productId: w.productId, productName: nameOf.get(w.productId) ?? "" })),
  };
}

/** The team's own line for each Working agreement it paused, from what the read already holds. */
function pausedLines(pauses: StoredTeamPause[]): { key: string; words: string }[] {
  return pauses.map((p) => ({ key: `paused:${p.productId}`, words: pausedLine({ productName: p.productName, day: format(new Date(p.pausedAt), "d MMM") }) }));
}

async function wholeRequest(r: StoredRequest, { events, waiting, nameOf, stall, trackers }: { events: RequestEvents; waiting: ListedTodo[]; nameOf: Map<string, string>; stall: string | null; trackers: Trackers }): Promise<WholeRequest> {
  return {
    id: r.id,
    ref: r.ref,
    title: r.title,
    productId: r.productId,
    kind: r.request.kind,
    need: r.request.need,
    known: r.request.known,
    events,
    stall,
    neededBy: null,
    opens: true,
    unblocks: waiting.map((w) => ({ ref: w.ref, title: w.title, product: nameOf.get(w.productId) ?? "" })),
    hidden: 0,
    waiting: waiting.map((w) => ({ id: w.id, ref: w.ref, title: w.title, productId: w.productId, productName: nameOf.get(w.productId) ?? "" })),
    tracker: (r.request.linkedTodoId && trackers.get(r.request.linkedTodoId)) || null,
    state: r.state,
    closed: r.request.closed,
    ...(r.request.mergedFrom?.length ? { merged: { named: r.request.mergedFrom.map((m) => ({ ref: m.ref, productId: m.productId, productName: nameOf.get(m.productId) ?? "" })), hidden: 0 } } : {}),
  };
}

/** An open Ask naming the team, whole: its steps' ticks, when it is needed, and the work waiting on it. */
async function wholeAsk(t: ListedTodo, waiting: ListedTodo[], nameOf: Map<string, string>): Promise<WholeAsk> {
  const { neededBy } = await import("./requests/view");
  return {
    id: t.id,
    ref: t.ref,
    opens: true,
    title: t.title,
    productId: t.productId,
    ticked: tickCount(t),
    neededBy: await neededBy(t.id, t.productId, null, waiting),
    unblocks: waiting.map((w) => ({ ref: w.ref, title: w.title, product: nameOf.get(w.productId) ?? "" })),
    hidden: 0,
    waiting: waiting.map((w) => ({ id: w.id, ref: w.ref, title: w.title, productId: w.productId, productName: nameOf.get(w.productId) ?? "" })),
  };
}

/** Each linked todo's issue, by its id: the tracker a request raised there names. */
type Trackers = Map<string, { key: string; tool: string }>;

/** The issues behind the requests raised in a tracker, every linked todo read in one statement. */
async function trackersOf(requests: StoredRequest[]): Promise<Trackers> {
  const ids = requests.flatMap((r) => (r.request.linkedTodoId ? [r.request.linkedTodoId] : []));
  if (ids.length === 0) return new Map();
  const { todosByIds } = await import("./store/bound/products");
  const out: Trackers = new Map();
  for (const [id, todo] of await todosByIds(ids)) if (todo.issue) out.set(id, { key: todo.issue.key, tool: todo.issue.tool });
  return out;
}

/** In a tidy's order where it holds, then the rest needed soonest first (AFK-14298). */
function tidiedFirst(ranks: Map<string, number>): (a: WholeRequest, b: WholeRequest) => number {
  return (a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity) || soonestFirst(a, b);
}

/** Needed now first, then by date, then those with no date, each tie by when it was filed (its ref). */
function soonestFirst(a: Pick<WholeRequest, "neededBy" | "ref">, b: Pick<WholeRequest, "neededBy" | "ref">): number {
  const rank = (r: Pick<WholeRequest, "neededBy">) => (!r.neededBy ? "2" : "now" in r.neededBy ? "0" : `1${r.neededBy.date}`);
  return rank(a).localeCompare(rank(b)) || a.ref.localeCompare(b.ref, undefined, { numeric: true });
}

/**
 * The brief cut for one reader: the team as `teamFor` shows it, whether
 * they may press (the holder, or the client's Admins while nobody holds it,
 * since only those see presses on the item), and each request's waiting
 * work as their sight and holding allow.
 */
export function briefCut(body: WholeBrief, sight: Sight, personId: string | null): TeamBrief {
  const at = { kind: "client" as const, id: body.client.id };
  const holds = body.team.holder !== null && body.team.holder.id === personId;
  // One of the team's people who holds Guest (AFK-14304): reads it as the holder does, and records answers typed in afk.
  const member = !!personId && body.members.includes(personId);
  const onlyMember = member && !holds;
  const admin = may(sight, "admin", at);
  const shown = (r: { productId: string }) => !body.apart || seesProduct(sight, r.productId);
  // An Ask naming the team is no Guest's own item (AFK-14304, the Security standard's *Scopes*): one who reads here as a Guest has those they can't open counted.
  const asGuest = guestAt(sight).includes(body.client.id);
  const askShown = (a: { productId: string }) => shown(a) && (!asGuest || seesProduct(sight, a.productId));
  const cut = <R extends WholeRequest | WholeIssue | WholeAsk>(r: R): Omit<R, "productId" | "waiting"> => {
    const { productId, waiting, unblocks: _whole, hidden: _none, ...rest } = r;
    const unblocks: BriefWork[] = [];
    let hidden = 0;
    for (const w of waiting) {
      if (seesProduct(sight, w.productId)) unblocks.push({ ref: w.ref, title: w.title, product: w.productName });
      // The holder reads its title and product as plain words, on the team's own client and never where it keeps its products apart (AFK-14302).
      else if ((holds || member) && !body.apart) unblocks.push({ ref: null, title: w.title, product: w.productName });
      else hidden++;
    }
    // `rest` lacks only what is set back here, which TypeScript can't follow through the spread.
    return { ...rest, opens: seesProduct(sight, productId), unblocks, hidden } as unknown as Omit<R, "productId" | "waiting">;
  };
  // What a tidy wrote on a request, cut as the waiting work is (AFK-14298).
  // One of its people who holds Guest reads what a tidy wrote as its holder does, as the waiting work above (AFK-14304).
  const reader = { sight, holds: holds || member, apart: body.apart };
  const tidyCut = (r: BriefRequest): BriefRequest => ({ ...r, closed: closedFor(r.closed), events: eventsFor(r.events, reader), ...(r.merged ? { merged: mergedFor(r.merged, reader) } : {}) });
  const { apart, requests: _requests, answered: _answered, issues: _issues, asks: _asks, under, members: _members, ...rest } = body;
  return {
    ...rest,
    team: teamFor(body.team, sight, apart),
    requests: body.requests.filter(shown).map(cut).map(tidyCut),
    // A linked issue is its unmanaged product's, its key, state and replies with it: a reader who can't open that product has it counted (AFK-14305).
    issues: body.issues.filter((i) => seesProduct(sight, i.productId)).map(cut),
    asks: body.asks.filter(askShown).map(cut),
    answered: body.answered.filter(shown).map(cut).map(tidyCut),
    hiddenRequests: body.requests.filter((r) => !shown(r)).length + body.issues.filter((i) => !seesProduct(sight, i.productId)).length + body.asks.filter((a) => !askShown(a)).length,
    presses: holds || (body.team.holder === null && admin),
    answersTyped: onlyMember,
    unread: unreadFor(body.unread, onlyMember),
    holds,
    admin,
    steers: may(sight, "steer", at),
    steersUnder: may(sight, "steer", at) || under.some((id) => may(sight, "steer", { kind: "product", id })),
  };
}
