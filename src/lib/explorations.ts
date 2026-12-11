import { listClients } from "./store/bound/clients";
import { designsDrawnBy } from "./store/bound/designs";
import { docsTouchedBy } from "./store/bound/docs";
import { epicsCreatedBy, epicsByRefs } from "./store/bound/epics";
import { todosByRefs, listProductNames, productsCreatedBy, todoRefsFiledBy, todosFiledBy } from "./store/bound/products";
import { firstPromptBySession, explorationLatest, explorationStandings, explorationsMatching, explorationWakes, lastEventAtBySession, sessionsByIds } from "./store/bound/sessions";
import { ownerOfSession } from "./owners";
import { scopeOfSession } from "./scope-of";
import { wheresFor } from "./session-where";
import { pagedSessions } from "./session-pages";
import { appendEvent } from "./session-events";
import { liveStatus } from "./live-status";
import { withSessionSpend } from "./spend-figure";
import { explorationWakeOf } from "./domain/activity";
import { explorationPlace, isLiveStatus, isRoleJob } from "./domain/sessions";
import { hereNow } from "./here-now";
import { storedCardCountsAmong } from "./deferred-questions";
import { listAllOpenDeferredQuestions } from "./store/bound/deferred-questions";
import type { ExplorationWakeRead, WhereClient } from "./domain/activity";
import type { Actor, RoleJob } from "./domain/jobs";
import type { Exploration, ExplorationPlace, ExplorationStanding, ExplorationWake, ExplorationWhere, HarnessSession } from "./domain/sessions";
import type { Epic, SessionCursor, SessionScope, Todo } from "./domain/todos";
import type { DesignMeta } from "./domain/designs";

/**
 * The read behind the global Explorations screen (AFK-323): every exploration
 * there is, what each came to, and the order they sit in.
 *
 * An exploration is a session and nothing else — it starts with a prompt, ends
 * in conversation, and is left rather than parked — so there is no table here,
 * only an assembly. Yield is what the store already attributes on the rows a
 * session wrote: the epics it created (AFK-206), the todos it filed and the
 * products it created.
 *
 * **Active places only.** An archived product's explorations leave the list,
 * the way an archived product leaves every tree in the app. They are not
 * deleted and they are not unreachable: `openId` names the one a ref, a bell
 * row or an old link asked for, and that row rides along whatever its
 * product's status — the screen's header, the row's band and the details pane
 * all read the row out of this payload, so a link that landed without it
 * would open a finished transcript under the word "Starting…".
 *
 * Clients are always listed: a client has no archived state (its row is id,
 * name, prefix, birth), so there is nothing to hide it by.
 */
export async function listExplorations(openId?: string | null): Promise<Exploration[]> {
  return (await explorationsPage({ openId })).sessions;
}

/** How many of Delivering's or Done's explorations the screen sends at first, and per Load more. */
export const ENDED_PAGE = 30;

/** The two lists that page (AFK-724): Open is short, and always whole. */
export type PagedPlace = Exclude<ExplorationPlace, "open">;

/**
 * The Explorations screen's read, paged (AFK-724), sorted into Open,
 * Delivering and Done (AFK-1591). Where each sits is `explorationPlace`'s
 * rule over every exploration at the places the filter names, so the counts
 * are the scope's whatever is loaded. Every one in Open comes back, with the
 * latest page of Delivering and of Done, each with the token for its page
 * before (`more`). With `place` and `before`, only that list's page before.
 *
 * `words` is a search (AFK-1594), matched over the whole scope by
 * `explorationsMatching`: Delivering's and Done's pages hold only matches,
 * and `found` counts them per place as `counts` counts everything. Open
 * still comes whole, since the header counts who it waits on, and
 * `unmatched` names those of its rows the search leaves out.
 */
export async function explorationsPage(opts: {
  openId?: string | null;
  products?: string[];
  clients?: string[];
  place?: PagedPlace | null;
  before?: SessionCursor | null;
  words?: string[];
}): Promise<{
  sessions: Exploration[];
  more: Record<PagedPlace, SessionCursor | null>;
  counts: Record<string, Record<ExplorationPlace, number>>;
  found: Record<string, Record<ExplorationPlace, number>> | null;
  unmatched: string[];
}> {
  const before = opts.before ?? null;
  const scope: SessionScope = { kind: "explorations", products: opts.products ?? [], clients: opts.clients ?? [] };
  const words = opts.words ?? [];
  const [standings, questions, matching] = await Promise.all([
    explorationStandings({ scope }),
    listAllOpenDeferredQuestions(),
    (async () => (words.length > 0 ? await explorationsMatching(scope, words) : null))(),
  ]);
  // Only these explorations' cards are counted, and a link's row's (AFK-8839).
  // Each has a kept standing, so its session is there; a link naming no
  // session has no row to count for.
  const { asks, askees } = await storedCardCountsAmong(new Set([...standings.map((s) => s.id), ...(opts.openId ? [opts.openId] : [])]), questions);
  const lists: Record<ExplorationPlace, ExplorationStanding[]> = { open: [], delivering: [], done: [] };
  const places = new Map<string, ExplorationPlace>();
  const counts: Record<string, Record<ExplorationPlace, number>> = {};
  const found: Record<string, Record<ExplorationPlace, number>> | null = matching ? {} : null;
  const unmatched: string[] = [];
  // Newest first already, from the read: each list keeps birth order.
  for (const s of standings) {
    const place = explorationPlace(s, asks.get(s.id) ?? 0);
    places.set(s.id, place);
    (counts[s.at] ??= { open: 0, delivering: 0, done: 0 })[place]++;
    const matches = !matching || matching.has(s.id);
    if (found && matches) (found[s.at] ??= { open: 0, delivering: 0, done: 0 })[place]++;
    if (place === "open" && !matches) unmatched.push(s.id);
    if (place === "open" || matches) lists[place].push(s);
  }
  // The page's rows are assembled from these, never read again (AFK-8570).
  const standingOf = new Map(standings.map((s) => [s.id, s]));
  const pageOf = (place: PagedPlace, after: SessionCursor | null) => {
    const rest = after
      ? lists[place].filter((s) => s.createdAt < after.createdAt || (s.createdAt === after.createdAt && s.id < after.id))
      : lists[place];
    const page = rest.slice(0, ENDED_PAGE);
    const last = page.at(-1);
    return { page, more: rest.length > ENDED_PAGE && last ? { createdAt: last.createdAt, id: last.id } : null };
  };
  // A page before the latest: that list's alone.
  if (before && opts.place) {
    const { page, more } = pageOf(opts.place, before);
    const rows = await sessionsByIds(page.map((s) => s.id));
    return {
      sessions: await assemble(page.map((s) => rows.get(s.id)).filter((s) => s !== undefined), places, standingOf, { asks, askees }),
      more: { delivering: null, done: null, [opts.place]: more },
      counts,
      found,
      unmatched: [],
    };
  }
  const delivering = pageOf("delivering", null);
  const done = pageOf("done", null);
  const ids = [...lists.open, ...delivering.page, ...done.page].map((s) => s.id);
  // A link's row rides along whatever its product's status — but never a
  // standing role's (AFK-701): the screen sends that on to its tab. So does
  // the row you have open once it moves to a list whose page lacks it, since
  // the list holds it in its slot while you are in it (AFK-2460).
  const named = opts.openId && !ids.includes(opts.openId) ? opts.openId : null;
  const rows = await sessionsByIds(named ? [...ids, named] : ids);
  const kept = [...rows.values()].filter((s) => s.id !== named || (s.altitude !== "todo" && !isRoleJob(s.job)));
  return {
    sessions: orderExplorations(await assemble(kept, places, standingOf, { asks, askees })),
    more: { delivering: delivering.more, done: done.more },
    counts,
    found,
    unmatched,
  };
}

/**
 * End pressed on an exploration whose process has already stopped
 * (AFK-2460). One still in Open — a person wrote to it today, or it waits
 * on you — gets the same `session_ended {by: "you"}` a live End writes, so
 * it leaves Open at once; anything else has nothing to end. Returns whether
 * it wrote one.
 */
export async function endEndedExploration(id: string, by: Actor | null): Promise<boolean> {
  const [standing] = await explorationStandings({ ids: [id] });
  if (!standing || explorationPlace(standing, 0) !== "open") return false;
  await appendEvent(id, "session_ended", { by: "you", ...(by ? { byPerson: by } : {}) });
  return true;
}

/** One role's page of sessions, as its tab's Sessions card lists it. */
export type RoleSessionsPage = { sessions: Exploration[]; more: string | null; total: number };

/**
 * One role's sessions on one product (AFK-701), as its tab's Sessions card
 * lists them: newest first, each with what it is and has made — the same
 * row an exploration is, so the details pane reads it the same way — and
 * what its own turns cost (`spendUsd`).
 */
export async function listRoleSessions(
  productId: string,
  role: RoleJob,
  params: URLSearchParams = new URLSearchParams(),
): Promise<RoleSessionsPage> {
  const [page] = await listRolesSessions(productId, [{ role, params }]);
  return page;
}

/**
 * Several roles' pages on one product, each as `listRoleSessions` gives it,
 * assembled and priced together: one `assemble` over the rows every page
 * lists, split back to each page by id (AFK-3825), and one rollup over the
 * same rows (AFK-2961). So a look makes `assemble`'s reads once however
 * many roles are on, and only each page's own read grows with them. Every
 * role page goes through here, so the tab's first look and an older page
 * (`?role=`) cost alike.
 */
export async function listRolesSessions(
  productId: string,
  pages: { role: RoleJob; params?: URLSearchParams }[],
): Promise<RoleSessionsPage[]> {
  // The latest page, live ones included, and older ones by `before=` (AFK-724).
  const paged = await Promise.all(
    pages.map(({ role, params }) =>
      pagedSessions({ kind: "role", productId, job: role }, params ?? new URLSearchParams()),
    ),
  );
  // A session has one job, so no row is on two pages; one that were would be assembled once.
  const rows = [...new Map(paged.flatMap((p) => p.sessions).map((s) => [s.id, s])).values()];
  const assembled = await assemble(rows);
  const spent = new Map((await withSessionSpend(assembled, { productId })).map((s) => [s.id, s.spendUsd]));
  const row = new Map(assembled.map((s) => [s.id, { ...s, spendUsd: spent.get(s.id) }]));
  return paged.map((page) => ({
    sessions: orderExplorations(page.sessions.flatMap((s) => row.get(s.id) ?? [])),
    more: page.more,
    total: page.total,
  }));
}

/**
 * One session as the row Explorations' list would give it, with its work's
 * owner (AFK-1132) — a Do's is its todo's — whatever list would leave it out.
 * The session's own page (AFK-1268) reads it, so its Details says Owner,
 * Started and who it waits on as the pane does on Explorations.
 */
export async function sessionRow(session: HarnessSession): Promise<Exploration> {
  const [[row], owner, scope] = await Promise.all([
    assemble([session]),
    ownerOfSession(session),
    scopeOfSession(session.id),
  ]);
  return { ...row, owner, scope: scope ?? { kind: "all" } };
}

/**
 * Sessions as rows: live status, where, prompt, last activity, yield and
 * where it sits (AFK-1591). Each is one read for every row at once
 * (AFK-721), so the screen costs the same however many explorations there
 * are. `places` is the page's own sorting where it has one; a row it lacks
 * is placed here, by the same rule. `read` holds the standings the page
 * was sorted by, so only a row it lacks, such as a link's, reads its own.
 * `asks` holds the stored-card counts the page was sorted by, where it was,
 * with the people they name (AFK-13950), so the rows aren't counted again.
 */
async function assemble(
  rows: HarnessSession[],
  places?: Map<string, ExplorationPlace>,
  read: Map<string, ExplorationStanding> = new Map(),
  asks?: { asks: Map<string, number>; askees: Map<string, Actor> },
): Promise<Exploration[]> {
  const ids = rows.map((s) => s.id);
  const unread = ids.filter((id) => !read.has(id));
  // An exploration's events as its kept row has them (AFK-8839); only a row
  // with none, a role's or a Do's, seeks its events, once that read is back.
  const seek = async () => {
    const latest = await explorationLatest(ids);
    const sought = ids.filter((id) => !latest.has(id));
    const [at, prompts, wakes] = await Promise.all([
      lastEventAtBySession(sought),
      firstPromptBySession(sought),
      explorationWakes(sought),
    ]);
    return { latest, at, prompts, wakes };
  };
  const [sessions, { latest, at: soughtAt, prompts: soughtPrompts, wakes: soughtWakes }, filed, created, epics, wheres, standings] = await Promise.all([
    liveStatus.withLiveStatus(rows, asks?.asks, asks?.askees),
    seek(),
    todoRefsFiledBy(ids),
    productsCreatedBy(ids),
    epicsCreatedBy(ids),
    wheresFor(rows),
    explorationStandings({ ids: unread }),
  ]);
  const lastEventAt: Record<string, string> = { ...soughtAt };
  const prompts: Record<string, string> = { ...soughtPrompts };
  const wakes = new Map(soughtWakes);
  for (const [id, kept] of latest) {
    if (kept.lastEventAt !== null) lastEventAt[id] = kept.lastEventAt;
    if (kept.prompt !== null) prompts[id] = kept.prompt;
    wakes.set(id, kept.wakes);
  }
  const standingOf = new Map([...read, ...standings.map((s) => [s.id, s] as const)]);
  const placeWake = await wakePlacer([...wakes.values()].flatMap((w) => [w.latest, w.routed]).flatMap((e) => (e ? [explorationWakeOf(e.type, e.payload, e.at)] : [])));
  return sessions.map((s) => {
    const standing = standingOf.get(s.id) ?? null;
    const place =
      places?.get(s.id) ??
      (standing ? explorationPlace(standing, s.asks) : s.asks > 0 ? "open" : "done");
    return {
      ...s,
      where: whereOf(s, wheres.get(s.id)),
      prompt: prompts[s.id] ?? null,
      lastActivityAt: lastEventAt[s.id] ?? s.createdAt,
      epics: (epics[s.id] ?? []).map((epic) => epic.ref),
      filed: (filed[s.id] ?? []).map((todo) => todo.ref),
      ...elsewhereOf(s, [...(filed[s.id] ?? []), ...(epics[s.id] ?? [])]),
      created: created[s.id] ?? [],
      place,
      lastRest: standing?.lastRest ?? null,
      // In memory (AFK-1038): `here-now.ts` nudges on every arrival and
      // leave, so the memoised list is read again (AFK-729).
      here: hereNow(s.id),
      ...placeWake(wakeOf(s, wakes.get(s.id))),
    };
  });
}

/** The products of what an exploration made off its own product (AFK-2033), which a reader's cut reads. */
function elsewhereOf(session: HarnessSession, made: { ref: string; productId: string }[]): Pick<Exploration, "elsewhere"> {
  const home = session.altitude === "product" ? session.attachId : null;
  const off = made.filter((m) => m.productId !== home);
  return off.length > 0 ? { elsewhere: Object.fromEntries(off.map((m) => [m.ref, m.productId])) } : {};
}

/**
 * Where each wake's ref or sender is (AFK-2033): a todo or an epic by its
 * ref, a session by the product slug its name leads with. One read of each
 * for every row's wakes, and none where no row has one.
 */
async function wakePlacer(wakes: (ExplorationWake | null)[]): Promise<(w: Pick<Exploration, "wake" | "wokenBy">) => Pick<Exploration, "wake" | "wokenBy">> {
  const refs = [...new Set(wakes.flatMap((w) => (w?.ref ? [w.ref] : [])))];
  const named = wakes.some((w) => w?.from);
  if (refs.length === 0 && !named) return (w) => w;
  const none = new Map<string, { productId: string }>();
  const todos = refs.length > 0 ? await todosByRefs(refs) : none;
  const epics = refs.length > 0 ? await epicsByRefs(refs.filter((r) => !todos.has(r))) : none;
  const names = named ? await listProductNames() : [];
  const productOfSlug = new Map(names.map((p) => [p.slug, p.id]));
  const place = (w: ExplorationWake | null): ExplorationWake | null => {
    if (!w || (!w.ref && !w.from)) return w;
    const id = (w.from ? productOfSlug.get(w.from.split("/")[0]) : undefined) ?? (w.ref ? (todos.get(w.ref)?.productId ?? epics.get(w.ref)?.productId) : undefined);
    return { ...w, on: id ? { kind: "product", id } : null };
  };
  return (w) => ({ wake: place(w.wake), wokenBy: place(w.wokenBy) });
}

/**
 * What woke a row (AFK-1593). `wake` is the newest wake while its turn
 * runs: the session is at work, and neither a rest nor a person's turn has
 * come after it. `wokenBy` is the newest question, loose end or review,
 * whatever has happened since.
 */
function wakeOf(
  session: HarnessSession,
  read: ExplorationWakeRead | undefined,
): Pick<Exploration, "wake" | "wokenBy"> {
  if (!read) return { wake: null, wokenBy: null };
  const latest = read.latest;
  const running = isLiveStatus(session.status) && session.status !== "idle";
  const wake =
    latest && running && latest.seq > read.restSeq ? explorationWakeOf(latest.type, latest.payload, latest.at) : null;
  const routed = read.routed;
  return { wake, wokenBy: routed ? explorationWakeOf(routed.type, routed.payload, routed.at) : null };
}

/**
 * Where an exploration can be started: every active product, under the client
 * that owns it, clients with none included — a client-level exploration is
 * started on a client that owns nothing at all, and that is often the moment
 * it exists for, since a client session is how a product is first captured.
 *
 * Alphabetical at both levels, which is the tree's order and the order the
 * picker is read in. It is not the list's order: that is birth, newest first.
 */
export async function explorationPlaces(): Promise<WhereClient[]> {
  const [clients, all] = await Promise.all([listClients(), listProductNames()]);
  const products = all.filter((p) => p.status === "active");
  return clients
    .map((c) => ({
      id: c.id,
      name: c.name,
      products: products
        .filter((p) => p.clientId === c.id)
        .map((p) => ({ id: p.id, name: p.name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The band a row wears: the product's name, or the client's. A place that has
 * been deleted under a session reads "unknown", as the bell's `whereFor` does
 * — the row is still a transcript worth opening.
 */
function whereOf(session: HarnessSession, where: { title: string } | undefined): ExplorationWhere {
  const altitude = session.altitude === "client" ? "client" : "product";
  return { id: session.attachId, name: where?.title ?? "unknown", altitude };
}

/**
 * Birth order, newest first, and nothing else (AFK-301): where a row sits is
 * part of its identity, so it holds still while its session works. Sorting by
 * last activity moved a row on every tool call, and with two explorations
 * working at once each poll found a different one newest and they leapfrogged.
 * Refs mint from one counter, so this is ref order too.
 *
 * One flat list across every place, since AFK-323 — not grouped by product.
 * The rule is unchanged by the widening: birth order is birth order whoever
 * the row belongs to, and the band says where each one came from.
 *
 * Open, Delivering and Done are not separated here. The column shows one
 * list at a time (`Explorations.tsx` filters on `place`, AFK-1591), so a
 * place-first comparison ordered nothing anyone saw — and one rule for every
 * list means an exploration that moves takes its birth-ordered slot in the
 * next rather than the top of it.
 *
 * `lastActivityAt` stays on the row for the "· 3m ago" beside it and the
 * details pane's Vitals. Only the sort stopped reading it.
 */
export function orderExplorations<T extends Pick<Exploration, "createdAt">>(rows: T[]): T[] {
  return [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** How many explorations one `list_explorations` page holds (AFK-10237). */
export const DATED_PAGE = 20;

/** How much of an exploration's opening prompt a dated row carries. */
export const PROMPT_OPENING = 300;

/** One exploration as `list_explorations` lists it, with everything it made, before a reader's reach cuts it. */
export interface DatedExploration {
  id: string;
  ref: string | null;
  title: string;
  prompt: string | null;
  createdAt: string;
  lastActivityAt: string;
  place: ExplorationPlace;
  filed: Pick<Todo, "ref" | "title" | "state" | "outcome" | "productId">[];
  epics: Pick<Epic, "ref" | "title" | "productId">[];
  documents: { id: string; title: string; kind: "plan" | "record" | "draft" }[];
  /** Each with its owner's columns, which a reader's reach cuts by (`placeOfRow`): one it only versioned may sit under another owner. */
  designs: Pick<DesignMeta, "id" | "title" | "productId" | "clientId" | "todoId" | "sessionId">[];
}

/**
 * A product's explorations active at any point in a window (AFK-10237):
 * made before `until` and last active after `since`, so one that worked
 * right through the window is listed and one active only before it is not.
 * Newest first by birth, as `orderExplorations` orders them, `DATED_PAGE`
 * at a time, with `before` the token for the page before. Its standings are
 * the kept ones `explorationsPage` reads, so an archived product has none;
 * only a page's rows read what they made, each read once for the page.
 */
export async function explorationsByDate(opts: {
  productId: string;
  since: string;
  until?: string | null;
  before?: SessionCursor | null;
}): Promise<{ explorations: DatedExploration[]; before: SessionCursor | null }> {
  const until = opts.until ?? null;
  const scope: SessionScope = { kind: "explorations", products: [opts.productId], clients: [] };
  const born = (await explorationStandings({ scope })).filter((s) => until === null || s.createdAt <= until);
  const latest = await explorationLatest(born.map((s) => s.id));
  const lastOf = (s: ExplorationStanding) => latest.get(s.id)?.lastEventAt ?? s.lastTurnAt;
  const after = opts.before ?? null;
  const rest = born.filter(
    (s) =>
      lastOf(s) >= opts.since &&
      (!after || s.createdAt < after.createdAt || (s.createdAt === after.createdAt && s.id < after.id)),
  );
  const page = rest.slice(0, DATED_PAGE);
  const last = page.at(-1);
  const ids = page.map((s) => s.id);
  const [rows, prompts, asks, filed, epics, touched, drawn] = await Promise.all([
    sessionsByIds(ids),
    firstPromptBySession(ids.filter((id) => !latest.get(id)?.prompt)),
    storedCardCountsAmong(new Set(ids)).then((read) => read.asks),
    todosFiledBy(ids),
    epicsCreatedBy(ids),
    Promise.all(ids.map((id) => docsTouchedBy(id))),
    Promise.all(ids.map((id) => designsDrawnBy(id))),
  ]);
  const explorations = page.flatMap((s, i) => {
    const row = rows.get(s.id);
    if (!row) return [];
    const prompt = latest.get(s.id)?.prompt ?? prompts[s.id] ?? null;
    return [
      {
        id: s.id,
        ref: row.ref,
        title: row.title,
        prompt: prompt === null ? null : prompt.slice(0, PROMPT_OPENING),
        createdAt: s.createdAt,
        lastActivityAt: lastOf(s),
        place: explorationPlace(s, asks.get(s.id) ?? 0),
        filed: (filed[s.id] ?? []).map((t) => ({ ref: t.ref, title: t.title, state: t.state, outcome: t.outcome, productId: t.productId })),
        epics: (epics[s.id] ?? []).map((e) => ({ ref: e.ref, title: e.title, productId: e.productId })),
        // Its own plans, records and drafts: the documents it still holds as its own (AFK-1318).
        documents: touched[i]
          .filter((t) => t.doc.sessionId === s.id)
          .map((t) => ({ id: t.doc.id, title: t.doc.title, kind: t.doc.plan ? ("plan" as const) : t.doc.record ? ("record" as const) : ("draft" as const) })),
        designs: drawn[i].map((d) => ({ id: d.id, title: d.title, productId: d.productId, clientId: d.clientId, todoId: d.todoId, sessionId: d.sessionId })),
      },
    ];
  });
  return { explorations, before: rest.length > DATED_PAGE && last ? { createdAt: last.createdAt, id: last.id } : null };
}
