import { z } from "zod";
import { HOW_WORDS, type ConversationHow, type RequestAnswer, type RequestEvents } from "../domain/requests";
import { standingAnswers } from "../requests/position";
import { answerHowWords } from "../requests/words";
import type { ListedTodo } from "../domain/todos";
import { listProductNames } from "../store/bound/products";
import { closedRequestsOfTeamSince, lastConversations, listTeams, requestEvents, teamConversations } from "../store/bound/teams";
import type { StoredRequest } from "../store/requests";
import { teamsWaitedOn, type TeamWait } from "../requests/teams-feed";
import { positionWords, signalOf, type RequestSignal } from "../requests/signal";
import { toolName } from "../requests/team-figures";
import { callerFor, readableProducts } from "../reach";
import { defTool, type HarnessTool } from "../harness-tool";

/** How far back a team's closed requests are listed beside its open ones: the reports' week, and the one before. */
const CLOSED_SINCE_MS = 14 * 86_400_000;
const CLOSED_SHOWN = 20;
const CONVERSATIONS_SHOWN = 10;

const ONLY_A_SESSION = "read_teams reads the teams of a session's client: only a session calls it";

/** What the answer names a product and work by, and whether the session reads a product. */
interface Reader {
  reads: (productId: string) => boolean;
  productName: (productId: string) => string;
  now: Date;
}

/**
 * `read_teams` (AFK-14299, part F of AFK-14150's plan): the teams of the
 * session's client that work waits on, each request with where it stands
 * and its dates, the team's conversations and the waiting work, for a
 * report's detail beside the briefing's teams line, with each open linked
 * issue in the team's tracker (AFK-14442). Waiting work, requests and
 * linked issues on a product the session doesn't read are counted, never named;
 * a conversation's notes, which can hold a transcript, are left out.
 */
export function readTeamsTool(sessionId?: string | null, ownProductId?: string): HarnessTool {
  return defTool(
    "read_teams",
    "The teams outside afk that your client's work waits on: for each team with an open request, who holds its relationship, when it was last heard from and its next conversation, then each request, open or closed in the last two weeks, with where it stands (not raised, raised and when, answered and when, or the team's no), its raises and answers with their dates and how they came, and the open work waiting on it; then each open linked issue afk filed in the team's tracker, a request raised there, with its key, the tracker, its state there and when it last moved where afk has read them, when it was filed and last replied to, and the open work waiting on it; and the team's recent conversations, with what each gave. With `team` it reads that team alone, whether or not a request is open. Work, requests and issues on a product your reach doesn't cover are counted, never named. It writes nothing.",
    { team: z.string().min(1).max(200).optional().describe("A team's name, as the client's Teams page names it, to read that team alone") },
    async ({ team }) => {
      if (!sessionId) throw new Error(ONLY_A_SESSION);
      const caller = await callerFor(sessionId, ownProductId);
      if (caller.kind !== "session") throw new Error(ONLY_A_SESSION);
      const readable = readableProducts(caller);
      const names = new Map((await listProductNames()).map((p) => [p.id, p.name]));
      const reader: Reader = { reads: (id) => !readable || readable.includes(id), productName: (id) => names.get(id) ?? "", now: new Date() };
      const teams = team ? await namedTeam(caller.clientId, team, reader.now) : await teamsWaitedOn({ clientId: caller.clientId }, reader.now);
      return JSON.stringify({ teams: await Promise.all(teams.map((t) => teamAnswer(t, reader))) });
    },
  );
}

/** One team of the client by its name, with its open requests where it has any, refused where the client has none of that name. */
async function namedTeam(clientId: string, name: string, now: Date): Promise<TeamWait[]> {
  const found = (await listTeams(clientId)).find((t) => t.name.toLowerCase() === name.trim().toLowerCase());
  if (!found) throw new Error(`no team ${JSON.stringify(name)} at this client: the client's Teams page lists its teams by name`);
  const open = (await teamsWaitedOn({ clientId }, now)).filter((t) => t.id === found.id);
  if (open.length > 0) return open;
  // No open request: the team alone, with what closed lately and its conversations below.
  const last = (await lastConversations([found.id])).get(found.id);
  const holder = found.holder ? { id: found.holder.id, name: found.holder.name } : null;
  return [{ id: found.id, name: found.name, holder, requests: [], issues: [], lastHeard: last ? { at: last.at, how: last.how, title: last.title } : null, nextConversationAt: found.nextConversationAt }];
}

/** A team as the answer gives it: its holder, when it was last heard from, its requests open and lately closed, and its conversations. */
async function teamAnswer(t: TeamWait, reader: Reader) {
  const since = new Date(reader.now.getTime() - CLOSED_SINCE_MS).toISOString();
  const [closed, conversations] = await Promise.all([closedRequestsOfTeamSince(t.id, since, CLOSED_SHOWN), teamConversations(t.id, CONVERSATIONS_SHOWN)]);
  const events = await requestEvents(closed.map((r) => r.id));
  const open = t.requests.filter((r) => reader.reads(r.stored.productId));
  const shut = closed.filter((r) => reader.reads(r.productId));
  const elsewhere = t.requests.length + closed.length - open.length - shut.length;
  const issues = t.issues.filter((i) => reader.reads(i.stored.productId));
  return {
    team: t.name,
    holder: t.holder?.name ?? null,
    lastHeardFrom: t.lastHeard ? { at: t.lastHeard.at, how: HOW_WORDS[t.lastHeard.how as ConversationHow], ...(t.lastHeard.title ? { title: t.lastHeard.title } : {}) } : null,
    nextConversationAt: t.nextConversationAt,
    requests: [
      ...open.map((r) => requestAnswer(r, reader, r.waiting)),
      ...shut.map((r) => {
        const own = events.get(r.id) ?? { raises: [], answers: [] };
        return requestAnswer({ stored: r, signal: signalOf(r, own, { name: t.name, holder: t.holder }, reader.now), events: own }, reader, null);
      }),
    ],
    ...(elsewhere > 0 ? { requestsElsewhere: elsewhere } : {}),
    issues: issues.map((i) => issueAnswer(i, reader)),
    ...(issues.length < t.issues.length ? { issuesElsewhere: t.issues.length - issues.length } : {}),
    conversations: conversations.map((c) => ({
      at: c.at,
      how: HOW_WORDS[c.how],
      ...(c.title ? { title: c.title } : {}),
      gave: c.gave.filter((g) => reader.reads(g.productId)).map((g) => (g.kind === "answer" ? { answered: g.requestTitle, ...(g.saidBy ? { by: g.saidBy } : {}) } : { raised: g.requestTitle })),
    })),
  };
}

/** A request's dates: filed, raised, answered and closed where each happened, its team's reason for a no, and whether it waits past a stall figure while open. */
function datesOf(r: StoredRequest, signal: RequestSignal) {
  return {
    filedAt: signal.filedAt,
    ...(signal.firstRaisedAt ? { firstRaisedAt: signal.firstRaisedAt, latestRaisedAt: signal.latestRaisedAt } : {}),
    ...(signal.answeredAt ? { answeredAt: signal.answeredAt } : {}),
    ...(signal.closedAt ? { closedAt: signal.closedAt, ...(r.request.closed?.reason ? { reason: r.request.closed.reason } : {}) } : { stalled: signal.stalled }),
    ...(r.request.linkedTodoId ? { inTheirTracker: true } : {}),
  };
}

/** A request as the answer gives it: where it stands with its dates, and, while open, the work waiting on it. */
function requestAnswer({ stored: r, signal, events }: { stored: StoredRequest; signal: RequestSignal; events: RequestEvents }, reader: Reader, waiting: ListedTodo[] | null) {
  const seen = (waiting ?? []).filter((w) => reader.reads(w.productId));
  return {
    ref: r.ref,
    title: r.title,
    product: reader.productName(r.productId),
    kind: r.request.kind,
    need: r.request.need,
    position: positionWords(signal, reader.now),
    ...datesOf(r, signal),
    ...eventsOf(events),
    ...(waiting ? { waiting: seen.map((w) => ({ ref: w.ref, title: w.title, product: reader.productName(w.productId) })) } : {}),
    ...(waiting && seen.length < waiting.length ? { waitingElsewhere: waiting.length - seen.length } : {}),
  };
}

/** A linked issue as the answer gives it: its key and tracker, a restricted one's url never sent, its state there and when it moved where the issue sweep has read them, and the open work waiting on it. */
function issueAnswer({ stored: i, waiting }: TeamWait["issues"][number], reader: Reader) {
  const seen = waiting.filter((w) => reader.reads(w.productId));
  return {
    ref: i.ref,
    title: i.title,
    product: i.productName,
    key: i.issue.key,
    tracker: toolName(i.issue.tool),
    ...(i.issue.restricted ? { restricted: true } : { url: i.issue.url }),
    ...(i.issue.raw ? { state: i.issue.raw } : {}),
    ...(i.issue.movedAt ? { movedAt: i.issue.movedAt } : {}),
    ...(i.issue.gone ? { gone: i.issue.gone.why } : {}),
    filedAt: i.createdAt,
    ...(i.lastTeamReplyAt ? { lastReplyAt: i.lastTeamReplyAt } : {}),
    waiting: seen.map((w) => ({ ref: w.ref, title: w.title, product: reader.productName(w.productId) })),
    ...(seen.length < waiting.length ? { waitingElsewhere: waiting.length - seen.length } : {}),
  };
}

/** Each raise and each answer that stands, oldest first, with when and how it came; an answer also how far it answers and who gave it. */
function eventsOf(events: RequestEvents) {
  const raises = [...events.raises].sort((a, b) => a.at.localeCompare(b.at)).map((e) => ({ at: e.at, how: HOW_WORDS[e.how] }));
  const answers = standingAnswers(events.answers)
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((e) => ({ at: e.at, how: answerHowWords(e.how), answers: FULLNESS_WORDS[e.fullness], by: e.saidBy }));
  return { ...(raises.length ? { raises } : {}), ...(answers.length ? { answers } : {}) };
}

/** How far an answer answers, in the answer's words. */
const FULLNESS_WORDS: Record<RequestAnswer["fullness"], string> = { full: "in full", part: "in part", no: "no, the team declined" };
