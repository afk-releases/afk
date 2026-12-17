import { format } from "date-fns/format";
import type { InboxItem } from "../domain/activity";
import type { Product } from "../domain/products";
import { listClients } from "../store/bound/clients";
import { needsForTodos } from "../store/bound/needs";
import { lastConversations, openRequests, requestEvents, teamStalls, teamsByIds } from "../store/bound/teams";
import type { StoredRequest } from "../store/requests";
import type { StoredTeam } from "../store/teams";
import { daysSince, requestStallWords, stallOf, teamStallWords } from "../requests/position";
import type { RequestEvents } from "../domain/requests";
import type { StoredStall } from "../domain/teams";
import { fresh, type InboxReader } from "./shared";

/**
 * Each team's Inbox item (AFK-14296, part C of AFK-14150's plan): one item
 * a team with an open request, its client's own, keyed by the team. It is
 * dated by its newest open request or its newest stall line, whichever came
 * later, so only those mark it unread and push it again; a raise, an answer
 * or an edit leaves it as it was. It lists at its client and at each of the
 * client's products whose list holds one of its open requests, or whose
 * open work needs one (`places`). It leaves the Inbox once nothing is open,
 * and its History row is the one it arrived with.
 */
async function teamItems(products: Product[]): Promise<InboxItem[]> {
  const open = await openRequests();
  if (open.length === 0) return [];
  const byTeam = new Map<string, StoredRequest[]>();
  for (const r of open) (byTeam.get(r.request.teamId) ?? byTeam.set(r.request.teamId, []).get(r.request.teamId)!).push(r);
  const ids = [...byTeam.keys()];
  const [teams, edges, last, stalls, events, clientRows] = await Promise.all([
    teamsByIds(ids),
    needsForTodos(open.map((r) => r.id)),
    lastConversations(ids),
    teamStalls(ids),
    requestEvents(open.map((r) => r.id)),
    listClients(),
  ]);
  const clients = new Map(clientRows.map((c) => [c.id, c.name]));
  const now = new Date();
  return teams.flatMap((team) => {
    if (!clients.has(team.clientId)) return [];
    const requests = byTeam.get(team.id)!;
    const waiting = new Map<string, string>();
    for (const r of requests) for (const w of edges.get(r.id)?.neededBy ?? []) if (w.state === "open") waiting.set(w.id, w.productId);
    const facts = { requests, waiting, last: last.get(team.id) ?? null, stalls: stalls.get(team.id) ?? [], events, now };
    return [teamItem(team, clients.get(team.clientId)!, products.filter((p) => p.clientId === team.clientId), facts)];
  });
}

type Facts = {
  requests: StoredRequest[];
  /** The open work waiting on the team's requests, each with its product. */
  waiting: Map<string, string>;
  last: { at: string; title: string | null } | null;
  stalls: StoredStall[];
  events: Map<string, RequestEvents>;
  now: Date;
};

function teamItem(team: StoredTeam, clientName: string, under: Product[], f: Facts): InboxItem {
  const newestRequest = f.requests.reduce((a, r) => (r.createdAt > a ? r.createdAt : a), "");
  const newestStall = f.stalls.reduce<StoredStall | null>((a, s) => (!a || s.since > a.since || (s.since === a.since && firstSaid(s, a)) ? s : a), null);
  const stallNewer = newestStall !== null && newestStall.since > newestRequest;
  const oldestAt = f.requests.reduce((a, r) => (r.createdAt < a ? r.createdAt : a), f.requests[0].createdAt);
  const places = [...new Set([...f.requests.map((r) => r.productId), ...f.waiting.values()])].filter((id) => under.some((p) => p.id === id));
  const n = f.requests.length;
  return {
    ...fresh(),
    key: `team:${team.id}`,
    kind: "team",
    ref: null,
    title: team.name,
    product: null,
    client: { id: team.clientId, name: clientName },
    from: { lead: team.name, trail: null },
    subject: `${n} open ${n === 1 ? "request" : "requests"}`,
    snippet: snippetOf(f.waiting.size, oldestAt, f.last, f.now),
    at: stallNewer ? newestStall.since : newestRequest,
    team: {
      id: team.id,
      holder: team.holder,
      places,
      under: under.map((p) => p.id),
      requests: n,
      waiting: f.waiting.size,
      oldestAt,
      lastMet: f.last ? { at: f.last.at, title: f.last.title } : null,
      news: stallNewer ? lowerFirst(newsOf(newestStall, team, f)) : "a new request",
    },
  };
}

/** "3 todos waiting · oldest 12 days · last met 4 Dec", or "· never met". */
function snippetOf(waiting: number, oldestAt: string, last: { at: string } | null, now: Date): string {
  const todos = `${waiting} ${waiting === 1 ? "todo" : "todos"} waiting`;
  const age = daysSince(oldestAt, now);
  const oldest = `oldest ${age} ${age === 1 ? "day" : "days"}`;
  return `${todos} · ${oldest} · ${last ? `last met ${format(new Date(last.at), "d MMM")}` : "never met"}`;
}

/** Which of two lines put at once a push names: a request's over the team's, an unanswered one first. */
const SAID_FIRST = ["unanswered", "not_raised", "quiet", "kickoff"];
const firstSaid = (s: StoredStall, than: StoredStall): boolean => {
  const rank = (x: StoredStall) => SAID_FIRST.indexOf(stallOf(x.key).kind);
  return rank(s) < rank(than) || (rank(s) === rank(than) && s.key < than.key);
};

const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

/** A stall line's words, for the push its arrival sends. */
function newsOf(stall: StoredStall, team: StoredTeam, f: Facts): string {
  const { kind, requestId } = stallOf(stall.key);
  if (kind === "quiet" || kind === "kickoff") return teamStallWords(kind, { name: team.name, lastConversationAt: f.last?.at ?? null, waiting: f.requests.length }, f.now);
  const r = f.requests.find((x) => x.id === requestId);
  return r ? requestStallWords(kind, { id: r.id, createdAt: r.createdAt, events: f.events.get(r.id)! }, f.now) : "a request has stalled";
}

/** Each team's item (AFK-14296); its History row is the one it arrived with. */
export const teamReader: InboxReader = { open: (ctx) => teamItems(ctx.products), settled: null };
