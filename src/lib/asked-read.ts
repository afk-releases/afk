import { connectionViews } from "./connections/connect";
import type { ConnectionTool } from "./connections/types";
import { ROLE_JOBS, ROLE_LABEL, type RoleJob } from "./domain/jobs";
import type { HarnessSession } from "./domain/sessions";
import type { Todo } from "./domain/todos";
import { acceptedByName, getDoc, signedDocFor } from "./store/bound/docs";
import { needsForTodos } from "./store/bound/needs";
import { linkedTodosOn, listProductNames } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { agreementPausedAt, askedOfTeamCounts, issueRepliesFor, linkedIssueCounts } from "./store/bound/upstream";
import { seesClient, seesProduct, type Sight } from "./sight";
import { parseAgreement, termsInWords } from "./working-agreement";
import { agreementPlacesFor } from "./working-agreement-places";
import { medianDays, type AgreementSummary, type AskedOfTeam, type AskedRow } from "./asked";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The caps' week, as the filing gate counts it (`capCounts`). */
const WEEK_MS = 7 * DAY_MS;

/**
 * An unmanaged product's Overview (AFK-2658): what afk has asked of its
 * team, what waits on them, its Working agreement and its connections, in
 * one read. `now` is when the month and the week are counted from.
 */
export async function askedOfTeam(productId: string, now: Date = new Date()): Promise<AskedOfTeam> {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const [linked, connections, agreement] = await Promise.all([
    linkedTodosOn(productId, monthStart),
    connectionViews(productId),
    agreementSummary(productId, now),
  ]);
  const open = linked.filter((t) => t.state === "open");
  const done = linked.filter((t) => t.state === "closed" && t.closedAt);
  const ids = open.map((t) => t.id);
  const [needs, replies, sessions, names, counts] = await Promise.all([
    needsForTodos(ids),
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
      silence: silenceOf(t, lastReply, now),
      neededBy,
      filedBy: filerOf(sessions.get(t.creatorSessionId ?? ""), new Set(work.map((n) => n.id)), nameOf),
    };
  });
  // Longest waiting first: the oldest filing heads the list.
  rows.sort((a, b) => Date.parse(a.filedAt) - Date.parse(b.filedAt));

  const holding = new Map<string, string>();
  for (const r of rows) for (const n of r.neededBy) holding.set(n.ref, n.productId);
  const perProduct = new Map<string, number>();
  for (const id of holding.values()) perProduct.set(id, (perProduct.get(id) ?? 0) + 1);
  const products = [...perProduct].map(([id, todos]) => ({ id, name: nameOf.get(id) ?? "", todos }));

  const tracker = connections.find((c) => c.kind === "tracker") ?? null;
  return {
    tracker: tracker ? { toolName: tracker.toolName, url: trackerUrl(tracker.tool, tracker.place) } : null,
    asked: rows,
    // The one decider of a silence's count, which the client's landscape reads too; each row's `silence` agrees with it.
    noReply: counts.get(productId)?.noReply ?? 0,
    holdingUp: { count: holding.size, products },
    done: { count: done.length, medianDays: medianDays(done.map((t) => Math.round((Date.parse(t.closedAt!) - Date.parse(t.createdAt)) / DAY_MS))) },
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
  return { ...body, asked, holdingUp: { count: body.holdingUp.count, products, ...(hidden > 0 ? { hidden } : {}) } };
}

/**
 * A row's silence (AFK-2418's answer on AFK-2658): afk followed up once and
 * the team hasn't replied since, counted in whole days from the filing or
 * the team's last reply, whichever is later.
 */
function silenceOf(t: Todo, lastTeamReply: string | null, now: Date): AskedRow["silence"] {
  const issue = t.issue!;
  if (!issue.nudgedAt) return null;
  if (lastTeamReply && Date.parse(lastTeamReply) > Date.parse(issue.nudgedAt)) return null;
  const quietSince = Math.max(Date.parse(t.createdAt), lastTeamReply ? Date.parse(lastTeamReply) : 0);
  return { days: Math.floor((now.getTime() - quietSince) / DAY_MS), stage: issue.ownerToldAt ? "owner_told" : "followed_up" };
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
