import { connectionViews } from "./connections/connect";
import type { ConnectionTool } from "./connections/types";
import { ROLE_JOBS, ROLE_LABEL, type RoleJob } from "./domain/jobs";
import type { HarnessSession } from "./domain/sessions";
import type { Todo } from "./domain/todos";
import type { StoredRequest } from "./store/requests";
import { getClient } from "./store/bound/clients";
import { closedRequestsOfTeamSince, openRequestsOfTeam, requestEvents, teamOfProduct, teamStalls } from "./store/bound/teams";
import { requestStallWords } from "./requests/position";
import { toolName } from "./requests/team-figures";
import { raisesLine } from "./requests/words";
import { acceptedByName, getDoc, signedDocFor } from "./store/bound/docs";
import { needsForTodos } from "./store/bound/needs";
import { getProduct, linkedTodosOn, listProductNames, todosByIds } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { agreementPausedAt, askedOfTeamCounts, issueRepliesFor, linkedIssueCounts } from "./store/bound/upstream";
import { seesClient, seesProduct, type Sight } from "./sight";
import { parseAgreement, termsInWords } from "./working-agreement";
import { agreementPlacesFor } from "./working-agreement-places";
import { medianDays, silenceOf, type AgreementSummary, type AskedOfTeam, type AskedRequest, type AskedRow } from "./asked";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The caps' week, as the filing gate counts it (`capCounts`). */
const WEEK_MS = 7 * DAY_MS;

/**
 * An unmanaged product's Overview (AFK-2658): what afk has asked of the
 * team that runs it, its linked issues and, beside them, the team's open
 * requests (AFK-14305), what waits on them, its Working agreement and its
 * connections, in one read. `now` is when the month and the week are
 * counted from.
 */
export async function askedOfTeam(productId: string, now: Date = new Date()): Promise<AskedOfTeam> {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const [linked, connections, agreement, { team, requests, answered }] = await Promise.all([
    linkedTodosOn(productId, monthStart),
    connectionViews(productId),
    agreementSummary(productId, now),
    teamAsked(productId, monthStart),
  ]);
  const open = linked.filter((t) => t.state === "open");
  const done = linked.filter((t) => t.state === "closed" && t.closedAt);
  const ids = open.map((t) => t.id);
  const [needs, replies, sessions, names, counts] = await Promise.all([
    needsForTodos([...ids, ...requests.map((r) => r.id)]),
    issueRepliesFor(ids),
    sessionsByIds(open.flatMap((t) => (t.creatorSessionId ? [t.creatorSessionId] : []))),
    listProductNames(),
    askedOfTeamCounts([productId]),
  ]);
  const nameOf = new Map(names.map((p) => [p.id, p.name]));

  const rows: AskedRow[] = open.map((t) => {
    const work = (needs.get(t.id)?.neededBy ?? []).filter((n) => n.state === "open" && n.productId !== productId);
    const neededBy = work.map((n) => ({ ref: n.ref, productId: n.productId, productName: nameOf.get(n.productId) ?? "" }));
    const lastReply = (replies.get(t.id) ?? []).filter((r) => !r.byAfk).at(-1)?.at ?? null;
    return {
      id: t.id,
      ref: t.ref,
      title: t.title,
      key: t.issue!.key,
      url: t.issue!.restricted ? null : t.issue!.url,
      restricted: t.issue!.restricted,
      raw: t.issue!.raw ?? null,
      filedAt: t.createdAt,
      silence: silenceOf(t.createdAt, t.issue!, lastReply, now),
      neededBy,
      filedBy: filerOf(sessions.get(t.creatorSessionId ?? ""), new Set(work.map((n) => n.id)), nameOf),
    };
  });
  // Longest waiting first: the oldest filing heads the list.
  rows.sort((a, b) => Date.parse(a.filedAt) - Date.parse(b.filedAt));

  const asked = await askedRequests({ requests, team, needs, nameOf, now });
  const holding = new Map<string, string>();
  for (const r of [...rows, ...asked]) for (const n of r.neededBy) holding.set(n.ref, n.productId);
  const perProduct = new Map<string, number>();
  for (const id of holding.values()) perProduct.set(id, (perProduct.get(id) ?? 0) + 1);
  const products = [...perProduct].map(([id, todos]) => ({ id, name: nameOf.get(id) ?? "", todos }));

  const tracker = connections.find((c) => c.kind === "tracker") ?? null;
  const doneDays = doneDaysOf(done, answered);
  return {
    team,
    tracker: tracker ? { toolName: tracker.toolName, url: trackerUrl(tracker.tool, tracker.place) } : null,
    asked: shownOnce(rows, requests),
    requests: asked,
    // The one decider of a silence's count, which the client's landscape reads too; each row's `silence` agrees with it.
    noReply: counts.get(productId)?.noReply ?? 0,
    holdingUp: { count: holding.size, products },
    done: { count: doneDays.length, medianDays: medianDays(doneDays) },
    agreement,
    connections,
  };
}

/**
 * The answer cut to a reader (ADR 0077): the work on another product that
 * needs a linked todo, the products it holds up, and a filer named by its
 * product or client, each only where the reader sees it, with how many were
 * dropped counted in their place. The counts stay whole. A parse and a
 * filter: it reads nothing.
 */
export function cutAsked(body: AskedOfTeam, sight: Sight): AskedOfTeam {
  const seen = (productId: string) => seesProduct(sight, productId);
  const asked = body.asked.map((r) => {
    const neededBy = r.neededBy.filter((n) => seen(n.productId));
    const hidden = r.neededBy.length - neededBy.length;
    const f = r.filedBy;
    const filedBy = f && (f.productId ? seen(f.productId) : f.clientId ? seesClient(sight, f.clientId) : true) ? f : null;
    return { ...r, neededBy, filedBy, ...(hidden > 0 ? { hiddenNeeds: hidden } : {}) };
  });
  const products = body.holdingUp.products.filter((p) => seen(p.id));
  const hidden = body.holdingUp.products.filter((p) => !seen(p.id)).reduce((n, p) => n + p.todos, 0);
  // A request on a product the reader can't open is counted, not named (AFK-14305), as a need on one is.
  const requests = body.requests.filter((r) => seen(r.productId)).map((r) => {
    const neededBy = r.neededBy.filter((n) => seen(n.productId));
    const unseen = r.neededBy.length - neededBy.length;
    return { ...r, neededBy, ...(unseen > 0 ? { hiddenNeeds: unseen } : {}) };
  });
  const hiddenRequests = body.requests.length - requests.length;
  return {
    ...body,
    asked,
    requests,
    ...(hiddenRequests > 0 ? { hiddenRequests } : {}),
    holdingUp: { count: body.holdingUp.count, products, ...(hidden > 0 ? { hidden } : {}) },
  };
}

/** The most answered requests a month's Done counts: a bound on the read, past any team's month. */
const ANSWERED_MAX = 500;

/** The team that runs the product, with its record's path, or null where it names none. */
async function teamOf(productId: string): Promise<{ id: string; name: string; href: string } | null> {
  const [product, team] = await Promise.all([getProduct(productId), teamOfProduct(productId)]);
  const client = product && team ? await getClient(product.clientId) : null;
  return team && client ? { id: team.id, name: team.name, href: `/c/${client.slug}/teams/${team.id}` } : null;
}

/** The team that runs the product, its open requests and those closed since the month began; none where it names no team. */
async function teamAsked(productId: string, monthStart: string): Promise<{ team: AskedOfTeam["team"]; requests: StoredRequest[]; answered: StoredRequest[] }> {
  const team = await teamOf(productId);
  if (!team) return { team, requests: [], answered: [] };
  const [requests, answered] = await Promise.all([openRequestsOfTeam(team.id), closedRequestsOfTeamSince(team.id, monthStart, ANSWERED_MAX)]);
  return { team, requests, answered };
}

/** The linked todos, but each an open request raised, which shows once, as that request (AFK-14305). */
function shownOnce(rows: AskedRow[], requests: StoredRequest[]): AskedRow[] {
  const raised = new Set(requests.flatMap((r) => (r.request.linkedTodoId ? [r.request.linkedTodoId] : [])));
  return rows.filter((r) => !raised.has(r.id));
}

/** Whole days from filing to done: each linked todo closed done, and each request the team answered in full. */
function doneDaysOf(done: Todo[], answered: StoredRequest[]): number[] {
  return [
    ...done.map((t) => [t.createdAt, t.closedAt!] as const),
    ...answered.filter((r) => r.request.closed?.how === "answered").map((r) => [r.createdAt, r.request.closed!.at] as const),
  ].map(([from, to]) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS));
}

/** What `askedRequests` reads from: the team's open requests, the needs on them, the products' names, and when. */
interface RequestsRead {
  requests: StoredRequest[];
  team: AskedOfTeam["team"];
  needs: Awaited<ReturnType<typeof needsForTodos>>;
  nameOf: Map<string, string>;
  now: Date;
}

/** The team's open requests as the list's rows, longest waiting first: where each stands, its stall line, and the work on other products that needs it. */
async function askedRequests({ requests, team, needs, nameOf, now }: RequestsRead): Promise<AskedRequest[]> {
  if (!team || requests.length === 0) return [];
  const teamId = team.id;
  const [events, stalls, trackers] = await Promise.all([requestEvents(requests.map((r) => r.id)), teamStalls([teamId]), todosByIds(requests.flatMap((r) => (r.request.linkedTodoId ? [r.request.linkedTodoId] : [])))]);
  const lines = new Set((stalls.get(teamId) ?? []).map((l) => l.key));
  return requests.map((r) => {
    const ev = events.get(r.id) ?? { raises: [], answers: [] };
    const issue = r.request.linkedTodoId ? trackers.get(r.request.linkedTodoId)?.issue : null;
    const position = issue ? `Raised in their ${toolName(issue.tool)} as ${issue.key}` : ev.raises.length > 0 ? raisesLine(ev.raises, null) : "Not raised";
    const kind = (["not_raised", "unanswered"] as const).find((k) => lines.has(`${k}:${r.id}`));
    const work = (needs.get(r.id)?.neededBy ?? []).filter((n) => n.state === "open");
    return {
      id: r.id,
      ref: r.ref,
      title: r.title,
      productId: r.productId,
      productName: nameOf.get(r.productId) ?? "",
      position,
      stall: kind ? requestStallWords(kind, { id: r.id, createdAt: r.createdAt, events: ev }, now) : null,
      filedAt: r.createdAt,
      neededBy: work.map((n) => ({ ref: n.ref, productId: n.productId, productName: nameOf.get(n.productId) ?? "" })),
    };
  });
}

const isRole = (job: string): job is RoleJob => (ROLE_JOBS as readonly string[]).includes(job);

/** A role as a row names it: "architect" and "ops manager" lower case, as the agreement's terms say them. */
const roleWord = (job: RoleJob) => (job === "architect" || job === "ops_manager" ? ROLE_LABEL[job].toLowerCase() : ROLE_LABEL[job]);

/** Who filed a linked todo, as its row says it: a product's role, an exploration, or the Do on the work that needs it. */
function filerOf(session: HarnessSession | undefined, workIds: Set<string>, nameOf: Map<string, string>): AskedRow["filedBy"] {
  if (!session) return null;
  // A Do files for its own todo, so on a row that todo needs it is "its Do".
  if (session.altitude === "todo") return { words: workIds.has(session.attachId) ? "its Do" : "a Do", productId: null };
  if (session.altitude === "product" && isRole(session.job)) {
    const name = nameOf.get(session.attachId);
    return name ? { words: `${name}'s ${roleWord(session.job)}`, productId: session.attachId } : null;
  }
  if (session.job === "explore" && session.ref) {
    return session.altitude === "product" ? { words: `exploration ${session.ref}`, productId: session.attachId } : { words: `exploration ${session.ref}`, productId: null, clientId: session.attachId };
  }
  return null;
}

/**
 * The tracker's own page for the place afk files in, for *Open in Jira*:
 * a Jira project's, or a GitHub repo's issues. Null where the place doesn't
 * read as one.
 */
export function trackerUrl(tool: ConnectionTool, place: string): string | null {
  if (tool === "jira") {
    const m = /^([a-z0-9-]+\.atlassian\.net)\/([A-Z][A-Z0-9_]*)$/i.exec(place);
    return m ? `https://${m[1]}/browse/${m[2]}` : null;
  }
  if (tool === "github-issues") return /^[\w.-]+\/[\w.-]+$/.test(place) ? `https://github.com/${place}/issues` : null;
  return null;
}

/** The Working agreement's card: who accepted it and when, where it files and writes, and the caps as they stand. */
async function agreementSummary(productId: string, now: Date): Promise<AgreementSummary | null> {
  const meta = await signedDocFor(productId, "ops_manager");
  if (!meta) return null;
  const [doc, by, places, counts, pausedAt] = await Promise.all([
    getDoc(meta.id),
    acceptedByName(meta.id),
    agreementPlacesFor(productId),
    linkedIssueCounts(productId, new Date(now.getTime() - WEEK_MS).toISOString()),
    agreementPausedAt(productId),
  ]);
  const parsed = doc ? parseAgreement(doc.content) : null;
  const terms = parsed && parsed.errors.length === 0 ? parsed.terms : null;
  const rows = terms ? termsInWords(terms, places, "") : [];
  const row = (label: string) => rows.find((r) => r.label === label)?.words ?? null;
  return {
    docId: meta.id,
    acceptedAt: meta.acceptedAt,
    acceptedBy: meta.acceptedAt ? by : null,
    filesIn: row("Files in"),
    writesIn: row("Writes pages in"),
    open: counts.open,
    openCap: terms && terms.volume.digest === "off" ? terms.volume.openAtOnce : null,
    thisWeek: counts.since,
    weekCap: terms && terms.volume.digest === "off" ? terms.volume.newPerWeek : null,
    pausedAt,
    stopLabel: terms?.stop.label ?? null,
  };
}
