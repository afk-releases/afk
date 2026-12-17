import type { Store } from "./store";
import { dayStart } from "./board-calendar";
import { WINDOW_STOP_LINE } from "./account-stop";
import type { PoolWorld } from "./pool-read";
import { leadAccountAt } from "./session-pick";
import { type AccountLimitStatus, type CheckRun, type Landing, type QueueCell, type QueueProduct, type QueueStatus } from "./domain/chrome-status";
import { type Delivery } from "./domain/declared-tools";
import { INBOX_KINDS, type InboxKind, type LookItem, type OverviewClientRow, type OverviewCounts, type OverviewNow, type OverviewProductRow, type OverviewRead, type OverviewWeek, type ReadyHold } from "./domain/delivery-chains";
import { type Product } from "./domain/products";
import type { InboxSummary } from "./inbox";
import { ownerOfIds } from "./domain/activity";
import { countsFor, itemReaches } from "./inbox-address";
import { EVERYTHING, type Sight } from "./sight";
import { inboxItemAt } from "./scope";
import { FINDING_ORDER, findingsAt, type FindingDeps } from "./finding-words";
import { median } from "./metrics-screen";
import { landedIn } from "./line-speed";
import type { OverviewMinute, SpendWindowRow } from "./overview-minute";
import { checkColumn, failedOrLost } from "./check-column";
import { ownRuns } from "./landing-attempts";
import type { UpNextCounts } from "./up-next";
import { upNextCount } from "./up-next-scope";

/**
 * Overview's read (AFK-979, part P3 of AFK-977's plan): one scope's
 * dashboard, built from reads afk already has, so every figure is the one
 * the page it links to shows.
 *
 * - **Now** is the Inbox's count (the badge's), the explorations waiting on
 *   your turn beside it, and the Ready queue as the sweep's last tick left it
 *   (`currentQueueStatus`), product by product.
 * - **This week** is cut from what `overview-minute.ts` keeps, computed at
 *   most once a minute.
 * - **Worth a look** is conditions, never requests (Decided in the plan): a
 *   condition whose own session has an open Inbox item has been asked about,
 *   so it leaves (settled with AFK-974).
 *
 * Takes its reads rather than importing the process-wide ones, so a test
 * hands it a board of its own.
 */
export type OverviewDeps = Pick<
  Store,
  | "listClients"
  | "listProductNames"
  | "landedWindow"
  | "deliveriesDeliveredSince"
  | "latestSettledLandings"
  | "checkRunsForLandings"
  | "latestDeliveries"
  | "getSpendCeiling"
> &
  FindingDeps & {
  /** Every live product, with its repos and runs. */
  products(): Promise<Product[]>;
  /** The Inbox's open items, as the chrome's summary keeps them (AFK-2107). */
  inbox(): Promise<NeedsYouItem[]>;
  /** Explorations waiting on a turn you started, leaving out sessions the Inbox lists. */
  explorations(inInbox: ReadonlySet<string>): Promise<{ altitude: "product" | "client"; attachId: string }[]>;
  queue(): Promise<QueueStatus>;
  /** What could start at each product and each product's cell (`upNextCountsOf`): the Up next tile's count (AFK-3593). */
  upNext(): Promise<UpNextCounts>;
  /** Every pool, read once (AFK-2754): what holds work, and which account a scope's new work goes to. */
  pools(): Promise<PoolWorld>;
  /** The sessions working now (`workingSessions`), with where each runs. */
  working(): Promise<{ productId: string | null; clientId: string | null }[]>;
  limits(): Promise<AccountLimitStatus[]>;
  /** What `overview-minute.ts` keeps. */
  minute(): Promise<OverviewMinute>;
  /** The product the board's routes are read for, among these: afk's own (`afkOf`). */
  routeProduct(products: Product[]): Product | null;
  /** What afk has asked of each of these products' teams, and how many drew no reply (`askedOfTeamCounts`, AFK-2661): asked only of products another team runs. */
  askedOfTeams(productIds: string[]): Promise<Map<string, { open: number; noReply: number }>>;
};

/** A scope as the route reads it (`readScope`): null is All clients. */
export interface OverviewScope {
  kind: "client" | "product";
  name: string;
  clientId: string;
  productIds: string[];
}

/** An account at this share of its week is Worth a look (the plan's Decided). */
export const ACCOUNT_LOOK_PERCENT = 95;

/** Where a client's account is dealt with: Settings' accounts card. */
const ACCOUNTS_HREF = "/settings#model-accounts";

const productHref = (slug: string) => `/p/${encodeURIComponent(slug)}`;

/**
 * An open Inbox item as Needs you counts it (AFK-2107): read off the summary
 * the chrome keeps (AFK-1806), never by a read of the Inbox in the request.
 */
export interface NeedsYouItem {
  kind: InboxKind;
  /** An ask carrying a click op (AFK-10219), which Needs you counts as one. */
  clickOp?: true;
  at: string;
  productId: string | null;
  /** Its client, where a client owns it and no product does (AFK-2031). */
  clientId?: string | null;
  /** Where a team's item lists too (AFK-14296): the client's products its requests are about. */
  places?: string[];
  /** The sessions it is from: asking you, stuck, or its pane. */
  sessions: string[];
}

/**
 * The summary's open items as `reader` is shown them: a hub person's are
 * those in their Yours and Unclaimed (`countsFor`, AFK-13843), and any
 * addressed to no one at all (AFK-1040), each as `itemReaches` reads it
 * (AFK-2031); one addressed to a group nobody holds reaches no one. A Mac's
 * (null) are every one.
 */
export function needsYouItems(
  summary: Pick<InboxSummary, "kinds" | "at" | "products" | "clients" | "people" | "sessions" | "addressed"> & Partial<Pick<InboxSummary, "clickOps" | "assigned" | "places" | "under">>,
  reader: string | null,
  sight: Sight = EVERYTHING,
): NeedsYouItem[] {
  return summary.kinds.flatMap((kind, n) => {
    const people = summary.people[n] ?? [];
    if (reader !== null && summary.addressed[n] && !countsFor(people, summary.assigned?.[n] ?? null, reader)) return [];
    const productId = summary.products[n] ?? null;
    const clientId = productId ? null : (summary.clients[n] ?? null);
    // The one rule every reader of the Inbox reads (AFK-2031). `sight` is
    // everything where the route's scope gate has already held the reader
    // to a scope they read; a Mac's reader (null) is everyone.
    const { under, places } = teamFacts(summary, n);
    const facts = { kind, owner: ownerOfIds(productId, clientId), people: reader !== null && summary.addressed[n] ? people : null, ...under };
    if (reader !== null && !itemReaches(facts, reader, sight)) return [];
    return [{ kind, ...(summary.clickOps?.[n] ? { clickOp: true as const } : {}), at: summary.at[n], productId, ...(clientId ? { clientId } : {}), ...places, sessions: summary.sessions[n] ?? [] }];
  });
}

/** A team's item's products that read it and where it lists (AFK-14296), each only where it has any. */
function teamFacts(summary: Partial<Pick<InboxSummary, "places" | "under">>, n: number): { under: { under?: string[] }; places: { places?: string[] } } {
  const under = summary.under?.[n] ?? [];
  const places = summary.places?.[n] ?? [];
  return { under: under.length > 0 ? { under } : {}, places: places.length > 0 ? { places } : {} };
}

/** The sessions the Inbox holds an open item from: asking you, stuck, or its pane. */
function inboxSessions(items: NeedsYouItem[]): Set<string> {
  return new Set(items.flatMap((i) => i.sessions));
}

/** The window now running among an account's, or null where none holds `now`. */
function runningWindow(windows: SpendWindowRow[], nowIso: string): SpendWindowRow | null {
  return windows.find((w) => w.startsAt <= nowIso && nowIso < w.resetsAt) ?? null;
}

/** A window's dollars at a scope: its products', and a client's own client-wide sessions. */
function windowUsd(w: SpendWindowRow, productIds: string[], clientId: string | null): number {
  let usd = productIds.reduce((n, id) => n + (w.products[id] ?? 0), 0);
  if (clientId) usd += w.clients[clientId] ?? 0;
  return usd;
}

/**
 * Where the scope's work is in one cell placed by Kubernetes (AFK-2627), its
 * pods' running and waiting: at All clients where the hub has one cell, at a
 * client or a product the cell its client is served by.
 */
function queueAt(scope: OverviewScope | null, cells: QueueCell[], clients: { id: string; cellId?: string | null }[]): { queue?: { cell: string; running: number; waiting: number } } {
  const cellId = scope ? (clients.find((c) => c.id === scope.clientId)?.cellId ?? null) : null;
  const cell = scope ? cells.find((c) => c.id === cellId) : cells.length === 1 ? cells[0] : undefined;
  return cell?.queue ? { queue: { cell: cell.name, ...cell.queue } } : {};
}

export async function buildOverview(deps: OverviewDeps, opts: { scope: OverviewScope | null; now?: string }): Promise<OverviewRead> {
  const nowIso = opts.now ?? new Date().toISOString();
  const scope = opts.scope;
  const held = scope ? new Set(scope.productIds) : null;
  const owned = (productId: string | null) => productId !== null && (!held || held.has(productId));

  // Today is the installation's (AFK-2761), as Speed's days are.
  const since = dayStart(new Date(nowIso)).toISOString();
  // Every read starts as soon as what it needs has answered (AFK-3278), so
  // a recompute waits as long as its longest chain of reads, never their
  // sum: each link of a chain waits its turn on the thread and the store's
  // path. Only these need another's answer: the explorations leave out the
  // Inbox's sessions, the failed landings' checks need the products, the
  // settled landings and the Inbox, the findings need the products and the
  // minute, and what afk asked of other teams needs the products.
  const liveRead = deps.products();
  const inboxRead = deps.inbox();
  const minuteRead = deps.minute();
  const productsRead = liveRead.then((all) => all.filter((p) => owned(p.id)));
  const askingRead = inboxRead.then(inboxSessions);
  const unmanagedRead = productsRead.then((ps) => (scope?.kind === "client" ? ps.filter((p) => !p.managed).map((p) => p.id) : []));
  const [
    clients, names, live, inbox, queue, limits, minute, pools, upNext, workingNow, landed, deliveredSince, latestDelivered, ceiling,
    products, asking, unmanaged, waiting, { settled, runs }, findings, asked,
  ] = await Promise.all([
    deps.listClients(),
    deps.listProductNames(),
    liveRead,
    inboxRead,
    deps.queue(),
    deps.limits(),
    minuteRead,
    deps.pools(),
    deps.upNext(),
    deps.working(),
    // Line speed's landings that landed (AFK-2374): those a session made, so
    // Landed today equals Speed's Landed for today at the same scope.
    landedIn(deps, { from: since, to: nowIso }, { productIds: scope ? scope.productIds : null }),
    deps.deliveriesDeliveredSince(since),
    deps.latestDeliveries(),
    scope?.kind === "product" ? deps.getSpendCeiling(scope.productIds[0]) : null,
    productsRead,
    askingRead,
    unmanagedRead,
    askingRead.then((a) => deps.explorations(a)),
    // Each repo's newest finished landing, and the checks of every failed
    // one among them in one statement (AFK-2107).
    Promise.all([productsRead, deps.latestSettledLandings(), askingRead]).then(async ([ps, landings, a]) => {
      const settled = settledByRepo(landings);
      return { settled, runs: await deps.checkRunsForLandings(failedLandings(ps, settled, a)) };
    }),
    // The told-once readings' findings (AFK-2562), each worded on the server
    // as the one shape every page draws by its row (AFK-2685).
    Promise.all([productsRead, minuteRead]).then(([ps, m]) =>
      findingsAt(deps, { products: ps, home: deps.routeProduct(ps), at: m.computedAt, here: scope?.kind === "product" }),
    ),
    // What afk has asked of each product another team runs (AFK-2661).
    unmanagedRead.then((ids) => (ids.length > 0 ? deps.askedOfTeams(ids) : new Map<string, { open: number; noReply: number }>())),
  ]);
  const queueOf = new Map(queue.products.map((p) => [p.productId, p]));
  // The account each level's new work goes to now, or its pool's first
  // where every one is held: what its spend is read against, at the
  // scope's own level, as Spend opens on it (`leadAccountAt`, AFK-5269).
  // A product's row and page read the product's level, a client's row its
  // client's, from the one read of every pool.
  const levels: { kind: "client" | "product"; id: string }[] = !scope
    ? clients.map((c) => ({ kind: "client", id: c.id }))
    : scope.kind === "client"
      ? products.map((p) => ({ kind: "product", id: p.id }))
      : [{ kind: "product", id: scope.productIds[0] }];
  const leads = new Map(await Promise.all(levels.map(async (l) => [`${l.kind}:${l.id}`, (await leadAccountAt(l, pools))?.id ?? ""] as const)));
  const accountFor = (level: { kind: "client" | "product"; id: string }) => leads.get(`${level.kind}:${level.id}`) ?? "";

  /* ---- Worth a look ---- */
  const worthALook = lookOf({ products, limits, queue, scope, asking, minute, pools, settled, latest: latestDelivered, runs, findings });

  /* ---- Now ---- */
  // Where an item counts is `inboxItemAt`'s (AFK-2031): a client's own item at All clients and its client.
  const items = inbox.filter((i) => inboxItemAt(i.productId, i.clientId ?? null, held, scope?.kind === "client" ? scope.clientId : null, i.places));
  const explorations = waiting.filter((e) => {
    if (!scope) return true;
    if (e.altitude === "product") return held!.has(e.attachId);
    return scope.kind === "client" && e.attachId === scope.clientId;
  });
  const needsYou: OverviewNow["needsYou"] = {
    count: items.length,
    kinds: INBOX_KINDS.flatMap((kind): OverviewNow["needsYou"]["kinds"] =>
      kind === "ask"
        ? [
            { kind, count: items.filter((i) => i.kind === kind && !i.clickOp).length },
            { kind: "click_op" as const, count: items.filter((i) => i.kind === kind && i.clickOp).length },
          ]
        : [{ kind, count: items.filter((i) => i.kind === kind).length }],
    ).filter((k) => k.count > 0),
    oldestAt: items.reduce<string | null>((a, i) => (a === null || i.at < a ? i.at : a), null),
    explorations: explorations.length,
  };

  const queued = scope ? scope.productIds.flatMap((id) => queueOf.get(id) ?? []) : queue.products;
  const sum = (f: (p: QueueProduct) => number, of: QueueProduct[] = queued) => of.reduce((n, p) => n + f(p), 0);
  const working: OverviewNow["working"] = {
    // Every working session, as the status bar counts them (AFK-1274).
    sessions: workingNow.filter((w) =>
      !scope ? true : w.productId ? held!.has(w.productId) : scope.kind === "client" && w.clientId === scope.clientId,
    ).length,
    live: scope ? sum((p) => p.live) : queue.live,
    // The one cell's ceiling off a hub (AFK-1188); a hub's cells have no count.
    cap: scope ? null : (queue.cells.length === 1 ? queue.cells[0].ceiling : null),
    since: queued.reduce<string | null>((a, p) => (p.liveSince && (a === null || p.liveSince < a) ? p.liveSince : a), null),
    ...queueAt(scope, queue.cells, clients),
  };
  const ready = { ...readyOf(queue, queued, scope === null, limits, cellsOf(names, clients), pools), upNext: upNextCount(upNext, scope ? scope.productIds : null) };

  const delivered = deliveredSince.filter((d) => owned(d.productId));
  const lastLanding = landed.at(-1);
  const lastDelivery = delivered.at(-1);
  const landingAt = lastLanding?.endedAt ?? null;
  const deliveryAt = lastDelivery?.finishedAt ?? null;
  const landedToday: OverviewNow["landedToday"] = {
    since,
    landings: landed.length,
    deliveries: delivered.length,
    last:
      lastLanding && landingAt && (!deliveryAt || landingAt >= deliveryAt)
        ? { kind: "landing", ref: lastLanding.ref, productId: lastLanding.productId, repo: lastLanding.repo, at: landingAt }
        : lastDelivery && deliveryAt
          ? { kind: "delivery", ref: null, productId: lastDelivery.productId, target: lastDelivery.target, at: deliveryAt }
          : null,
  };

  /* ---- This week ---- */
  const week = weekOf(minute, scope, held, nowIso, accountFor, ceiling);

  /* ---- below the bands ---- */
  const countsOf = (productIds: string[], clientId: string | null): OverviewCounts => {
    const qs = productIds.flatMap((id) => queueOf.get(id) ?? []);
    const mine = new Set(productIds);
    return {
      // A row counts what is owned there (`switcherCounts`): an unowned item lights no row, and a client's own item its client's (AFK-2031).
      // A team's item counts too on each product row it lists at (AFK-14296), and once on its client's.
      needsYou: inbox.filter((i) => (i.productId !== null ? mine.has(i.productId) : clientId !== null ? i.clientId === clientId : !!i.places?.some((p) => mine.has(p)))).length,
      // The tile's working sessions, by where each runs (AFK-1336): a client's row
      // counts its client-wide ones too, a product's row only its own.
      working: workingNow.filter((w) => (clientId ? w.clientId === clientId : w.productId !== null && mine.has(w.productId))).length,
      ready: sum((p) => p.queued, qs),
      weekUsd: null,
      weekSince: null,
    };
  };
  const weekUsdOf = (level: { kind: "client" | "product"; id: string }, productIds: string[]) => {
    const windows = minute.accounts[accountFor(level)];
    const w = windows ? runningWindow(windows, nowIso) : null;
    return w
      ? { weekUsd: windowUsd(w, productIds, level.kind === "client" ? level.id : null), weekSince: w.startsAt }
      : { weekUsd: null, weekSince: null };
  };

  // A product's Overview lists no epics (AFK-6134): Plan is the one list of them.
  let below: OverviewRead["below"] = { kind: "none" };
  if (!scope) {
    const rows: OverviewClientRow[] = [];
    for (const c of clients) {
      const ids = live.filter((p) => p.clientId === c.id).map((p) => p.id);
      rows.push({
        id: c.id,
        name: c.name,
        slug: c.slug,
        products: ids.length,
        ...countsOf(ids, c.id),
        ...weekUsdOf({ kind: "client", id: c.id }, ids),
      });
    }
    below = { kind: "clients", clients: rows };
  } else if (scope.kind === "client") {
    const rows: OverviewProductRow[] = [];
    for (const p of products) {
      rows.push({
        id: p.id,
        name: p.name,
        slug: p.slug,
        archived: false,
        ...countsOf([p.id], null),
        ...weekUsdOf({ kind: "product", id: p.id }, [p.id]),
      });
    }
    // A product another team runs reads what afk has asked of it, in place of figures afk's own work makes (AFK-2661).
    for (const row of rows) {
      if (!unmanaged.includes(row.id)) continue;
      row.managed = false;
      row.asked = asked.get(row.id) ?? { open: 0, noReply: 0 };
    }
    rows.sort((a, b) => a.name.localeCompare(b.name));
    // Archived ones after.
    const archived = names
      .filter((p) => p.clientId === scope.clientId && p.status === "archived")
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p): OverviewProductRow => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        archived: true,
        ...(p.managed === false ? { managed: false as const } : {}),
        needsYou: 0,
        working: 0,
        ready: 0,
        weekUsd: null,
        weekSince: null,
      }));
    below = { kind: "products", products: [...rows, ...archived] };
  }

  return {
    scope: scope
      ? {
          kind: scope.kind,
          id: scope.kind === "client" ? scope.clientId : scope.productIds[0],
          name: scope.name,
        }
      : { kind: "all" },
    now: { needsYou, working, ready, landedToday },
    week,
    worthALook,
    below,
  };
}

/** Each product with its cell as `cellOfProduct` reads it on a hub: its client's (AFK-11293). */
function cellsOf<P extends { clientId: string }>(names: P[], clients: { id: string; cellId?: string | null }[]): (P & { cellId: string | null })[] {
  const cellOfClient = new Map(clients.map((c) => [c.id, c.cellId ?? null]));
  return names.map((p) => ({ ...p, cellId: cellOfClient.get(p.clientId) ?? null }));
}

/**
 * Each cell paused, or at its ceiling (AFK-1188), with what of the scope
 * waits in it (AFK-11293): off a hub all of it, in the one local cell; on
 * one, its products whose client the cell serves, less their stalled todos.
 * A cell with none waiting holds nothing.
 */
function cellHolds(cells: QueueCell[], queued: QueueProduct[], waiting: number, names: { id: string; cellId: string | null }[]): ReadyHold[] {
  const local = cells.some((c) => c.kind === "local");
  const cellOf = (productId: string) => names.find((p) => p.id === productId)?.cellId ?? null;
  const waitingIn = (cellId: string) => (local ? waiting : queued.filter((p) => cellOf(p.productId) === cellId).reduce((n, p) => n + p.queued - p.stalled, 0));
  const holds: ReadyHold[] = [];
  for (const cell of cells) {
    const count = waitingIn(cell.id);
    if (count <= 0) continue;
    if (cell.pause) holds.push({ kind: "paused", count, cell: cell.name });
    else if (cell.ceiling === 0) holds.push({ kind: "no-room", count, cell: cell.name });
    else if (cell.ceiling !== null && cell.live >= cell.ceiling) holds.push({ kind: "cap", count, live: cell.live, cap: cell.ceiling, cell: cell.name });
  }
  return holds;
}

/** Room on a pool's accounts kept for the sessions running there (AFK-12491), once per reason, with what of it could start. */
function roomKeptHolds(queued: QueueProduct[]): ReadyHold[] {
  const kept = new Map<string, number>();
  for (const p of queued) {
    const n = p.queued - p.stalled;
    if (p.roomKept && n > 0) kept.set(p.roomKept.line, (kept.get(p.roomKept.line) ?? 0) + n);
  }
  return [...kept].map(([line, count]) => ({ kind: "room-kept", count, line }));
}

/** Ready at the scope: how many, what holds them, and with nothing held the next. */
function readyOf(
  queue: QueueStatus,
  queued: QueueProduct[],
  all: boolean,
  limits: AccountLimitStatus[],
  names: { id: string; name: string; clientId: string; cellId: string | null }[],
  pools: PoolWorld,
): OverviewNow["ready"] {
  const count = all ? queue.queued : queued.reduce((n, p) => n + p.queued, 0);
  const name = (id: string) => names.find((p) => p.id === id)?.name ?? "Unknown product";
  const holds: ReadyHold[] = [];
  const stalled = queued.reduce((n, p) => n + p.stalled, 0);
  const waiting = count - stalled;
  // The meter guard (AFK-1946), once per line, with what of it could start,
  // and its tier-1 upkeep that started anyway (AFK-3084), which it names
  // even with nothing else ready.
  const meters = new Map<string, { count: number; started: string[] }>();
  const meterOf = (line: string) => meters.get(line) ?? meters.set(line, { count: 0, started: [] }).get(line)!;
  if (count > 0) for (const p of queued.filter((p) => p.meterHold && p.queued - p.stalled > 0)) meterOf(p.meterHold!).count += p.queued - p.stalled;
  for (const p of queued) if (p.meterStarted) meterOf(p.meterStarted.line).started.push(...p.meterStarted.refs);
  const metered: ReadyHold[] = [...meters].map(([line, m]) => ({ kind: "meter", count: m.count, line, ...(m.started.length > 0 ? { started: m.started } : {}) }));
  if (count === 0) holds.push(...metered);
  if (count > 0) {
    holds.push(...cellHolds(queue.cells, queued, waiting, names));
    // Each wholly held pool (AFK-2754), by the level whose pool it is, with
    // what of it could start, since its stalled todos are the stalled hold's
    // (AFK-11293). A
    // pool of one reads as its account always has; a pool of several says
    // its own line, naming the account that comes back first.
    const byPool = new Map<string, { accountId: string; name: string; count: number; stop: string | null; resetsAt: string | null }>();
    for (const p of queued.filter((p) => p.accountAtLimit && p.queued - p.stalled > 0)) {
      const pool = pools.poolOf({ kind: "product", id: p.productId });
      const key = pool.from.kind === "all" ? "all" : `${pool.from.kind}:${pool.from.id}`;
      const pick = pools.pickAt(pool.level);
      const backAt = pools.backAt(pool.level);
      const first = (!pick.account && pick.passed.find((x) => x.until === backAt)) || pick.passed[0];
      // A paid account's own line (AFK-840), or a pool's: its spent budget, its provider's stop, or all out of room.
      const said = p.accountStop && (p.accountStop !== WINDOW_STOP_LINE || pool.members.length > 1) ? p.accountStop : null;
      const lead = first ? { id: first.accountId, name: first.accountName } : (pool.members[0]?.account ?? { id: "", name: pools.nameOf(pool.from) });
      const a = byPool.get(key) ?? { accountId: lead.id, name: lead.name, count: 0, stop: said, resetsAt: first?.until ?? null };
      a.count += p.queued - p.stalled;
      byPool.set(key, a);
    }
    for (const a of byPool.values()) {
      // Named as the status bar's gauge names it.
      const gauge = limits.find((l) => l.accountId === a.accountId);
      holds.push({ kind: "account", count: a.count, accountId: a.accountId, accountName: gauge?.accountName ?? a.name, resetsAt: a.resetsAt ?? gauge?.week?.resetsAt ?? null, ...(a.stop ? { stop: a.stop } : {}) });
    }
    const heldForAccount = queued.filter((p) => p.accountHeld > 0);
    if (heldForAccount.length > 0) {
      holds.push({
        kind: "holder",
        count: heldForAccount.reduce((n, p) => n + p.accountHeld, 0),
        products: heldForAccount.map((p) => ({ productId: p.productId, name: name(p.productId) })),
      });
    }
    // A product whose next start waits on its pace (AFK-1266): what of it
    // could start, since its stalled todos are counted as stalled.
    const paced = queued.filter((p) => p.paceHold && p.queued - p.stalled > 0);
    if (paced.length > 0) {
      holds.push({
        kind: "pace",
        count: paced.reduce((n, p) => n + p.queued - p.stalled, 0),
        products: paced.map((p) => ({ productId: p.productId, name: name(p.productId), line: p.paceHold! })),
      });
    }
    // The meter guard (AFK-1946): a client's subscriptions running low (AFK-8265), once per line, with what of it could start;
    // then room on a pool's accounts kept for the sessions running there (AFK-12491), after the guard as admission meets it.
    holds.push(...metered, ...roomKeptHolds(queued));
    // A cell placed by Kubernetes holding new Dos for room (AFK-4037), once per cell, with what of it could start.
    const rooms = new Map<string, { cell: string; ahead: number; count: number }>();
    for (const p of queued.filter((p) => p.roomHold && p.queued - p.stalled > 0)) {
      const r = rooms.get(p.roomHold!.cellId) ?? { cell: p.roomHold!.cell, ahead: p.roomHold!.ahead, count: 0 };
      r.count += p.queued - p.stalled;
      rooms.set(p.roomHold!.cellId, r);
    }
    for (const r of rooms.values()) holds.push({ kind: "room", count: r.count, cell: r.cell, ahead: r.ahead });
    // A product over its spend ceiling, with what of it could start (AFK-11293).
    const over = queued.filter((p) => p.overCeiling && p.queued - p.stalled > 0);
    if (over.length > 0) {
      holds.push({
        kind: "ceiling",
        count: over.reduce((n, p) => n + p.queued - p.stalled, 0),
        products: over.map((p) => ({ productId: p.productId, name: name(p.productId) })),
      });
    }
    if (stalled > 0) holds.push({ kind: "stalled", count: stalled, on: all ? queue.stalledOn : [] });
  }
  // What the sweep takes first at this scope, and where that product's
  // order runs out (AFK-1184): the one list across products says which.
  const first = queued.filter((p) => p.next).sort((a, b) => a.next!.at - b.next!.at)[0] ?? null;
  // A meter hold that only names what started anyway holds nothing (AFK-3084).
  const next = holds.some((h) => h.count > 0) ? null : (first?.next?.ref ?? null);
  // Where the order runs out: the next todo's product's, else the scope's
  // one product with an order, else none.
  const withRunOut = first?.runOutAt ? first : queued.find((p) => p.runOutAt !== null) ?? null;
  const runOut = withRunOut?.runOutAt ? { at: withRunOut.runOutAt, productName: name(withRunOut.productId) } : null;
  return { count, held: holds, next, runOut };
}

/** This week at the scope, cut from the minute's rows. */
function weekOf(
  minute: OverviewMinute,
  scope: OverviewScope | null,
  held: Set<string> | null,
  nowIso: string,
  accountFor: (level: { kind: "client" | "product"; id: string }) => string,
  ceiling: Awaited<ReturnType<OverviewDeps["getSpendCeiling"]>> | null,
): OverviewWeek {
  const mine = <T extends { productId: string }>(r: T) => !held || held.has(r.productId);
  const weeks = minute.mondays.map((_, i) => i);
  const ends = minute.ends.filter(mine);
  const done = minute.done.filter(mine);
  let spend: OverviewWeek["spend"] = null;
  if (scope?.kind === "product") {
    const productId = scope.productIds[0];
    const windows = minute.accounts[accountFor({ kind: "product", id: productId })] ?? [];
    spend = {
      windows: windows
        .filter((w) => w.startsAt <= nowIso)
        .map((w) => ({ startsAt: w.startsAt, resetsAt: w.resetsAt, usd: windowUsd(w, [productId], null) })),
      ceiling: ceiling && ceiling.capUsd !== null ? { capUsd: ceiling.capUsd, readingUsd: ceiling.readingUsd } : null,
    };
  }
  return {
    computedAt: minute.computedAt,
    mondays: minute.mondays,
    handsOff: weeks.map((i) => {
      const ended = ends.filter((e) => e.week === i);
      return { ended: ended.length, handsOff: ended.filter((e) => e.handsOff).length };
    }),
    leadTime: weeks.map((i) => {
      const led = done.filter((t) => t.week === i && t.leadMs !== null).map((t) => t.leadMs!);
      return { ms: median(led), count: led.length };
    }),
    startToClose: weeks.map((i) => {
      const spans = done.filter((t) => t.week === i && t.startToCloseMs !== null).map((t) => t.startToCloseMs!);
      return { ms: median(spans), count: spans.length };
    }),
    costPerDone: weeks.map((i) => {
      const costs = done.filter((t) => t.week === i && t.costUsd !== null).map((t) => t.costUsd!);
      return { usd: median(costs), count: costs.length };
    }),
    spend,
  };
}

const LOOK_ORDER: LookItem["kind"][] = ["account", "landing", "delivery", "finding", "checkout"];

/** Each repo's newest finished landing, read once for every product rather than once a product (AFK-981), by product and repo. */
function settledByRepo(landings: Landing[]): Map<string, Landing> {
  return new Map(landings.map((l) => [`${l.productId}/${l.repoName}`, l]));
}

/** The settled landings that failed, each in a repo of the scope's products, unless its Do is asking you about it. */
function failedLandings(products: Product[], settled: Map<string, Landing>, asking: Set<string>): string[] {
  return products.flatMap((p) =>
    p.repos.flatMap((repo) => {
      const l = settled.get(`${p.id}/${repo.name}`);
      return l && l.state === "failed" && !asked(l, asking) ? [l.id] : [];
    }),
  );
}

/** The conditions at the scope, each with when it began; none is "All quiet". */
function lookOf(
  q: {
    products: Product[];
    limits: AccountLimitStatus[];
    queue: QueueStatus;
    scope: OverviewScope | null;
    asking: Set<string>;
    minute: OverviewMinute;
    pools: PoolWorld;
    settled: Map<string, Landing>;
    /** Each target's newest delivery, read once for every product (AFK-981). */
    latest: Delivery[];
    /** The checks of the failed landings among `settled` (`failedLandings`). */
    runs: CheckRun[];
    findings: LookItem[];
  },
): LookItem[] {
  const out: LookItem[] = [];

  // A Claude account at 95% or more of its week: at All every one, else
  // those in the scope's pool (AFK-2754). What it holds is the work whose
  // whole pool, with it in, is held, named by that pool and when it's back.
  const scopeLevel = q.scope ? (q.scope.kind === "product" ? { kind: "product" as const, id: q.scope.productIds[0] } : { kind: "client" as const, id: q.scope.clientId }) : null;
  const accountIds = scopeLevel ? new Set(q.pools.poolOf(scopeLevel).members.map((m) => m.account.id)) : null;
  for (const l of q.limits) {
    const percent = l.week?.utilization ?? null;
    if (percent === null || percent < ACCOUNT_LOOK_PERCENT) continue;
    if (accountIds && !accountIds.has(l.accountId)) continue;
    let heldBy = 0;
    let pool: { name: string; backAt: string | null } | null = null;
    for (const p of q.queue.products) {
      if (!p.accountAtLimit || !q.products.some((x) => x.id === p.productId)) continue;
      const view = q.pools.poolOf({ kind: "product", id: p.productId });
      if (!view.members.some((m) => m.account.id === l.accountId)) continue;
      heldBy += p.queued;
      if (view.members.length > 1) pool ??= { name: q.pools.nameOf(view.from), backAt: q.pools.backAt(view.level) };
    }
    out.push({
      kind: "account",
      key: `account:${l.accountId}`,
      since: null,
      href: ACCOUNTS_HREF,
      accountId: l.accountId,
      accountName: l.accountName,
      percent,
      resetsAt: l.week?.resetsAt ?? null,
      held: heldBy,
      ...(l.provider === "kiro" ? { credits: true as const } : {}),
      ...(pool ? { pool } : {}),
    });
  }

  const settled = q.settled;
  const delivered = new Map<string, Delivery[]>();
  for (const d of q.latest) delivered.set(d.productId, [...(delivered.get(d.productId) ?? []), d]);
  const checksOf = new Map<string, CheckRun[]>();
  for (const c of q.runs) if (c.landingId) checksOf.set(c.landingId, [...(checksOf.get(c.landingId) ?? []), c]);

  for (const product of q.products) {
    const href = productHref(product.slug);
    const base = { productId: product.id, productName: product.name, href };

    // A repo whose latest landing failed its checks, unless its Do is asking you about it.
    for (const repo of product.repos) {
      const landing = settled.get(`${product.id}/${repo.name}`);
      if (!landing || landing.state !== "failed" || asked(landing, q.asking)) continue;
      // A skipped check (AFK-2435) never ran, and a stopped one (AFK-2483) was
      // ended by another's failure: neither failed, nor is one of those checked.
      // Only its last attempt's runs are its own (AFK-8241): one set aside ran on a base that moved.
      const checks = ownRuns(landing, checksOf.get(landing.id) ?? []).filter((c) => checkColumn(c.state) !== "not_run");
      const failed = checks.filter((c) => failedOrLost(c.state)).length;
      if (failed === 0) continue;
      out.push({
        ...base,
        kind: "landing",
        key: `landing:${landing.id}`,
        since: landing.endedAt ?? landing.createdAt,
        repo: repo.name,
        ref: landing.ref,
        failed,
        checks: checks.length,
      });
    }

    // A delivery target whose last delivery failed, or was interrupted (a restart, or nothing of it ran), unless its session is asking you.
    for (const d of delivered.get(product.id) ?? []) {
      if ((d.state !== "failed" && d.state !== "interrupted") || asked(d, q.asking)) continue;
      out.push({
        ...base,
        kind: "delivery",
        key: `delivery:${d.id}`,
        since: d.finishedAt ?? d.createdAt,
        target: d.target,
        version: d.version,
        ...(d.state === "interrupted" ? { interrupted: true as const } : {}),
      });
    }

    // A product with no checkout yet. One another team runs never gets one:
    // afk reads it through a mirror (AFK-2651), so it never shows here (AFK-6212).
    if (product.managed && !product.workspaceReady) {
      out.push({ ...base, kind: "checkout", key: `checkout:${product.id}`, since: product.createdAt });
    }
  }

  out.push(...q.findings);
  const reading = (l: LookItem) => (l.kind === "finding" ? FINDING_ORDER.indexOf(l.reading) : 0);
  return out.sort(
    (a, b) =>
      LOOK_ORDER.indexOf(a.kind) - LOOK_ORDER.indexOf(b.kind) || reading(a) - reading(b) || (b.since ?? "").localeCompare(a.since ?? ""),
  );
}

/** Whether the session behind a condition has an open Inbox item: its owner has asked, so it is a request now. */
function asked(thing: Pick<Landing | Delivery, "sessionId">, asking: Set<string>): boolean {
  return thing.sessionId !== null && asking.has(thing.sessionId);
}
