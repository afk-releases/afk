import { format } from "date-fns/format";
import type { InboxItem } from "../domain/activity";
import type { Product } from "../domain/products";
import { listClients } from "../store/bound/clients";
import { needsForTodos } from "../store/bound/needs";
import { lastConversations, openAsksNamingTeams, openRequests, requestEvents, teamIssues, teamPauses, teamStalls, teamsByIds } from "../store/bound/teams";
import { listedTodosByIds } from "../store/bound/products";
import type { ListedTodo } from "../domain/todos";
import type { StoredRequest } from "../store/requests";
import type { StoredTeam } from "../store/teams";
import { daysSince, requestStallWords, stallOf, teamStallWords } from "../requests/position";
import type { RequestEvents } from "../domain/requests";
import type { StoredStall, StoredTeamIssue, StoredTeamPause } from "../domain/teams";
import { teamFigures, toolName, trackerLines, type TrackerLine } from "../requests/team-figures";
import { fresh, type InboxReader } from "./shared";

/**
 * Each team's Inbox item (AFK-14296, part C of AFK-14150's plan): one item
 * a team with an open request, an open linked issue on a product it runs
 * (AFK-14305) or an open Ask naming it (AFK-14303), its client's own, keyed
 * by the team. It is dated by the newest of its open requests, linked
 * issues and Asks, its stall lines and the
 * lines its tracker puts (a linked issue with no reply since afk's one
 * follow-up, a paused agreement), so only those mark it unread and push it
 * again; a raise, an answer, an edit, a reply or a resume leaves it as it
 * was. It lists at its client and at each of the client's products whose
 * list holds one of its open requests, linked issues or Asks, or whose open work
 * needs one (`places`). It leaves the Inbox once nothing is open, and its
 * History row is the one it arrived with.
 */
async function teamItems(products: Product[]): Promise<InboxItem[]> {
  const [open, issues, pauses, naming] = await Promise.all([openRequests(), teamIssues(null), teamPauses(null), openAsksNamingTeams()]);
  if (open.length + issues.length + naming.length === 0) return [];
  const asks = await listedTodosByIds(naming.map((a) => a.id));
  const byTeam = new Map<string, Asked>();
  const of = (teamId: string) => byTeam.get(teamId) ?? byTeam.set(teamId, { requests: [], issues: [], asks: [], pauses: [] }).get(teamId)!;
  for (const r of open) of(r.request.teamId).requests.push(r);
  for (const i of issues) of(i.teamId).issues.push(i);
  for (const a of naming) if (asks.has(a.id)) of(a.teamId).asks.push(asks.get(a.id)!);
  for (const p of pauses) byTeam.get(p.teamId)?.pauses.push(p);
  const ids = [...byTeam.keys()];
  const [teams, edges, last, stalls, events, clientRows] = await Promise.all([
    teamsByIds(ids),
    needsForTodos([...open.map((r) => r.id), ...issues.map((i) => i.id), ...naming.map((a) => a.id)]),
    lastConversations(ids),
    teamStalls(ids),
    requestEvents(open.map((r) => r.id)),
    listClients(),
  ]);
  const clients = new Map(clientRows.map((c) => [c.id, c.name]));
  const now = new Date();
  return teams.flatMap((team) => {
    if (!clients.has(team.clientId)) return [];
    const asked = byTeam.get(team.id)!;
    const waiting = new Map<string, string>();
    for (const r of [...asked.requests, ...asked.issues, ...asked.asks]) for (const w of edges.get(r.id)?.neededBy ?? []) if (w.state === "open") waiting.set(w.id, w.productId);
    const workOf = (id: string) => (edges.get(id)?.neededBy ?? []).filter((w) => w.state === "open").map((w) => w.id);
    const facts = { ...asked, waiting, workOf, last: last.get(team.id) ?? null, stalls: stalls.get(team.id) ?? [], events, now };
    return [teamItem(team, clients.get(team.clientId)!, products.filter((p) => p.clientId === team.clientId), facts)];
  });
}

/** What a team has been asked: its open requests, its open linked issues, the open Asks naming it (AFK-14303), and the agreements it paused. */
type Asked = { requests: StoredRequest[]; issues: StoredTeamIssue[]; asks: ListedTodo[]; pauses: StoredTeamPause[] };

type Facts = Asked & {
  /** The open work waiting on the team's requests, linked issues and Asks, each with its product. */
  waiting: Map<string, string>;
  /** The open work one request or linked issue is needed by, by id. */
  workOf: (id: string) => string[];
  last: { at: string; title: string | null } | null;
  stalls: StoredStall[];
  events: Map<string, RequestEvents>;
  now: Date;
};

/** What moved the item last, and when: a new request, a new linked issue, a new Ask, a stall line or a line its tracker put. */
type Newest = { at: string; news: string };

function newestOf(team: StoredTeam, f: Facts): Newest {
  const newestRequest = f.requests.reduce((a, r) => (r.createdAt > a ? r.createdAt : a), "");
  const newestIssue = f.issues.reduce<StoredTeamIssue | null>((a, i) => (!a || i.createdAt > a.createdAt ? i : a), null);
  const newestAsk = f.asks.reduce((a, t) => (t.createdAt > a ? t.createdAt : a), "");
  const newestStall = f.stalls.reduce<StoredStall | null>((a, s) => (!a || s.since > a.since || (s.since === a.since && firstSaid(s, a)) ? s : a), null);
  // A No reply line dates the item from its stamp even once a reply takes the line away, so a reply never moves it; a resume does take the pause's date away.
  const stamps: TrackerLine[] = [...f.issues.flatMap((i) => (i.issue.ownerToldAt ? [{ key: `no_reply:${i.id}`, since: i.issue.ownerToldAt, issueId: i.id }] : [])), ...trackerLines([], f.pauses, f.now)];
  const newestLine = stamps.reduce<TrackerLine | null>((a, l) => (!a || l.since > a.since ? l : a), null);
  const candidates: Newest[] = [
    { at: newestRequest, news: "a new request" },
    ...(newestIssue ? [{ at: newestIssue.createdAt, news: `a new issue in their ${toolName(newestIssue.issue.tool)}` }] : []),
    { at: newestAsk, news: "a new Ask" },
    ...(newestStall ? [{ at: newestStall.since, news: lowerFirst(newsOf(newestStall, team, f)) }] : []),
    ...(newestLine ? [{ at: newestLine.since, news: lineNews(newestLine, f) }] : []),
  ];
  // The latest wins; at a tie, the first named (a request before a line, as before).
  return candidates.reduce((a, c) => (c.at > a.at ? c : a));
}

function teamItem(team: StoredTeam, clientName: string, under: Product[], f: Facts): InboxItem {
  const newest = newestOf(team, f);
  const n = teamFigures([...f.requests, ...f.issues], f.workOf).open;
  // The Asks naming the team are counted apart from its requests, but wait and age beside them (AFK-14303).
  const figures = teamFigures([...f.requests, ...f.issues, ...f.asks], f.workOf);
  const oldestAt = figures.oldestAt!;
  const places = [...new Set([...f.requests.map((r) => r.productId), ...f.issues.map((i) => i.productId), ...f.asks.map((a) => a.productId), ...f.waiting.values()])].filter((id) => under.some((p) => p.id === id));
  return {
    ...fresh(),
    key: `team:${team.id}`,
    kind: "team",
    ref: null,
    title: team.name,
    product: null,
    client: { id: team.clientId, name: clientName },
    from: { lead: team.name, trail: null },
    subject: heldWords(n, f.asks.length),
    snippet: snippetOf(figures.waiting, oldestAt, f.last, f.now),
    at: newest.at,
    team: {
      id: team.id,
      holder: team.holder,
      places,
      under: under.map((p) => p.id),
      requests: n,
      asks: f.asks.length,
      waiting: figures.waiting,
      oldestAt,
      lastMet: f.last ? { at: f.last.at, title: f.last.title } : null,
      news: newest.news,
    },
  };
}


/** A line the tracker put, for the push its arrival sends: "PAY-1482 had no reply since afk followed up", or "paused afk". */
function lineNews(line: TrackerLine, f: Facts): string {
  const issue = line.issueId ? f.issues.find((i) => i.id === line.issueId) : undefined;
  return issue ? `${issue.issue.key} had no reply since afk followed up` : "paused afk";
}

/** "3 open requests · 1 Ask", the Asks counted apart (AFK-14303) and left out where none names the team, and the requests where only Asks do. */
export function heldWords(requests: number, asks: number): string {
  const said = requests > 0 ? [`${requests} open ${requests === 1 ? "request" : "requests"}`] : [];
  if (asks > 0) said.push(`${asks} ${asks === 1 ? "Ask" : "Asks"}`);
  return said.join(" · ");
}

/** "3 todos waiting · oldest 12 days · last conversation 4 Dec", or "· no conversation yet". */
function snippetOf(waiting: number, oldestAt: string, last: { at: string } | null, now: Date): string {
  const todos = `${waiting} ${waiting === 1 ? "todo" : "todos"} waiting`;
  const age = daysSince(oldestAt, now);
  const oldest = `oldest ${age} ${age === 1 ? "day" : "days"}`;
  return `${todos} · ${oldest} · ${last ? `last conversation ${format(new Date(last.at), "d MMM")}` : "no conversation yet"}`;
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
