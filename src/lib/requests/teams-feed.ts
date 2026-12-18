import type { ListedTodo } from "../domain/todos";
import type { RequestEvents, RequestSignal } from "../domain/requests";
import { needsForTodos } from "../store/bound/needs";
import { lastConversations, openRequestsOfClient, requestEvents, teamsByIds } from "../store/bound/teams";
import type { StoredRequest } from "../store/requests";
import { signalOf } from "./signal";
import { teamsLines } from "../team-wait-words";

/**
 * The teams work waits on, each with where its open requests stand
 * (AFK-14299): what the briefing's teams line says and `read_teams` lists.
 * At a product, the teams whose open requests that product's open work
 * needs; at a client, every team of the client with an open request.
 */
export interface TeamWait {
  id: string;
  name: string;
  holder: { id: string | null; name: string } | null;
  /** Its open requests in scope, oldest first, each with where it stands, its raises and answers, and the stored request beside it. */
  requests: { signal: RequestSignal; stored: StoredRequest; events: RequestEvents; waiting: ListedTodo[] }[];
  /** Its last conversation, where it has had one: "last heard from". */
  lastHeard: { at: string; how: string; title: string | null } | null;
  nextConversationAt: string | null;
}

/**
 * The teams waited on at a product of a client, or at the client, by name.
 * The client's open requests are read through the partial index on open
 * holds, then their waiting work, raises and answers, teams and last
 * conversations: five statements however many, and none past the first
 * where no request is open.
 */
export async function teamsWaitedOn(scope: { productId: string; clientId: string } | { clientId: string }, now: Date = new Date()): Promise<TeamWait[]> {
  const ofClient = await openRequestsOfClient(scope.clientId);
  if (ofClient.length === 0) return [];
  const edges = await needsForTodos(ofClient.map((r) => r.id));
  const waitingOn = (r: StoredRequest) => (edges.get(r.id)?.neededBy ?? []).filter((w) => w.state === "open");
  const inScope = "productId" in scope ? ofClient.filter((r) => waitingOn(r).some((w) => w.productId === scope.productId)) : ofClient;
  if (inScope.length === 0) return [];
  const teamIds = [...new Set(inScope.map((r) => r.request.teamId))];
  const [events, teams, last] = await Promise.all([requestEvents(inScope.map((r) => r.id)), teamsByIds(teamIds), lastConversations(teamIds)]);
  return teams.map((t) => {
    const holder = t.holder ? { id: t.holder.id, name: t.holder.name } : null;
    const heard = last.get(t.id);
    return {
      id: t.id,
      name: t.name,
      holder,
      requests: inScope
        .filter((r) => r.request.teamId === t.id)
        .map((r) => {
          const own = events.get(r.id) ?? { raises: [], answers: [] };
          return { signal: signalOf(r, own, { name: t.name, holder }, now), stored: r, events: own, waiting: waitingOn(r) };
        }),
      lastHeard: heard ? { at: heard.at, how: heard.how, title: heard.title } : null,
      nextConversationAt: t.nextConversationAt,
    };
  });
}

/** The briefing's teams lines at a product or a client (AFK-14299), as `teamsLines` words them. */
export async function teamsBriefing(scope: { productId: string; clientId: string } | { clientId: string }, now: Date = new Date()): Promise<string[]> {
  const teams = await teamsWaitedOn(scope, now);
  return teamsLines("productId" in scope ? "product" : "client", teams.map((t) => ({ name: t.name, requests: t.requests.map((r) => r.signal), lastHeardAt: t.lastHeard?.at ?? null })), now);
}
