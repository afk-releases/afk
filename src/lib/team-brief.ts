import { BRIEF_ANSWERED_DAYS, BRIEF_ANSWERED_MAX, type BriefRequest, type BriefWork, type TeamBrief } from "./domain/teams";
import type { RequestEvents } from "./domain/requests";
import type { ListedTodo } from "./domain/todos";
import { may, seesProduct, type Sight } from "./sight";
import { teamFor, wholeTeam } from "./teams";
import type { StoredRequest } from "./store/requests";
import type { StoredTeam } from "./store/teams";
import { requestStallWords, stallOf, teamStallWords } from "./requests/position";

/**
 * The team's Inbox item's pane (AFK-14296, part C of AFK-14150's plan): the
 * brief that is always current. Read whole once for every reader
 * (`briefPayload`) and cut for each (`briefCut`): what each request
 * unblocks shows by ref where the reader opens it, by title and product as
 * plain words to the team's holder within the Security lead's three bounds
 * (AFK-14302), and as a count to everyone else; and where the client keeps
 * its products apart, requests on products the reader can't open are
 * counted, not drawn.
 */

/** A waiting work as the whole brief keeps it, before a reader's cut. */
type WholeWork = { id: string; ref: string; title: string; productId: string; productName: string };

/**
 * A request as the whole brief keeps it: as everyone who reads everything
 * sees it, with its product and its waiting work whole for the cut. A Mac's
 * one person, whom no cut reads for, is sent it so.
 */
type WholeRequest = BriefRequest & { productId: string; waiting: WholeWork[] };

/** The brief before a reader's cut: as a reader of everything sees it, with what the cut reads beside it. */
export type WholeBrief = Omit<TeamBrief, "requests" | "answered"> & { apart: boolean; requests: WholeRequest[]; answered: WholeRequest[]; under: string[] };

type ClientOf = { id: string; slug: string; name: string; productsApart: boolean };

/** The brief of one team, whole. */
export async function briefPayload(team: StoredTeam, client: ClientOf, now: Date = new Date()): Promise<WholeBrief> {
  const { openRequestsOfTeam, closedRequestsOfTeamSince, requestEvents, lastConversations, teamStalls } = await import("./store/bound/teams");
  const since = new Date(now.getTime() - BRIEF_ANSWERED_DAYS * 86_400_000).toISOString();
  const [open, closed, last, stalls] = await Promise.all([
    openRequestsOfTeam(team.id),
    closedRequestsOfTeamSince(team.id, since, BRIEF_ANSWERED_MAX),
    lastConversations([team.id]),
    teamStalls([team.id]),
  ]);
  const all = [...open, ...closed];
  const { needsForTodos } = await import("./store/bound/needs");
  const { listProductNames } = await import("./store/bound/products");
  const [events, edges, names, trackers] = await Promise.all([requestEvents(all.map((r) => r.id)), needsForTodos(all.map((r) => r.id)), listProductNames(), trackersOf(all)]);
  const nameOf = new Map(names.map((p) => [p.id, p.name]));
  const lastMet = last.get(team.id) ?? null;
  const lines = new Map((stalls.get(team.id) ?? []).map((s) => [s.key, s] as const));
  const waitingOf = (r: StoredRequest): ListedTodo[] => (edges.get(r.id)?.neededBy ?? []).filter((w) => w.state === "open");
  const whole = (r: StoredRequest, stall: string | null) => wholeRequest(r, { events: events.get(r.id)!, waiting: waitingOf(r), nameOf, stall, trackers });
  const requests = await Promise.all(
    open.map(async (r) => ({ ...(await whole(r, requestLine(r, events.get(r.id)!, lines, now))), neededBy: await neededByOf(r, waitingOf(r)) })),
  );
  return {
    client: { id: client.id, slug: client.slug, name: client.name },
    apart: client.productsApart,
    team: wholeTeam(team),
    lastMet: lastMet ? { at: lastMet.at, how: lastMet.how, title: lastMet.title } : null,
    stalls: [...lines.keys()].flatMap((key) => {
      const { kind } = stallOf(key);
      if (kind !== "quiet" && kind !== "kickoff") return [];
      return [{ key, words: teamStallWords(kind, { name: team.name, lastConversationAt: lastMet?.at ?? null, waiting: open.length }, now) }];
    }),
    requests: requests.sort(soonestFirst),
    answered: await Promise.all(closed.filter((r) => r.request.closed?.how === "answered" || r.request.closed?.how === "no").map((r) => whole(r, null))),
    hiddenRequests: 0,
    presses: true,
    holds: false,
    admin: true,
    steers: true,
    steersUnder: true,
    under: names.filter((p) => p.clientId === client.id).map((p) => p.id),
  };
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

/** Needed now first, then by date, then those with no date, each tie by when it was filed (its ref). */
function soonestFirst(a: WholeRequest, b: WholeRequest): number {
  const rank = (r: WholeRequest) => (!r.neededBy ? "2" : "now" in r.neededBy ? "0" : `1${r.neededBy.date}`);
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
  const admin = may(sight, "admin", at);
  const shown = (r: WholeRequest) => !body.apart || seesProduct(sight, r.productId);
  const cut = (r: WholeRequest): BriefRequest => {
    const { productId, waiting, unblocks: _whole, hidden: _none, ...rest } = r;
    const unblocks: BriefWork[] = [];
    let hidden = 0;
    for (const w of waiting) {
      if (seesProduct(sight, w.productId)) unblocks.push({ ref: w.ref, title: w.title, product: w.productName });
      // The holder reads its title and product as plain words, on the team's own client and never where it keeps its products apart (AFK-14302).
      else if (holds && !body.apart) unblocks.push({ ref: null, title: w.title, product: w.productName });
      else hidden++;
    }
    return { ...rest, opens: seesProduct(sight, productId), unblocks, hidden };
  };
  const { apart, requests: _requests, answered: _answered, under, ...rest } = body;
  return {
    ...rest,
    team: teamFor(body.team, sight, apart),
    requests: body.requests.filter(shown).map(cut),
    answered: body.answered.filter(shown).map(cut),
    hiddenRequests: body.requests.filter((r) => !shown(r)).length,
    presses: holds || (body.team.holder === null && admin),
    holds,
    admin,
    steers: may(sight, "steer", at),
    steersUnder: may(sight, "steer", at) || under.some((id) => may(sight, "steer", { kind: "product", id })),
  };
}
