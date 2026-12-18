import type { ListedTodo } from "../domain/todos";
import type { RequestEvents, RequestSignal } from "../domain/requests";
import { needsForTodos } from "../store/bound/needs";
import { lastConversations, openRequestsOfClient, requestEvents, teamIssues, teamsByIds } from "../store/bound/teams";
import type { StoredRequest } from "../store/requests";
import type { StoredTeamIssue } from "../domain/teams";
import { signalOf } from "./signal";
import { teamFigures } from "./team-figures";
import { teamsLines, type TeamLine } from "../team-wait-words";

/**
 * The teams work waits on, each with where its open requests stand
 * (AFK-14299) and its open linked issues, requests raised through its
 * tracker (AFK-14442): what the briefing's teams line says and `read_teams`
 * lists. At a product, the teams whose open requests or linked issues that
 * product's open work needs; at a client, every team of the client with
 * either open.
 */
export interface TeamWait {
  id: string;
  name: string;
  holder: { id: string | null; name: string } | null;
  /** Its open requests in scope, oldest first, each with where it stands, its raises and answers, and the stored request beside it. */
  requests: { signal: RequestSignal; stored: StoredRequest; events: RequestEvents; waiting: ListedTodo[] }[];
  /** Its open linked issues in scope, oldest first, each with the open work waiting on it. */
  issues: { stored: StoredTeamIssue; waiting: ListedTodo[] }[];
  /** Its last conversation, where it has had one: "last heard from". */
  lastHeard: { at: string; how: string; title: string | null } | null;
  nextConversationAt: string | null;
}

/**
 * The teams waited on at a product of a client, or at the client, by name.
 * The client's open requests and its teams' open linked issues are read
 * through the partial index on open holds, then the work waiting on them,
 * the requests' raises and answers, the teams and their last conversations:
 * six statements however many, and none past the first two where nothing
 * is open.
 */
export async function teamsWaitedOn(scope: { productId: string; clientId: string } | { clientId: string }, now: Date = new Date()): Promise<TeamWait[]> {
  const [ofClient, issuesOfClient] = await Promise.all([openRequestsOfClient(scope.clientId), teamIssues({ clientId: scope.clientId })]);
  if (ofClient.length === 0 && issuesOfClient.length === 0) return [];
  const edges = await needsForTodos([...ofClient.map((r) => r.id), ...issuesOfClient.map((i) => i.id)]);
  const waitingOn = (r: { id: string }) => (edges.get(r.id)?.neededBy ?? []).filter((w) => w.state === "open");
  const ours = (r: { id: string }) => !("productId" in scope) || waitingOn(r).some((w) => w.productId === scope.productId);
  const inScope = ofClient.filter(ours);
  const issues = issuesOfClient.filter(ours);
  if (inScope.length === 0 && issues.length === 0) return [];
  const teamIds = [...new Set([...inScope.map((r) => r.request.teamId), ...issues.map((i) => i.teamId)])];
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
      issues: issues.filter((i) => i.teamId === t.id).map((i) => ({ stored: i, waiting: waitingOn(i) })),
      lastHeard: heard ? { at: heard.at, how: heard.how, title: heard.title } : null,
      nextConversationAt: t.nextConversationAt,
    };
  });
}

/**
 * The briefing's teams lines at a product or a client (AFK-14299), as
 * `teamsLines` words them: each team's total read through `teamFigures`
 * over its open requests and linked issues, as the team's Inbox item reads
 * it, so the two agree (AFK-14442).
 */
export async function teamsBriefing(scope: { productId: string; clientId: string } | { clientId: string }, now: Date = new Date()): Promise<string[]> {
  const teams = await teamsWaitedOn(scope, now);
  return teamsLines("productId" in scope ? "product" : "client", teams.map(teamLine), now);
}

/** A team as its line reads it, its total from its figures. */
function teamLine(t: TeamWait): TeamLine {
  const open = [...t.requests, ...t.issues].map((r) => r.stored);
  const waiting = new Map([...t.requests, ...t.issues].map((r) => [r.stored.id, r.waiting.map((w) => w.id)] as const));
  return {
    name: t.name,
    open: teamFigures(open, (id) => waiting.get(id) ?? []).open,
    requests: t.requests.map((r) => r.signal),
    issuesFiledAt: t.issues.map((i) => i.stored.createdAt),
    lastHeardAt: t.lastHeard?.at ?? null,
  };
}
