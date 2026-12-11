import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpNextCounts } from "./up-next";
import { openStore } from "./store";
import { type InboxItem } from "./domain/activity";
import { type QueueProduct, type QueueStatus, type AccountLimitStatus } from "./domain/chrome-status";
import { type A11yCheck, type BoardFlag, type BrowserFlag, type LandingFlag, type LookItem, type RouteFlag, type StallSpell } from "./domain/delivery-chains";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { landingsIn } from "./line-speed";
import { buildMetricsScreen } from "./metrics-screen";
import { forgetMetricsKept } from "./metrics-kept";
import { buildOverview, needsYouItems, type OverviewDeps, type OverviewScope } from "./overview-read";
import type { QualityTargets } from "./quality-target-types";
import type { ReadingName } from "./findings";
import { TARGETS } from "./route-timings";
import { computeOverviewMinute, type OverviewMinute } from "./overview-minute";
import { buildSpendScreen, type SpendScreenDeps } from "./spend-screen";
import { monthBounds, monthKeyOf } from "./budget-periods";
import { TEST_DB } from "./store/test-store";
import { readPools } from "./pool-read";
import { itemSessions, summaryOf } from "./inbox";
import { countStatements } from "./store/connection";

/**
 * Overview's read (AFK-979) over a board of its own: real clients, products,
 * landings, deliveries and epics in a store, and the live parts — the Inbox,
 * the Ready queue, the accounts' gauges, the runs and the minute's rows —
 * handed over as values, so each test says exactly what the platform holds.
 */

/** The one cell off a hub, M5, of this ceiling (AFK-1188). */
const m5 = (ceiling: number, live: number, pause: QueueStatus["cells"][number]["pause"] = null) => [
  { id: "local", name: "M5", kind: "local" as const, ceiling, live, pause },
];

const QUIET_QUEUE: QueueStatus = {
  cells: m5(4, 0),
  live: 0,
  queued: 0,
  stalledOn: [],
  heldForAccount: [],
  heldForAccountProducts: [],
  products: [],
  held: [],
};

const EMPTY_MINUTE: OverviewMinute = {
  computedAt: "2026-10-14T11:59:00.000Z",
  mondays: ["2026-09-07", "2026-09-14", "2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12"],
  ends: [],
  done: [],
  accounts: {},
};


function item(over: Partial<InboxItem>): InboxItem {
  return {
    key: `k${Math.random()}`,
    kind: "question",
    ref: null,
    title: "t",
    product: null,
    client: null,
    from: { lead: "x", trail: null },
    subject: "s",
    snippet: "",
    count: 1,
    at: "2026-10-14T10:00:00.000Z",
    due: null,
    unblocks: [],
    behind: 0,
    unread: true,
    settled: null,
    ...over,
  };
}

function queued(productId: string, over: Partial<QueueProduct> = {}): QueueProduct {
  return { productId, queued: 0, stalled: 0, live: 0, liveSince: null, next: null, runOutAt: null, accountAtLimit: false, accountHeld: 0, overCeiling: false, ...over };
}

async function board() {
  // Every repo is checked out but one named "missing" (`workspaceReady`).
  const store = openStore(TEST_DB, { repoStat: (p) => !p.endsWith("/missing") });
  const squad = await store.createClient(`Squad ${Math.random()}`);
  const acme = await store.createClient(`Acme ${Math.random()}`);
  const afk = await store.createProduct(`afk ${Math.random()}`, { clientId: squad.id });
  const shop = await store.createProduct(`acme-shop ${Math.random()}`, { clientId: acme.id });
  const platform = await store.createProduct(`platform ${Math.random()}`, { clientId: acme.id });
  const old = await store.createProduct(`old ${Math.random()}`, { clientId: acme.id });
  await store.setProductStatus(old.id, "archived");
  await store.createProductRepo(afk.id, "afk");
  await store.createProductRepo(shop.id, "shop");
  await store.createProductRepo(platform.id, "missing");

  const state = {
    inbox: [] as InboxItem[],
    explorations: [] as { altitude: "product" | "client"; attachId: string }[],
    queue: { ...QUIET_QUEUE },
    upNext: { startable: {}, cells: {} } as UpNextCounts,
    working: [] as { productId: string | null; clientId: string | null }[],
    limits: [] as AccountLimitStatus[],
    minute: EMPTY_MINUTE,
    routeFlags: [] as RouteFlag[],
    routeTargets: TARGETS as QualityTargets,
    a11yCheck: null as A11yCheck | null,
    boardFlags: [] as BoardFlag[],
    browserFlags: [] as BrowserFlag[],
    landingFlags: [] as LandingFlag[],
    stallSpells: [] as StallSpell[],
    asked: new Map<string, { open: number; noReply: number }>(),
    askedFor: [] as string[][],
  };
  const ours = new Set([afk.id, shop.id, platform.id]);
  const deps: OverviewDeps = {
    ...store,
    // The shared test store holds other tests' boards: this one sees its own.
    listClients: async () => (await store.listClients()).filter((c) => c.id === squad.id || c.id === acme.id),
    listProductNames: async () => (await store.listProductNames()).filter((p) => ours.has(p.id) || p.id === old.id),
    products: async () => (await store.listProductsWithContext("active")).filter((p) => ours.has(p.id)),
    landedWindow: async (window, scope) => (await store.landedWindow(window, scope)).filter((l) => ours.has(l.productId)),
    deliveriesDeliveredSince: async (since) => (await store.deliveriesDeliveredSince(since)).filter((d) => ours.has(d.productId)),
    // As the chrome's summary carries each open item (AFK-2107).
    inbox: async () => state.inbox.map((i) => ({ kind: i.kind, ...(i.ask?.todo.clickOp ? { clickOp: true as const } : {}), at: i.at, productId: i.product?.id ?? null, clientId: i.client?.id ?? null, sessions: itemSessions(i) })),
    explorations: async (inInbox) => state.explorations.filter((e) => !inInbox.has(e.attachId)),
    queue: async () => state.queue,
    upNext: async () => state.upNext,
    working: async () => state.working,
    limits: async () => state.limits,
    pools: () => readPools(Date.now(), { store }),
    minute: async () => state.minute,
    routeFlags: async () => state.routeFlags,
    // The board's routes are afk's: here, this board's own afk product.
    routeProduct: (products) => products.find((p) => p.id === afk.id) ?? null,
    routeTargets: async () => state.routeTargets,
    a11yCheck: async () => state.a11yCheck,
    boardFlags: async () => state.boardFlags,
    browserFlags: async () => state.browserFlags,
    landingFlags: async () => state.landingFlags,
    stallSpells: async (since) => state.stallSpells.filter((s) => s.lastAt >= since),
    askedOfTeams: async (ids) => {
      state.askedFor.push(ids);
      return new Map([...state.asked].filter(([id]) => ids.includes(id)));
    },
  };
  const scopes = {
    squad: { kind: "client", name: squad.name, clientId: squad.id, productIds: [afk.id] } satisfies OverviewScope,
    acme: { kind: "client", name: acme.name, clientId: acme.id, productIds: [shop.id, platform.id] } satisfies OverviewScope,
    afk: { kind: "product", name: afk.name, clientId: squad.id, productIds: [afk.id] } satisfies OverviewScope,
    shop: { kind: "product", name: shop.name, clientId: acme.id, productIds: [shop.id] } satisfies OverviewScope,
  };
  const read = (scope: OverviewScope | null = null, now = new Date().toISOString()) => buildOverview(deps, { scope, now });
  return { store, deps, state, read, scopes, squad, acme, afk, shop, platform, old, ours };
}

/**
 * Each dep's round when `read` runs with every dep held (AFK-3278): an
 * answer is handed back only once every dep then in flight has answered, so
 * a dep that waits behind another's answer is read in a later round, and a
 * read that needs no other's answer but is awaited behind one reads past
 * round 0. A dep read twice keeps its latest round.
 */
async function roundsOf(deps: OverviewDeps, read: (deps: OverviewDeps) => Promise<unknown>): Promise<Record<string, number>> {
  const rounds: Record<string, number> = {};
  let round = 0;
  let inFlight = 0;
  let held: (() => void)[] = [];
  const wrapped = Object.fromEntries(
    Object.entries(deps).map(([name, dep]) => [
      name,
      typeof dep !== "function"
        ? dep
        : (...args: unknown[]) => {
            const out = (dep as (...a: unknown[]) => unknown)(...args);
            if (!(out instanceof Promise)) return out;
            rounds[name] = round;
            inFlight++;
            return new Promise((resolve, reject) => {
              out.then(
                (v) => (inFlight--, held.push(() => resolve(v))),
                (e) => (inFlight--, held.push(() => reject(e))),
              );
            });
          },
    ]),
  ) as unknown as OverviewDeps;
  let done = false;
  const reading = read(wrapped).finally(() => (done = true));
  for (;;) {
    // Wait until every dep in flight has answered and nothing new starts.
    do await new Promise((r) => setImmediate(r));
    while (inFlight > 0);
    if (done) break;
    expect(held.length, "a read that waits on nothing held").toBeGreaterThan(0);
    round++;
    const release = held;
    held = [];
    for (const r of release) r();
  }
  await reading;
  return rounds;
}

/**
 * The deps `read` reads while `hold`'s answer is kept back (AFK-3278): every
 * other answers as it comes, and once nothing else is in flight `hold` is
 * answered. A read that needs no answer of `hold`'s but waits behind it,
 * as behind a `Promise.all` that holds it, is missing.
 */
async function readWhileHeld(deps: OverviewDeps, read: (deps: OverviewDeps) => Promise<unknown>, hold: string): Promise<Set<string>> {
  const called = new Set<string>();
  let inFlight = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const wrapped = Object.fromEntries(
    Object.entries(deps).map(([name, dep]) => [
      name,
      typeof dep !== "function"
        ? dep
        : (...args: unknown[]) => {
            const out = (dep as (...a: unknown[]) => unknown)(...args);
            if (!(out instanceof Promise)) return out;
            called.add(name);
            if (name === hold) return out.then(async (v) => (await gate, v));
            inFlight++;
            return out.finally(() => inFlight--);
          },
    ]),
  ) as unknown as OverviewDeps;
  const reading = read(wrapped);
  do await new Promise((r) => setImmediate(r));
  while (inFlight > 0);
  const before = new Set(called);
  release();
  await reading;
  return before;
}

/** One reading's findings on Worth a look at a scope: every reading's in the one shape (AFK-2685). */
async function found(b: Awaited<ReturnType<typeof board>>, scope: OverviewScope | null, reading: ReadingName) {
  return (await b.read(scope)).worthALook.filter((l): l is Extract<LookItem, { kind: "finding" }> => l.kind === "finding" && l.reading === reading);
}

describe("Overview's read (AFK-979)", () => {
  it("reads All quiet on a quiet board, and names what's next where nothing holds the queue", async () => {
    const b = await board();
    b.state.queue = { ...QUIET_QUEUE, queued: 2, products: [queued(b.afk.id, { queued: 2, next: { ref: "AFK-7", at: 3 } })] };
    // Run "web" fixed later: everything up, and platform's missing checkout is a condition, so leave it out.
    const r = await b.read(b.scopes.squad);
    expect(r.worthALook).toEqual([]);
    expect(r.now.needsYou).toEqual({ count: 0, kinds: [], oldestAt: null, explorations: 0 });
    expect(r.now.ready).toEqual({ count: 2, held: [], next: "AFK-7", runOut: null, upNext: 0 });

    // Where the next todo's product has a pace, its order's run-out comes with it (AFK-1184).
    b.state.queue = {
      ...QUIET_QUEUE,
      queued: 2,
      products: [queued(b.afk.id, { queued: 2, next: { ref: "AFK-7", at: 0 }, runOutAt: "2026-10-19T12:00:00.000Z" })],
    };
    expect((await b.read(b.scopes.squad)).now.ready.runOut).toEqual({ at: "2026-10-19T12:00:00.000Z", productName: b.afk.name });
  });

  it("counts Up next at the scope: what could start there, at most its cells' slots plus two (AFK-3593)", async () => {
    const b = await board();
    // afk runs in a cell of 3 slots; shop and platform share one of 2.
    b.state.upNext = {
      startable: { [b.afk.id]: 7, [b.shop.id]: 1, [b.platform.id]: 4 },
      cells: {
        [b.afk.id]: { name: "M5", slots: 3 },
        [b.shop.id]: { name: "Acme cell", slots: 2 },
        [b.platform.id]: { name: "Acme cell", slots: 2 },
      },
    };
    // More could start than the slots plus two: the column's length.
    expect((await b.read(b.scopes.afk)).now.ready.upNext).toBe(5);
    expect((await b.read(b.scopes.squad)).now.ready.upNext).toBe(5);
    // Two products in one cell count its slots once: 2 + 2, of 5 that could start.
    expect((await b.read(b.scopes.acme)).now.ready.upNext).toBe(4);
    // Fewer than the slots could start: the count says so.
    expect((await b.read(b.scopes.shop)).now.ready.upNext).toBe(1);
    // All: both cells, 3 + 2 + 2.
    expect((await b.read()).now.ready.upNext).toBe(7);
  });

  it("counts Needs you as the Inbox does at each scope, by kind, with the oldest wait and the explorations apart", async () => {
    const b = await board();
    const on = (p: { id: string; name: string }) => ({ id: p.id, name: p.name });
    b.state.inbox = [
      item({ kind: "question", product: on(b.afk), at: "2026-10-14T09:00:00.000Z" }),
      item({ kind: "question", product: on(b.afk), count: 3 }),
      item({ kind: "ask", product: on(b.shop), at: "2026-10-13T08:00:00.000Z" }),
      item({ kind: "amendment", product: on(b.platform) }),
      item({ kind: "stuck", product: on(b.afk), stuck: { why: "parked", sessionId: "s-stuck", todoId: null, live: false, href: null, lastSaid: null, line: null } }),
      // Unowned: shows at every scope, as the badge counts it.
      item({ kind: "alert", product: null, alert: { id: "vm-disk", body: [] } }),
    ];
    b.state.explorations = [
      { altitude: "product", attachId: b.afk.id },
      { altitude: "client", attachId: b.acme.id },
      { altitude: "product", attachId: b.shop.id },
    ];

    const all = await b.read();
    // One item per asker, as the badge counts: a question item standing for three questions is one.
    expect(all.now.needsYou).toEqual({
      count: 6,
      kinds: [
        { kind: "ask", count: 1 },
        { kind: "question", count: 2 },
        { kind: "amendment", count: 1 },
        { kind: "stuck", count: 1 },
        { kind: "alert", count: 1 },
      ],
      oldestAt: "2026-10-13T08:00:00.000Z",
      explorations: 3,
    });
    const squad = await b.read(b.scopes.squad);
    expect(squad.now.needsYou.count).toBe(4);
    expect(squad.now.needsYou.explorations).toBe(1);
    const acme = await b.read(b.scopes.acme);
    expect(acme.now.needsYou.count).toBe(3);
    // The client's own exploration and its products'.
    expect(acme.now.needsYou.explorations).toBe(2);
    const shop = await b.read(b.scopes.shop);
    expect(shop.now.needsYou.count).toBe(2);
    expect(shop.now.needsYou.explorations).toBe(1);
  });

  // AFK-2031: a client's own item (a client session's stuck row or question) counts as `inboxItemAt` places it.
  it("counts a client's own item at All, at its client and on All's row for it, and at none of its products", async () => {
    const b = await board();
    b.state.inbox = [item({ kind: "stuck", product: null, client: { id: b.acme.id, name: b.acme.name } })];
    const all = await b.read();
    expect(all.now.needsYou.count).toBe(1);
    const rows = all.below.kind === "clients" ? all.below.clients : [];
    expect(rows.find((r) => r.id === b.acme.id)).toMatchObject({ needsYou: 1 });
    expect(rows.filter((r) => r.id !== b.acme.id).every((r) => r.needsYou === 0)).toBe(true);
    expect((await b.read(b.scopes.acme)).now.needsYou.count).toBe(1);
    expect((await b.read(b.scopes.shop)).now.needsYou.count).toBe(0);
    expect((await b.read(b.scopes.squad)).now.needsYou.count).toBe(0);
  });

  it("counts every working session at each scope, with the Do slots and the cap at All only", async () => {
    const b = await board();
    b.state.queue = {
      ...QUIET_QUEUE,
      cells: m5(6, 3),
      live: 3,
      queued: 9,
      products: [
        queued(b.afk.id, { live: 2, liveSince: "2026-10-14T11:00:00.000Z", queued: 4, next: { ref: "AFK-2", at: 5 } }),
        queued(b.shop.id, { live: 1, liveSince: "2026-10-14T10:20:00.000Z", queued: 5, next: { ref: "SHOP-1", at: 2 } }),
      ],
    };
    // Two on afk (a Do and a role), one on the shop, and an exploration at Squad's own altitude (AFK-1274).
    b.state.working = [
      { productId: b.afk.id, clientId: b.squad.id },
      { productId: b.afk.id, clientId: b.squad.id },
      { productId: b.shop.id, clientId: b.acme.id },
      { productId: null, clientId: b.squad.id },
    ];
    const all = await b.read();
    expect(all.now.working).toEqual({ sessions: 4, live: 3, cap: 6, since: "2026-10-14T10:20:00.000Z" });
    expect(all.now.ready).toEqual({ count: 9, held: [], next: "SHOP-1", runOut: null, upNext: 0 });
    const squad = await b.read(b.scopes.squad);
    expect(squad.now.working).toEqual({ sessions: 3, live: 2, cap: null, since: "2026-10-14T11:00:00.000Z" });
    expect((await b.read(b.scopes.afk)).now.working.sessions).toBe(2);
    const acme = await b.read(b.scopes.acme);
    expect(acme.now.working.sessions).toBe(1);
    // The rows below count the same sessions (AFK-1336), so at All clients they add up to the tile,
    // and on a client's page to the tile less its client-wide ones, which no product row owns.
    const clientRows = all.below.kind === "clients" ? all.below.clients : [];
    expect(clientRows.map((r) => [r.id, r.working])).toEqual(expect.arrayContaining([[b.squad.id, 3], [b.acme.id, 1]]));
    expect(clientRows.reduce((n, r) => n + r.working, 0)).toBe(all.now.working.sessions);
    const productRows = (r: typeof squad) => (r.below.kind === "products" ? r.below.products : []);
    expect(productRows(squad).map((r) => [r.id, r.working])).toEqual([[b.afk.id, 2]]);
    expect(productRows(acme).reduce((n, r) => n + r.working, 0)).toBe(acme.now.working.sessions);
    expect(squad.now.ready).toEqual({ count: 4, held: [], next: "AFK-2", runOut: null, upNext: 0 });
  });

  it("says what holds Ready: the cell's ceiling, an account, a ceiling, a limit and needs", async () => {
    const b = await board();
    b.state.limits = [
      {
        accountId: "default",
        accountName: "Default",
        isDefault: true,
        week: { utilization: 100, resetsAt: "2026-10-16T09:00:00.000Z", stale: false, readAt: "2026-10-15T09:00:00.000Z" },
        fiveHour: null,
        todayUsd: 0,
        todayPercent: null,
        weekUsd: 0,
        approx: false,
      },
    ];
    b.state.queue = {
      ...QUIET_QUEUE,
      cells: m5(2, 2),
      live: 2,
      queued: 12,
      stalledOn: ["AFK-90"],
      products: [
        queued(b.afk.id, { live: 2, queued: 3, stalled: 1, next: { ref: "AFK-3", at: 1 } }),
        queued(b.shop.id, { queued: 5, accountAtLimit: true, overCeiling: true }),
      ],
    };
    const r = await b.read();
    expect(r.now.ready.next).toBeNull();
    expect(r.now.ready.held).toEqual([
      { kind: "cap", count: 11, live: 2, cap: 2, cell: "M5" },
      { kind: "account", count: 5, accountId: "default", accountName: "Default", resetsAt: "2026-10-16T09:00:00.000Z" },
      { kind: "ceiling", count: 5, products: [{ productId: b.shop.id, name: b.shop.name }] },
      { kind: "stalled", count: 1, on: ["AFK-90"] },
    ]);
    // At a client, only its own products' holds.
    const acme = await b.read(b.scopes.acme);
    expect(acme.now.ready.held.map((h) => h.kind)).toEqual(["cap", "account", "ceiling"]);
  });

  it("leaves a stalled todo to the stalled hold, never also the account's or the ceiling's (AFK-11293)", async () => {
    const b = await board();
    b.state.limits = [
      {
        accountId: "default",
        accountName: "Default",
        isDefault: true,
        week: { utilization: 100, resetsAt: "2026-10-16T09:00:00.000Z", stale: false, readAt: "2026-10-15T09:00:00.000Z" },
        fiveHour: null,
        todayUsd: 0,
        todayPercent: null,
        weekUsd: 0,
        approx: false,
      },
    ];
    b.state.queue = {
      ...QUIET_QUEUE,
      queued: 6,
      stalledOn: ["AFK-90"],
      products: [
        // At its account's limit and over its ceiling, one of its four stalled.
        queued(b.shop.id, { queued: 4, stalled: 1, accountAtLimit: true, overCeiling: true }),
        // Every queued todo stalled: it adds to neither.
        queued(b.platform.id, { queued: 2, stalled: 2, accountAtLimit: true, overCeiling: true }),
      ],
    };
    expect((await b.read(b.scopes.acme)).now.ready.held).toEqual([
      { kind: "account", count: 3, accountId: "default", accountName: "Default", resetsAt: "2026-10-16T09:00:00.000Z" },
      { kind: "ceiling", count: 3, products: [{ productId: b.shop.id, name: b.shop.name }] },
      { kind: "stalled", count: 3, on: [] },
    ]);
  });

  it("says a ceiling of 0 as a hold of its own, not a full cell (AFK-1111)", async () => {
    const b = await board();
    b.state.queue = {
      ...QUIET_QUEUE,
      cells: m5(0, 0),
      queued: 3,
      products: [queued(b.afk.id, { queued: 3, next: { ref: "AFK-3", at: 0 } })],
    };
    const r = await b.read();
    expect(r.now.ready.held).toEqual([{ kind: "no-room", count: 3, cell: "M5" }]);
  });

  it("says a product's pace holds its next start in place of naming it, and a product the pace doesn't hold reads as before (AFK-1266)", async () => {
    const b = await board();
    b.state.queue = {
      ...QUIET_QUEUE,
      queued: 4,
      products: [
        queued(b.afk.id, { queued: 3, stalled: 1, next: { ref: "AFK-7", at: 0 }, paceHold: "the last 7 days spent $840, a week at $120 a day" }),
        queued(b.shop.id, { queued: 1, next: { ref: "SHOP-2", at: 1 }, paceHold: null }),
      ],
    };
    const squad = await b.read(b.scopes.squad);
    expect(squad.now.ready.next).toBeNull();
    expect(squad.now.ready.held).toEqual([
      { kind: "pace", count: 2, products: [{ productId: b.afk.id, name: b.afk.name, line: "the last 7 days spent $840, a week at $120 a day" }] },
      { kind: "stalled", count: 1, on: [] },
    ]);
    // The product the pace doesn't hold names its next as before.
    expect((await b.read(b.scopes.acme)).now.ready).toEqual({ count: 1, held: [], next: "SHOP-2", runOut: null, upNext: 0 });
  });

  it("says a cell placed by Kubernetes holds new Dos for room, once per cell, with how many wait ahead (AFK-4037)", async () => {
    const b = await board();
    const room = { cellId: "cell-local", cell: "Local cell", ahead: 3 };
    b.state.queue = {
      ...QUIET_QUEUE,
      queued: 5,
      products: [
        queued(b.afk.id, { queued: 3, stalled: 1, next: { ref: "AFK-7", at: 0 }, roomHold: room }),
        queued(b.shop.id, { queued: 2, next: { ref: "SHOP-2", at: 1 }, roomHold: room }),
      ],
    };
    const squad = await b.read(b.scopes.squad);
    expect(squad.now.ready.next).toBeNull();
    expect(squad.now.ready.held).toEqual([
      { kind: "room", count: 2, cell: "Local cell", ahead: 3 },
      { kind: "stalled", count: 1, on: [] },
    ]);
    // All clients' Dos held in the one cell are one line.
    expect((await b.read()).now.ready.held).toContainEqual({ kind: "room", count: 4, cell: "Local cell", ahead: 3 });
  });

  it("counts a paused cell's hold from the todos waiting in it, never another cell's (AFK-11293)", async () => {
    const b = await board();
    // Two hosted cells: Squad serves squad's afk and runs; OVH serves acme's shop and platform and is paused.
    const cellOf: Record<string, string> = { [b.squad.id]: "cell-squad", [b.acme.id]: "cell-ovh" };
    b.deps.listClients = async () =>
      (await b.store.listClients()).filter((c) => cellOf[c.id]).map((c) => ({ ...c, cellId: cellOf[c.id] }));
    const pause = { strength: "todos" as const, at: "2026-11-04T18:37:00.000Z", by: "Laurence" };
    const cells: QueueStatus["cells"] = [
      { id: "cell-squad", name: "Squad", kind: "hosted", ceiling: null, live: 1, pause: null },
      { id: "cell-ovh", name: "OVH", kind: "hosted", ceiling: null, live: 0, pause },
    ];
    // The Held pill's flag for OVH, as `heldFlags` gives it: `waitingIn`,
    // the todos whose product's cell `cellOfProduct` says is OVH (on a hub,
    // the cell its client names; off one, the local cell). The two figures
    // differ by the cell's stalled todos, which the pill counts and Overview
    // leaves to the stalled hold, and by a due rest on a product over its
    // spend ceiling, which `queued` keeps and the pill leaves out.
    const pill = (waiting: number): QueueStatus["held"] => [{ kind: "paused", cell: "OVH", by: pause.by, at: pause.at, strength: pause.strength, live: 0, waiting }];
    b.state.queue = {
      ...QUIET_QUEUE,
      cells,
      live: 1,
      queued: 6,
      products: [
        queued(b.afk.id, { queued: 2, next: { ref: "AFK-7", at: 0 } }),
        queued(b.shop.id, { queued: 3, next: { ref: "SHOP-2", at: 1 } }),
        queued(b.platform.id, { queued: 1 }),
      ],
      held: pill(4),
    };
    const pausedIn = (r: Awaited<ReturnType<typeof b.read>>) => r.now.ready.held.filter((h) => h.kind === "paused");

    // Squad's todos all wait in the running cell: no pause holds them, and the line names the next.
    const squad = await b.read(b.scopes.squad);
    expect(squad.now.ready.held).toEqual([]);
    expect(squad.now.ready.next).toBe("AFK-7");
    // Acme's wait in the paused cell: the hold counts them alone, as the pill does.
    expect(pausedIn(await b.read(b.scopes.acme))).toEqual([{ kind: "paused", count: 4, cell: "OVH" }]);
    // All clients: OVH's hold counts its own waiting todos, not Squad's.
    const all = await b.read();
    expect(pausedIn(all)).toEqual([{ kind: "paused", count: 4, cell: "OVH" }]);
    expect(pausedIn(all)[0].count).toBe((b.state.queue.held[0] as { waiting: number }).waiting);

    // A stalled todo in each cell is the stalled hold's, never the pause's:
    // the paused hold leaves out only OVH's, and the stalled hold counts both.
    b.state.queue = {
      ...b.state.queue,
      queued: 8,
      products: [
        queued(b.afk.id, { queued: 3, stalled: 1, next: { ref: "AFK-7", at: 0 } }),
        queued(b.shop.id, { queued: 4, stalled: 1, next: { ref: "SHOP-2", at: 1 } }),
        queued(b.platform.id, { queued: 1 }),
      ],
      held: pill(5),
    };
    expect((await b.read(b.scopes.squad)).now.ready.held).toEqual([{ kind: "stalled", count: 1, on: [] }]);
    expect((await b.read(b.scopes.acme)).now.ready.held).toEqual([
      { kind: "paused", count: 4, cell: "OVH" },
      { kind: "stalled", count: 1, on: [] },
    ]);
    const stalledAll = await b.read();
    expect(pausedIn(stalledAll)).toEqual([{ kind: "paused", count: 4, cell: "OVH" }]);
    expect(stalledAll.now.ready.held).toContainEqual({ kind: "stalled", count: 2, on: [] });
  });

  it("says the meter guard holds a client's new starts, once for its products together (AFK-1946)", async () => {
    const b = await board();
    const line = "The Dev Squad's subscription is 12 points ahead of its week; new starts wait";
    b.state.queue = {
      ...QUIET_QUEUE,
      queued: 3,
      products: [
        queued(b.afk.id, { queued: 2, next: { ref: "AFK-7", at: 0 }, meterHold: line }),
        queued(b.shop.id, { queued: 1, next: { ref: "SHOP-2", at: 1 }, meterHold: line }),
      ],
    };
    expect((await b.read()).now.ready.held).toEqual([{ kind: "meter", count: 3, line }]);
  });

  it("says room kept on a pool's accounts once per reason, after the meter guard and before a cell's room (AFK-12491)", async () => {
    const b = await board();
    const guard = "The Dev Squad's subscription is 12 points ahead of its week; new starts wait";
    const R = "the room left on The Dev Squad's accounts is kept for the sessions running there";
    b.state.queue = {
      ...QUIET_QUEUE,
      queued: 4,
      products: [
        queued(b.afk.id, { queued: 2, next: { ref: "AFK-7", at: 0 }, roomKept: { level: "The Dev Squad", line: R } }),
        queued(b.shop.id, { queued: 1, next: { ref: "SHOP-2", at: 1 }, roomKept: { level: "The Dev Squad", line: R } }),
        queued(b.platform.id, { queued: 1, next: { ref: "PLAT-1", at: 2 }, meterHold: guard }),
      ],
    };
    expect((await b.read()).now.ready.held).toEqual([
      { kind: "meter", count: 1, line: guard },
      { kind: "room-kept", count: 3, line: R },
    ]);
  });

  it("names the tier-1 upkeep that started past the meter guard, even with nothing else ready (AFK-3084)", async () => {
    const b = await board();
    const line = "The Dev Squad's subscription is 12 points ahead of its week; new starts wait";
    b.state.queue = {
      ...QUIET_QUEUE,
      queued: 2,
      products: [queued(b.afk.id, { queued: 2, next: { ref: "AFK-7", at: 0 }, meterHold: line, meterStarted: { line, refs: ["AFK-3008"] } })],
    };
    expect((await b.read()).now.ready.held).toEqual([{ kind: "meter", count: 2, line, started: ["AFK-3008"] }]);
    b.state.queue = { ...QUIET_QUEUE, queued: 0, products: [queued(b.afk.id, { queued: 0, live: 1, meterStarted: { line, refs: ["AFK-3008"] } })] };
    expect((await b.read()).now.ready).toMatchObject({ count: 0, held: [{ kind: "meter", count: 0, line, started: ["AFK-3008"] }] });
  });

  it("counts today from London's midnight on a server whose zone is UTC, as Speed does (AFK-2761)", async () => {
    const b = await board();
    const wasTz = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      // The process really is in UTC: a summer 23:30 UTC reads 23 on its clock.
      expect(new Date("2026-10-21T23:30:00Z").getHours()).toBe(23);
      // Wednesday 21 Oct 2026 in summer time: 22:30 UTC is 23:30 that day in
      // London, and 23:30 UTC is 00:30 on Thursday the 22nd there.
      vi.useFakeTimers({ toFake: ["Date"] });
      const landAt = async (when: string, ref: string) => {
        vi.setSystemTime(new Date(when));
        const l = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: `s-${ref}`, ref, branch: ref, headSha: "a" });
        await b.store.updateLanding(l.id, { state: "landed", landedSha: "b" });
      };
      await landAt("2026-10-21T22:30:00.000Z", "AFK-21");
      await landAt("2026-10-21T23:30:00.000Z", "AFK-22");
      vi.useRealTimers();

      const now = "2026-10-22T10:00:00.000Z";
      const overview = (await b.read(b.scopes.squad, now)).now.landedToday;
      expect(overview).toMatchObject({ since: "2026-10-21T23:00:00.000Z", landings: 1, last: { kind: "landing", ref: "AFK-22" } });

      forgetMetricsKept();
      const metrics = await buildMetricsScreen({ ...b.store, hrefs: { todo: (_p, ref) => `/t/${ref}` } }, { now, scope: { kind: "client", name: b.squad.name, productIds: b.scopes.squad.productIds } });
      const days = Object.fromEntries(metrics.speed.days.map((d) => [d.date, d]));
      expect(metrics.week.monday).toBe("2026-10-19");
      expect(metrics.week.startsAt).toBe("2026-10-18T23:00:00.000Z");
      expect(days["2026-10-22"]).toMatchObject({ today: true, landed: overview.landings });
      expect(days["2026-10-21"]).toMatchObject({ today: false, landed: 1 });
    } finally {
      vi.useRealTimers();
      forgetMetricsKept();
      if (wasTz === undefined) delete process.env.TZ;
      else process.env.TZ = wasTz;
    }
  });

  it("counts what landed and was delivered since London's midnight, and names the last", async () => {
    const b = await board();
    const landing = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: "s-land-11", ref: "AFK-11", branch: "x", headSha: "a" });
    await b.store.updateLanding(landing.id, { state: "landed", landedSha: "b" });
    const failedLanding = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: "s-land-12", ref: "AFK-12", branch: "y", headSha: "c" });
    await b.store.updateLanding(failedLanding.id, { state: "conflict" });
    // The lander's own landing of the document store has no session, and counts nowhere (AFK-2374).
    await new Promise((r) => setTimeout(r, 5));
    const storeLanding = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: null, ref: "store", branch: "store", headSha: "d" });
    await b.store.updateLanding(storeLanding.id, { state: "landed", landedSha: "e" });
    const delivery = await b.store.recordEvaluation({
      productId: b.shop.id, target: "stg", version: "v1", changes: [], changeText: "", pins: {}, sessionId: null, job: null,
    });
    await b.store.updateDelivery(delivery.id, { state: "delivered", finishedAt: new Date(Date.now() + 1000).toISOString() });

    const all = await b.read();
    expect(all.now.landedToday).toMatchObject({ landings: 1, deliveries: 1, last: { kind: "delivery", target: "stg", productId: b.shop.id } });
    const squad = await b.read(b.scopes.squad);
    expect(squad.now.landedToday).toMatchObject({ landings: 1, deliveries: 0, last: { kind: "landing", ref: "AFK-11", repo: "afk" } });
    // Landed today is line speed's count of landings that landed since midnight, at the same scope.
    const [speed] = await landingsIn(b.store, [{ from: squad.now.landedToday.since, to: new Date().toISOString() }], { productIds: b.scopes.squad.productIds });
    expect(speed?.landed).toBe(squad.now.landedToday.landings);
    // Tomorrow, today's are yesterday's.
    const tomorrow = await b.read(null, new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString());
    expect(tomorrow.now.landedToday).toMatchObject({ landings: 0, deliveries: 0, last: null });
  });

  it("names each of the four conditions, each with when it began and where it is dealt with", async () => {
    const b = await board();
    b.state.limits = [
      {
        accountId: "default", accountName: "Default", isDefault: true,
        week: { utilization: 97, resetsAt: "2026-10-16T09:00:00.000Z", stale: false, readAt: "2026-10-15T09:00:00.000Z" },
        fiveHour: null, todayUsd: 0, todayPercent: null, weekUsd: 0, approx: false,
      },
      {
        accountId: "other", accountName: "Other", isDefault: false,
        week: { utilization: 94, resetsAt: "2026-10-16T09:00:00.000Z", stale: false, readAt: "2026-10-15T09:00:00.000Z" },
        fiveHour: null, todayUsd: 0, todayPercent: null, weekUsd: 0, approx: false,
      },
    ];
    // A failed landing: one of two checks failed.
    const landing = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: "s-land", ref: "AFK-20", branch: "x", headSha: "a" });
    const pass = await b.store.startCheckRun({ productId: b.afk.id, repoName: "afk", landingId: landing.id, name: "types", trigger: "land", sha: "a" });
    await b.store.finishCheckRun(pass.id, "passed", null);
    const fail = await b.store.startCheckRun({ productId: b.afk.id, repoName: "afk", landingId: landing.id, name: "suite", trigger: "land", sha: "a" });
    await b.store.finishCheckRun(fail.id, "failed", "red");
    // A skipped check is neither failed nor counted among those checked (AFK-2435).
    const skip = await b.store.startCheckRun({ productId: b.afk.id, repoName: "afk", landingId: landing.id, name: "docs", trigger: "land", sha: "a" });
    await b.store.finishCheckRun(skip.id, "skipped", "declares docs/**, and this landing touches none of it: it changes src/a.ts");
    await b.store.updateLanding(landing.id, { state: "failed" });
    // A delivery that failed.
    const delivery = await b.store.recordEvaluation({
      productId: b.shop.id, target: "prd", version: "v2", changes: [], changeText: "", pins: {}, sessionId: "s-deliver", job: null,
    });
    await b.store.updateDelivery(delivery.id, { state: "failed", finishedAt: "2026-10-14T09:30:00.000Z" });
    const all = await b.read();
    expect(all.worthALook.map((l) => l.kind)).toEqual(["account", "landing", "delivery", "checkout"]);
    const [account, failed, delivered, checkout] = all.worthALook;
    expect(account).toMatchObject({ accountId: "default", percent: 97, resetsAt: "2026-10-16T09:00:00.000Z", since: null, href: "/settings#model-accounts" });
    expect(failed).toMatchObject({ productId: b.afk.id, repo: "afk", ref: "AFK-20", failed: 1, checks: 2, href: `/p/${b.afk.slug}` });
    expect(failed.since).not.toBeNull();
    expect(delivered).toMatchObject({ productId: b.shop.id, target: "prd", since: "2026-10-14T09:30:00.000Z", href: `/p/${b.shop.slug}` });
    expect(checkout).toMatchObject({ productId: b.platform.id, since: b.platform.createdAt });

    // At a client, only its own: Squad runs on the default account.
    const squad = await b.read(b.scopes.squad);
    expect(squad.worthALook.map((l) => l.kind)).toEqual(["account", "landing"]);
    const shop = await b.read(b.scopes.shop);
    expect(shop.worthALook.map((l) => l.kind)).toEqual(["account", "delivery"]);
  });

  it("says a product has no checkout yet only where afk runs it, never of one another team runs (AFK-6212)", async () => {
    const b = await board();
    // Another team runs it: no repos, and afk reads it through a mirror (AFK-2651), so it never gets a checkout.
    const api = await b.store.createProduct(`api ${Math.random()}`, { clientId: b.acme.id, managed: false });
    b.ours.add(api.id);
    const checkouts = (r: Awaited<ReturnType<typeof b.read>>) => r.worthALook.filter((l) => l.kind === "checkout").map((l) => l.productId);
    // All clients and its client: platform, which afk runs, still has no checkout; api never shows.
    expect(checkouts(await b.read())).toEqual([b.platform.id]);
    expect(checkouts(await b.read({ ...b.scopes.acme, productIds: [...b.scopes.acme.productIds, api.id] }))).toEqual([b.platform.id]);
    // Its own Overview.
    expect(checkouts(await b.read({ kind: "product", name: api.name, clientId: b.acme.id, productIds: [api.id] }))).toEqual([]);
  });

  it("shows a slow route of the board's wherever afk is in the scope, on the page of the manager it woke (AFK-1745)", async () => {
    const b = await board();
    const flag: RouteFlag = {
      version: "tier-b",
      method: "GET",
      route: "/api/overview",
      kind: "slower",
      quality: "Q1",
      reading: { p95: 1200, beforeP95: 340, beforeVersion: "tier-a", requests: 400, errors: 0, target: null },
      since: "2026-10-22T09:00:00.000Z",
      seenAt: "2026-10-22T09:05:00.000Z",
      clearedAt: null,
      wokenRole: null,
      wokenAt: null,
    };
    b.state.routeFlags = [flag, { ...flag, kind: "target", quality: "Q5", wokenRole: "ops_manager", reading: { ...flag.reading, errors: 3, target: 0.001 } }];
    // With no role on, nobody holds Q1, and its row goes to the product (AFK-2562).
    expect(await found(b, b.scopes.afk, "route")).toContainEqual(
      expect.objectContaining({ owner: null, href: `/p/${b.afk.slug}`, row: expect.objectContaining({ text: expect.stringMatching(/^GET \/api\/overview got slower/), label: b.afk.name }) }),
    );
    await b.store.setProductRole(b.afk.id, "ops_manager", true);
    const afk = await found(b, b.scopes.afk, "route");
    expect(afk).toHaveLength(2);
    expect(afk[0]).toEqual({
      kind: "finding",
      reading: "route",
      key: "route:tier-b:GET:/api/overview:slower:Q1",
      productId: b.afk.id,
      productName: b.afk.name,
      since: flag.since,
      // The tech lead is off on this board, so the ops manager holds Q1.
      owner: "ops_manager",
      href: `/p/${b.afk.slug}/ops-manager`,
      row: { text: "GET /api/overview got slower since the last install: p95 340 ms → 1.2 s.", label: "Ops manager" },
    });
    // Above the product, the row names it.
    expect((await found(b, null, "route"))[0].row.text).toBe(`${b.afk.name}'s GET /api/overview got slower since the last install: p95 340 ms → 1.2 s.`);
    expect(await found(b, b.scopes.squad, "route")).toHaveLength(2);
    expect(await found(b, b.scopes.shop, "route")).toEqual([]);
  });

  it("folds a product's routes into one row per owner and kind, naming the furthest past its target (AFK-1994)", async () => {
    const b = await board();
    const flag = (method: string, route: string, p95: number, over: Partial<RouteFlag> = {}): RouteFlag => ({
      version: "tier-b",
      method,
      route,
      kind: "target",
      quality: method === "GET" ? "Q1" : "Q2",
      reading: { p95, beforeP95: null, beforeVersion: null, requests: 400, errors: 0, target: method === "GET" ? 1000 : 2000 },
      since: "2026-10-22T09:00:00.000Z",
      seenAt: "2026-10-22T09:05:00.000Z",
      clearedAt: null,
      wokenRole: "tech_lead",
      wokenAt: null,
      ...over,
    });
    b.state.routeFlags = [
      // POST at 3.9 s is slower outright, but GET at 2.5 s is further past its 1 s target.
      flag("POST", "/api/a", 3900),
      flag("GET", "/api/b", 2500, { since: "2026-10-22T11:00:00.000Z" }),
      flag("GET", "/api/c", 900, { kind: "slower", reading: { p95: 900, beforeP95: 300, beforeVersion: "tier-a", requests: 400, errors: 0, target: null } }),
      // Server errors are another kind, so they stay apart even for one owner…
      flag("GET", "/api/d", 100, { quality: "Q5", wokenRole: "ops_manager", reading: { p95: 100, beforeP95: null, beforeVersion: null, requests: 400, errors: 4, target: 0.001 } }),
      flag("GET", "/api/e", 100, { quality: "Q5", wokenRole: "ops_manager", reading: { p95: 100, beforeP95: null, beforeVersion: null, requests: 400, errors: 12, target: 0.001 } }),
      // …and a single condition for an owner stays its own row.
      flag("GET", "/api/f", 1500, { wokenRole: "ops_manager" }),
    ];
    const look = await found(b, b.scopes.afk, "route");
    expect(look.map((l) => [l.owner, l.since, l.row.text])).toEqual([
      [
        "tech_lead",
        "2026-10-22T11:00:00.000Z",
        "2 routes are over their target and 1 got slower since the last install. The worst is GET /api/b, at p95 2.5 s against its 1 s target.",
      ],
      [
        "ops_manager",
        "2026-10-22T09:00:00.000Z",
        "2 routes failed more than 0.1% of their requests with a server error in the last day. The worst is GET /api/e, 12 of 400.",
      ],
      ["ops_manager", "2026-10-22T09:00:00.000Z", "GET /api/f is over its 1 s target: p95 1.5 s over the last day."],
    ]);
    expect(look[0].href).toBe(`/p/${b.afk.slug}/tech-lead`);
  });

  it("ranks a fold against the register's targets through its dep (AFK-2057)", async () => {
    const b = await board();
    b.state.routeTargets = { Q1: 800, Q2: 3_000, Q5: 0.0005 } satisfies QualityTargets;
    // Slower conditions carry no target, so they take the register's for their
    // method: GET at 1 s is 1.25× of 800 ms, POST at 3.5 s 1.17× of 3 s.
    const slower = (method: string, route: string, p95: number, beforeP95: number): RouteFlag => ({
      version: "tier-b",
      method,
      route,
      kind: "slower",
      quality: method === "GET" ? "Q1" : "Q2",
      reading: { p95, beforeP95, beforeVersion: "tier-a", requests: 400, errors: 0, target: null },
      since: "2026-10-22T09:00:00.000Z",
      seenAt: "2026-10-22T09:05:00.000Z",
      clearedAt: null,
      wokenRole: "tech_lead",
      wokenAt: null,
    });
    b.state.routeFlags = [slower("GET", "/api/c", 1_000, 300), slower("POST", "/api/d", 3_500, 1_000)];
    expect((await found(b, b.scopes.afk, "route"))[0].row.text).toContain("The worst is GET /api/c, at p95 1 s against its 800 ms target.");
  });

  it("shows what the accessibility check found under the running install as one row, on the page of whom it woke (AFK-2045)", async () => {
    const b = await board();
    const finding = { rule: "color-contrast", impact: "serious", help: "Elements must meet minimum color contrast ratio thresholds", page: "/inbox", width: 1280, nodes: 3, sample: [".pill"] };
    b.state.a11yCheck = {
      version: "tier-b",
      checkedAt: "2026-10-23T09:00:00.000Z",
      outcome: "read",
      detail: null,
      findings: [finding, { ...finding, width: 390 }, { ...finding, rule: "target-44", page: "/" }],
      unsettled: [],
      undrawn: [],
      left: [],
      wokenRole: "ux_manager",
      wokenAt: "2026-10-23T09:00:00.000Z",
      tries: 1,
    };
    expect(await found(b, b.scopes.afk, "a11y")).toEqual([
      {
        kind: "finding",
        reading: "a11y",
        key: "a11y:tier-b",
        productId: b.afk.id,
        productName: b.afk.name,
        since: "2026-10-23T09:00:00.000Z",
        owner: "ux_manager",
        href: `/p/${b.afk.slug}/ux-manager`,
        row: {
          text: "Pages break 2 accessibility rules under this install: color-contrast on 2 pages and widths, target-44 on 1 page and width.",
          label: "UX manager",
        },
      },
    ]);
    expect(await found(b, b.scopes.shop, "a11y")).toEqual([]);

    // Nothing found is no row.
    b.state.a11yCheck = { ...b.state.a11yCheck!, findings: [] };
    expect(await found(b, b.scopes.afk, "a11y")).toEqual([]);

    // Places read before they settled are a row of their own, naming the first (AFK-2195).
    b.state.a11yCheck = { ...b.state.a11yCheck!, unsettled: [{ page: "/p/afk", width: 390 }, { page: "/", width: 390 }] };
    expect((await found(b, b.scopes.afk, "a11y")).map((l) => l.row.text)).toEqual([
      "The accessibility check read 2 pages and widths before they settled, first afk's Overview at 390.",
    ]);

    // And places it couldn't scroll through in time, apart (AFK-2511).
    b.state.a11yCheck = { ...b.state.a11yCheck!, unsettled: [{ page: "/backlog", width: 1280, rules: ["target-size", "color-contrast"] }] };
    expect((await found(b, b.scopes.afk, "a11y")).map((l) => l.row.text)).toEqual([
      "The accessibility check ran out of time before it had scrolled through 1 page and width, Backlog at 1280.",
    ]);

    // And places it couldn't read at all, apart (AFK-2750).
    b.state.a11yCheck = { ...b.state.a11yCheck!, unsettled: [{ page: "/audit", width: 1280, failed: "reading /audit at 1280 took longer than 30s" }] };
    expect((await found(b, b.scopes.afk, "a11y")).map((l) => l.row.text)).toEqual(["The accessibility check couldn't read 1 page and width, Audit at 1280."]);

    // A read still in its legs is no row, whatever it has found so far (AFK-2750).
    b.state.a11yCheck = { ...b.state.a11yCheck!, outcome: "reading", findings: [finding], left: [{ page: "/inbox", width: 390 }] };
    expect(await found(b, b.scopes.afk, "a11y")).toEqual([]);
  });

  it("shows pages the accessibility check couldn't read as one row, once that stands, linked to Q8's owner (AFK-2094)", async () => {
    const b = await board();
    // Q8's owner: the UX manager, on for afk here.
    const home = b.deps.routeProduct;
    b.deps.routeProduct = (products) => {
      const p = home(products);
      return p ? { ...p, rolesOn: ["ux_manager", "tech_lead"] } : null;
    };
    const rows = async () => await found(b, b.scopes.afk, "a11y");
    const unread = { version: "tier-b", checkedAt: "2026-10-23T09:00:00.000Z", findings: [], unsettled: [], undrawn: [], left: [], wokenRole: null, wokenAt: null };

    b.state.a11yCheck = { ...unread, outcome: "no browser", detail: "no browser afk may launch is on this machine", tries: 1 };
    expect(await rows()).toEqual([
      expect.objectContaining({
        reading: "a11y",
        key: "a11y:tier-b",
        owner: "ux_manager",
        href: `/p/${b.afk.slug}/ux-manager`,
        row: { text: "Pages went unread by the accessibility check under this install: no browser afk may launch is on this machine.", label: "UX manager" },
      }),
    ]);

    // A failed read still being tried is no row; once its tries are spent it is.
    b.state.a11yCheck = { ...unread, outcome: "failed", detail: "axe is not defined.\n    at <anonymous>", tries: 2 };
    expect(await rows()).toEqual([]);
    b.state.a11yCheck = { ...b.state.a11yCheck!, tries: 3 };
    expect((await rows()).map((l) => l.row.text)).toEqual(["Pages went unread by the accessibility check under this install: axe is not defined, after 3 tries."]);

    // No afk product here to read is no row.
    b.state.a11yCheck = { ...unread, outcome: "not here", detail: "there is no active afk product on this board", tries: 1 };
    expect(await rows()).toEqual([]);
  });

  it("shows the counts the board has outgrown REAL in as one row, on the page of whom it told (AFK-2105)", async () => {
    const b = await board();
    const flag = (count: string, real: number, held: number, since: string): BoardFlag => ({
      count,
      real,
      held,
      since,
      seenAt: "2026-10-23T11:00:00.000Z",
      clearedAt: null,
      wokenRole: "tech_lead",
      wokenAt: since,
    });
    b.state.boardFlags = [flag("mentions", 400, 412, "2026-10-23T10:00:00.000Z"), flag("openTodos", 900, 950, "2026-10-23T09:00:00.000Z")];
    expect(await found(b, b.scopes.afk, "board")).toEqual([
      expect.objectContaining({
        reading: "board",
        key: "board:mentions>400,openTodos>900",
        productId: b.afk.id,
        since: "2026-10-23T09:00:00.000Z",
        owner: "tech_lead",
        href: `/p/${b.afk.slug}/tech-lead`,
        row: {
          text: "The board is bigger than the size afk's route budgets measure: 412 mentions of one todo against 400, 950 open todos against 900.",
          label: "Tech lead",
        },
      }),
    ]);
    expect(await found(b, b.scopes.shop, "board")).toEqual([]);

    // Nothing outgrown is no row.
    b.state.boardFlags = [];
    expect(await found(b, b.scopes.afk, "board")).toEqual([]);
  });

  it("shows the installs whose pages broke past Q5's browser target as one row with counts, on the ops manager's page (AFK-2873)", async () => {
    const b = await board();
    await b.store.setProductRole(b.afk.id, "ops_manager", true);
    const flag = (version: string, breaks: number, views: number, since: string): BrowserFlag => ({
      version, breaks, views, target: 0.001, since, seenAt: since, clearedAt: null, wokenRole: null, wokenAt: null,
    });
    b.state.browserFlags = [flag("aaaaaaa11111", 1, 120, "2026-10-23T10:00:00.000Z"), flag("bbbbbbb22222", 3, 410, "2026-10-23T09:00:00.000Z")];
    expect(await found(b, b.scopes.afk, "browser")).toEqual([
      expect.objectContaining({
        reading: "browser",
        key: "browser:aaaaaaa11111,bbbbbbb22222",
        productId: b.afk.id,
        since: "2026-10-23T09:00:00.000Z",
        owner: "ops_manager",
        href: `/p/${b.afk.slug}/ops-manager`,
        row: {
          text: "Pages broke in people's browsers more often than 0.10% of an install's page views: 1 of 120 page views under aaaaaaa (0.83%), 3 of 410 page views under bbbbbbb (0.73%).",
          label: "Ops manager",
        },
      }),
    ]);
    // afk's own finding: no row where afk isn't in the scope.
    expect(await found(b, b.scopes.shop, "browser")).toEqual([]);

    b.state.browserFlags = [];
    expect(await found(b, b.scopes.afk, "browser")).toEqual([]);
  });

  it("shows the board's standing stalls to every page, as one row on the page of Q1's owner (AFK-2562, AFK-2685)", async () => {
    const b = await board();
    await b.store.setProductRole(b.afk.id, "tech_lead", true);
    const spell = (holder: string, lastAt: string, longestMs: number): StallSpell => ({
      holder, since: "2026-10-23T08:00:00.000Z", lastAt, lastMs: longestMs, longestMs, stalls: 2, version: "tier-b", role: "", wokenRole: null, wokenAt: null,
    });
    const minute = Date.parse(b.state.minute.computedAt);
    const ago = (h: number) => new Date(minute - h * 3_600_000).toISOString();
    // The third's last stall is past its two quiet hours, so it no longer stands.
    b.state.stallSpells = [spell("board-size reading", ago(1), 6_100), spell("none", ago(1.5), 5_200), spell("stall check", ago(3), 9_000)];

    expect(await found(b, b.scopes.afk, "stall")).toEqual([
      expect.objectContaining({
        reading: "stall",
        productId: b.afk.id,
        owner: "tech_lead",
        href: `/p/${b.afk.slug}/tech-lead`,
        row: { text: "The board's server held its thread for up to 6.1 s: 4 long stalls held by the tick of board-size reading and 1 more holder.", label: "Tech lead" },
      }),
    ]);
    expect(await found(b, b.scopes.shop, "stall")).toEqual([]);
  });

  it("sends every reading's finding as the one shape, in the readings' order (AFK-2685)", async () => {
    const b = await board();
    await b.store.setProductRole(b.afk.id, "tech_lead", true);
    b.state.boardFlags = [{ count: "mentions", real: 400, held: 412, since: "2026-10-23T09:00:00.000Z", seenAt: "2026-10-23T10:00:00.000Z", clearedAt: null, wokenRole: "tech_lead", wokenAt: null }];
    b.state.stallSpells = [{ holder: "none", since: "2026-10-23T08:00:00.000Z", lastAt: b.state.minute.computedAt, lastMs: 5_200, longestMs: 5_200, stalls: 1, version: "tier-b", role: "", wokenRole: null, wokenAt: null }];
    b.state.landingFlags = [{ productId: b.afk.id, repo: "", measure: "place", check: "", basis: "week_before", now: 0, than: 0, since: "2026-10-23T10:00:00.000Z", seenAt: "2026-10-23T11:00:00.000Z", clearedAt: null, wokenRole: null, wokenAt: null, toldValue: null, toldBeforeAt: null, toldBeforeValue: null, decision: null }];
    b.state.routeFlags = [{
      version: "tier-b", method: "GET", route: "/api/overview", kind: "slower", quality: "Q1",
      reading: { p95: 1200, beforeP95: 340, beforeVersion: "tier-a", requests: 400, errors: 0, target: null },
      since: "2026-10-22T09:00:00.000Z", seenAt: "2026-10-22T09:05:00.000Z", clearedAt: null, wokenRole: null, wokenAt: null,
    }];
    const look = (await b.read(b.scopes.afk)).worthALook.filter((l) => l.kind === "finding");
    expect(look.map((l) => l.kind === "finding" && l.reading)).toEqual(["route", "stall", "landing", "board"]);
    for (const l of look) {
      expect(Object.keys(l).sort()).toEqual(["href", "key", "kind", "owner", "productId", "productName", "reading", "row", "since"]);
    }
  });

  it("shows a product's landing flags as one row naming the furthest over, at the product, its client and All (AFK-2359)", async () => {
    const b = await board();
    const flag = (productId: string, over: Partial<LandingFlag>): LandingFlag => ({
      productId,
      repo: "shop",
      measure: "check",
      check: "suites",
      basis: "week_before",
      now: 618_000,
      than: 492_000,
      since: "2026-10-23T10:00:00.000Z",
      seenAt: "2026-10-23T11:00:00.000Z",
      clearedAt: null,
      wokenRole: null,
      wokenAt: null,
      toldValue: null,
      toldBeforeAt: null,
      toldBeforeValue: null,
      decision: null,
      ...over,
    });
    b.state.landingFlags = [
      flag(b.shop.id, {}),
      flag(b.shop.id, { measure: "landing", check: "", now: 774_000, than: 390_000, since: "2026-10-23T09:00:00.000Z", wokenRole: "ops_manager" }),
    ];
    const rows = async (scope: OverviewScope | null) => await found(b, scope, "landing");
    const shopRow = (here: boolean) => ({
      kind: "finding",
      reading: "landing",
      key: `landing-speed:${b.shop.id}`,
      productId: b.shop.id,
      productName: b.shop.name,
      since: "2026-10-23T09:00:00.000Z",
      owner: "ops_manager",
      href: `/p/${b.shop.slug}/ops-manager`,
      row: {
        text: `${here ? "Landings" : `${b.shop.name}'s landings`} are slower: from land to landed took 12.9 min at the median in the last 7 days, against 6.5 min the 7 days before. And 1 more measure over.`,
        label: "Ops manager",
      },
    });
    expect(await rows(b.scopes.shop)).toEqual([shopRow(true)]);
    expect(await rows(b.scopes.acme)).toEqual([shopRow(false)]);
    expect(await rows(null)).toEqual([shopRow(false)]);
    expect(await rows(b.scopes.afk)).toEqual([]);

    // The place's flag, on afk, is afk's row alone, and every row says it; with no role on, it links to the product.
    b.state.landingFlags = [flag(b.shop.id, {}), flag(b.afk.id, { repo: "", measure: "place", check: "", now: 0, than: 0 })];
    expect(await rows(b.scopes.afk)).toEqual([
      expect.objectContaining({
        productId: b.afk.id,
        owner: null,
        href: `/p/${b.afk.slug}`,
        row: { text: "The lander's place slowed in the last 7 days, so the fix is afk's.", label: b.afk.name },
      }),
    ]);
    expect((await rows(b.scopes.shop)).map((l) => l.row.text)).toEqual([
      "Landings are slower: the suites check took 10.3 min at the median in the last 7 days, against 8.2 min the 7 days before. The lander's place slowed in the last 7 days, so the fix is afk's.",
    ]);

    // No flag is no row.
    b.state.landingFlags = [];
    expect(await rows(null)).toEqual([]);
  });
  it("drops a condition once the session behind it asks you about it: it is a request then", async () => {
    const b = await board();
    const landing = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: "s-land", ref: "AFK-20", branch: "x", headSha: "a" });
    const fail = await b.store.startCheckRun({ productId: b.afk.id, repoName: "afk", landingId: landing.id, name: "suite", trigger: "land", sha: "a" });
    await b.store.finishCheckRun(fail.id, "failed", "red");
    await b.store.updateLanding(landing.id, { state: "failed" });
    const delivery = await b.store.recordEvaluation({
      productId: b.afk.id, target: "prd", version: "v2", changes: [], changeText: "", pins: {}, sessionId: "s-deliver", job: null,
    });
    await b.store.updateDelivery(delivery.id, { state: "failed" });
    expect((await b.read(b.scopes.afk)).worthALook.map((l) => l.kind)).toEqual(["landing", "delivery"]);

    b.state.inbox = [
      item({ kind: "stuck", product: { id: b.afk.id, name: b.afk.name }, stuck: { why: "asking", sessionId: "s-land", todoId: null, live: true, href: null, lastSaid: null, line: null } }),
      item({ kind: "question", product: { id: b.afk.id, name: b.afk.name }, session: { id: "s-deliver", title: "t", href: null } }),
    ];
    expect((await b.read(b.scopes.afk)).worthALook).toEqual([]);
    // An unrelated question on the same product hides nothing.
    b.state.inbox = [item({ kind: "question", product: { id: b.afk.id, name: b.afk.name }, session: { id: "s-other", title: "t", href: null } })];
    expect((await b.read(b.scopes.afk)).worthALook.map((l) => l.kind)).toEqual(["landing", "delivery"]);
  });

  it("clears a failed landing once a later one lands, and ignores one that failed without a check failing", async () => {
    const b = await board();
    const failed = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: null, ref: "AFK-20", branch: "x", headSha: "a" });
    const fail = await b.store.startCheckRun({ productId: b.afk.id, repoName: "afk", landingId: failed.id, name: "suite", trigger: "land", sha: "a" });
    await b.store.finishCheckRun(fail.id, "failed", "red");
    await b.store.updateLanding(failed.id, { state: "failed" });
    await new Promise((r) => setTimeout(r, 5));
    const landed = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: null, ref: "AFK-21", branch: "y", headSha: "b" });
    await b.store.updateLanding(landed.id, { state: "landed" });
    expect((await b.read(b.scopes.afk)).worthALook).toEqual([]);

    await new Promise((r) => setTimeout(r, 5));
    const pushRefused = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: null, ref: "AFK-22", branch: "z", headSha: "c" });
    await b.store.updateLanding(pushRefused.id, { state: "failed" });
    expect((await b.read(b.scopes.afk)).worthALook).toEqual([]);
  });

  it("counts only the runs of a failed landing's last attempt, never those of one set aside on a base that moved (AFK-8241)", async () => {
    const b = await board();
    const ran = async (landingId: string, name: string, sha: string, state: "passed" | "failed") => {
      const r = await b.store.startCheckRun({ productId: b.afk.id, repoName: "afk", landingId, name, trigger: "land", sha });
      await b.store.finishCheckRun(r.id, state, state === "failed" ? "red" : null);
    };
    // Its first attempt, on a base carrying a landing that failed ahead of it, failed `suite`; its last, on its own, failed `e2e`.
    const landing = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: null, ref: "AFK-20", branch: "x", headSha: "a" });
    await ran(landing.id, "suite", "first", "failed");
    await ran(landing.id, "e2e", "first", "passed");
    await ran(landing.id, "suite", "last", "passed");
    await ran(landing.id, "e2e", "last", "failed");
    const checkedAgain = [{ shas: ["first"], carried: ["ahead"], moved: null }];
    await b.store.updateLanding(landing.id, { state: "failed", result: { checkedAgain } });
    expect((await b.read(b.scopes.afk)).worthALook).toEqual([expect.objectContaining({ kind: "landing", ref: "AFK-20", failed: 1, checks: 2 })]);

    // Where only the attempt set aside failed a check, none of its own did: no look, as for a landing that failed off its checks.
    await new Promise((r) => setTimeout(r, 5));
    const other = await b.store.createLanding({ productId: b.afk.id, repoName: "afk", sessionId: null, ref: "AFK-21", branch: "y", headSha: "b" });
    await ran(other.id, "suite", "first", "failed");
    await ran(other.id, "suite", "last", "passed");
    await b.store.updateLanding(other.id, { state: "failed", result: { checkedAgain } });
    expect((await b.read(b.scopes.afk)).worthALook).toEqual([]);
  });

  it("cuts This week to the scope from the minute's rows, and gives a product its spend beside its ceiling", async () => {
    const b = await board();
    const week = 5;
    b.state.minute = {
      ...EMPTY_MINUTE,
      ends: [
        { productId: b.afk.id, week, handsOff: true },
        { productId: b.afk.id, week, handsOff: true },
        { productId: b.afk.id, week, handsOff: false },
        { productId: b.shop.id, week, handsOff: false },
        { productId: b.shop.id, week: 4, handsOff: true },
      ],
      done: [
        { productId: b.afk.id, week, leadMs: 1000, startToCloseMs: 600, costUsd: 4 },
        { productId: b.afk.id, week, leadMs: 3000, startToCloseMs: 2000, costUsd: null },
        { productId: b.shop.id, week, leadMs: 9000, startToCloseMs: 5000, costUsd: 10 },
        { productId: b.shop.id, week, leadMs: null, startToCloseMs: null, costUsd: 2 },
      ],
      accounts: {
        default: [
          { startsAt: "2026-10-06T22:00:00.000Z", resetsAt: "2026-10-13T22:00:00.000Z", products: { [b.afk.id]: 30, [b.shop.id]: 5 }, clients: {} },
          { startsAt: "2026-10-13T22:00:00.000Z", resetsAt: "2026-10-20T22:00:00.000Z", products: { [b.afk.id]: 12.5, [b.shop.id]: 7 }, clients: { [b.acme.id]: 1.5 } },
        ],
      },
    };
    await b.store.setSpendCeilingCap(b.afk.id, 100);
    await b.store.setSpendCeilingReading(b.afk.id, 40, new Date().toISOString());
    const now = "2026-10-14T12:00:00.000Z";

    const all = await b.read(null, now);
    expect(all.week.handsOff[5]).toEqual({ ended: 4, handsOff: 2 });
    expect(all.week.handsOff[4]).toEqual({ ended: 1, handsOff: 1 });
    expect(all.week.leadTime[5]).toEqual({ ms: 3000, count: 3 });
    expect(all.week.startToClose[5]).toEqual({ ms: 2000, count: 3 });
    // One median across every kind: 2, 4 and 10.
    expect(all.week.costPerDone[5]).toEqual({ usd: 4, count: 3 });
    expect(all.week.spend).toBeNull();
    // Below the bands: each client's spend in its account's window now running, its own client-wide sessions included.
    expect(all.below).toMatchObject({
      kind: "clients",
      clients: expect.arrayContaining([
        expect.objectContaining({ id: b.squad.id, products: 1, weekUsd: 12.5, weekSince: "2026-10-13T22:00:00.000Z" }),
        expect.objectContaining({ id: b.acme.id, products: 2, weekUsd: 8.5, weekSince: "2026-10-13T22:00:00.000Z" }),
      ]),
    });
    // At a client, each product's row says when its window started too (AFK-3212); an archived one counts nothing.
    const acme = await b.read(b.scopes.acme, now);
    const acmeRows = acme.below.kind === "products" ? acme.below.products : [];
    expect(acmeRows.find((r) => r.id === b.shop.id)).toMatchObject({ weekUsd: 7, weekSince: "2026-10-13T22:00:00.000Z" });
    expect(acmeRows.find((r) => r.id === b.old.id)).toMatchObject({ weekUsd: null, weekSince: null });

    const afk = await b.read(b.scopes.afk, now);
    expect(afk.week.handsOff[5]).toEqual({ ended: 3, handsOff: 2 });
    expect(afk.week.leadTime[5]).toEqual({ ms: 2000, count: 2 });
    expect(afk.week.costPerDone[5]).toEqual({ usd: 4, count: 1 });
    expect(afk.week.spend).toEqual({
      windows: [
        { startsAt: "2026-10-06T22:00:00.000Z", resetsAt: "2026-10-13T22:00:00.000Z", usd: 30 },
        { startsAt: "2026-10-13T22:00:00.000Z", resetsAt: "2026-10-20T22:00:00.000Z", usd: 12.5 },
      ],
      ceiling: { capUsd: 100, readingUsd: 40 },
    });
    expect((await b.read(b.scopes.shop, now)).week.spend).toMatchObject({ ceiling: null });
  });

  it("says which of a client's products another team runs, and what afk has asked of each (AFK-2661)", async () => {
    const b = await board();
    // Asks nothing of a client whose products afk runs.
    await b.read(b.scopes.acme);
    expect(b.state.askedFor).toEqual([]);

    const payments = await b.store.createProduct(`payments ${Math.random()}`, { clientId: b.acme.id, managed: false });
    const loyalty = await b.store.createProduct(`loyalty ${Math.random()}`, { clientId: b.acme.id, managed: false });
    b.ours.add(payments.id);
    b.ours.add(loyalty.id);
    b.state.asked.set(payments.id, { open: 4, noReply: 1 });
    const scope = { ...b.scopes.acme, productIds: [...b.scopes.acme.productIds, payments.id, loyalty.id] };
    const read = await b.read(scope);
    const rows = read.below.kind === "products" ? read.below.products : [];
    const row = (id: string) => rows.find((r) => r.id === id)!;
    expect(row(payments.id)).toMatchObject({ managed: false, asked: { open: 4, noReply: 1 } });
    // One with nothing asked of it reads none, not a missing figure.
    expect(row(loyalty.id)).toMatchObject({ managed: false, asked: { open: 0, noReply: 0 } });
    expect(row(b.shop.id).managed).toBeUndefined();
    expect(row(b.shop.id).asked).toBeUndefined();
    // Asked once, for the unmanaged ones alone.
    expect(b.state.askedFor.map((ids) => [...ids].sort())).toEqual([[payments.id, loyalty.id].sort()]);
  });

  it("lists a client's live products, archived ones after, and nothing below a product's bands (AFK-6134)", async () => {
    const b = await board();
    b.state.queue = { ...QUIET_QUEUE, products: [queued(b.shop.id, { live: 1, queued: 2 })] };
    b.state.working = [{ productId: b.shop.id, clientId: b.acme.id }];
    b.state.inbox = [item({ product: { id: b.platform.id, name: b.platform.name } }), item({ product: null })];
    const acme = await b.read(b.scopes.acme);
    expect(acme.below.kind).toBe("products");
    const rows = acme.below.kind === "products" ? acme.below.products : [];
    expect(rows.map((r) => [r.id, r.archived])).toEqual([
      [b.shop.id, false],
      [b.platform.id, false],
      [b.old.id, true],
    ]);
    expect(rows[0]).toMatchObject({ working: 1, ready: 2, needsYou: 0 });
    // A row counts only what is owned there.
    expect(rows[1]).toMatchObject({ needsYou: 1, working: 0, ready: 0 });

    const epic = await b.store.createEpic({ productId: b.afk.id, title: "Overview" });
    const one = await b.store.createTodo(b.afk.id, "one", BY_HUMAN);
    const two = await b.store.createTodo(b.afk.id, "two", BY_HUMAN);
    const finished = await b.store.createEpic({ productId: b.afk.id, title: "Done already" });
    const three = await b.store.createTodo(b.afk.id, "three", BY_HUMAN);
    await b.store.setTodoEpic(BY_PLATFORM, one.id, epic.id);
    await b.store.setTodoEpic(BY_PLATFORM, two.id, epic.id);
    await b.store.setTodoEpic(BY_PLATFORM, three.id, finished.id);
    await b.store.setTodoState(BY_PLATFORM, two.id, "closed");
    await b.store.setTodoState(BY_PLATFORM, three.id, "closed");
    const afk = await b.read(b.scopes.afk);
    expect(afk.below).toEqual({ kind: "none" });
  });

  it("cuts Needs you off the summary as the Inbox's own items were cut, Yours and Unclaimed, for every reader (AFK-2107, AFK-13843)", () => {
    const to = (people: string[]) => ({ kind: "group" as const, owner: null, group: null, scope: "All clients", people }) as unknown as InboxItem["to"];
    const items = [
      item({ kind: "question", at: "2026-10-14T09:00:00.000Z", to: to(["me"]), session: { id: "s1" } as InboxItem["session"] }),
      item({ kind: "ask", at: "2026-10-14T08:00:00.000Z", to: to(["me", "them"]) }),
      // Addressed to a group nobody holds: it reaches no hub person.
      item({ kind: "amendment", at: "2026-10-14T07:00:00.000Z", to: to([]) }),
      item({ kind: "held", at: "2026-10-14T06:00:00.000Z", to: to(["them"]) }),
      // Addressed to no one at all.
      item({ kind: "alert", at: "2026-10-14T05:00:00.000Z" }),
      item({ kind: "stuck", settled: { how: "Answered" } as InboxItem["settled"], to: to(["me"]) }),
    ];
    const summary = summaryOf({ items });
    for (const reader of [null, "me", "them", "nobody"]) {
      const cut = items.filter((i) => i.settled === null && (!i.to || reader === null || i.to.people.includes(reader)));
      expect(needsYouItems(summary, reader), `reader ${reader}`).toEqual(
        cut.map((i) => ({ kind: i.kind, at: i.at, productId: i.product?.id ?? null, sessions: itemSessions(i) })),
      );
    }
    expect(needsYouItems(summary, "me").map((i) => i.kind)).toEqual(["question", "ask", "alert"]);
  });

  it("counts a click op apart from the asks, just after them, from the summary to the line (AFK-10219)", async () => {
    const clickOp = item({ kind: "ask", ask: { todo: { clickOp: { platform: "GitHub" } } } as never });
    const summary = summaryOf({ items: [item({ kind: "ask" }), clickOp, item({ kind: "question" })] });
    expect(summary.clickOps).toEqual([false, true, false]);
    expect(needsYouItems(summary, null).map((i) => [i.kind, i.clickOp ?? false])).toEqual([["ask", false], ["ask", true], ["question", false]]);
    const b = await board();
    const on = { id: b.afk.id, name: b.afk.name };
    b.state.inbox = [item({ kind: "ask", product: on }), item({ kind: "ask", product: on, ask: { todo: { clickOp: { platform: "GitHub" } } } as never }), item({ kind: "question", product: on })];
    expect((await b.read()).now.needsYou.kinds).toEqual([
      { kind: "ask", count: 1 },
      { kind: "click_op", count: 1 },
      { kind: "question", count: 1 },
    ]);
  });

  it("reads nothing of a product's epics: the same statements with 20 live epics as with none (AFK-6134)", async () => {
    const b = await board();
    const none = await countStatements(() => b.read(b.scopes.afk));
    for (let n = 0; n < 20; n++) {
      const epic = await b.store.createEpic({ productId: b.afk.id, title: `Epic ${n}` });
      const t = await b.store.createTodo(b.afk.id, `Member ${n}`, BY_HUMAN);
      await b.store.setTodoEpic(BY_PLATFORM, t.id, epic.id);
    }
    const twenty = await countStatements(() => b.read(b.scopes.afk));
    expect(twenty.value.below).toEqual({ kind: "none" });
    expect(twenty.count).toBe(none.count);
  });

  it("starts each read once what it needs has answered, never behind another, at each scope (AFK-3278)", async () => {
    const b = await board();
    // Two route flags fold, so the register's targets are read after them.
    const flag = (route: string): RouteFlag => ({
      version: "tier-b",
      method: "GET",
      route,
      kind: "target",
      quality: "Q1",
      reading: { p95: 2500, beforeP95: null, beforeVersion: null, requests: 400, errors: 0, target: 1000 },
      since: "2026-10-22T09:00:00.000Z",
      seenAt: "2026-10-22T09:05:00.000Z",
      clearedAt: null,
      wokenRole: "tech_lead",
      wokenAt: null,
    });
    b.state.routeFlags = [flag("/api/a"), flag("/api/b")];
    // A product another team runs, so a client's Overview reads what afk has asked of it.
    const payments = await b.store.createProduct(`payments ${Math.random()}`, { clientId: b.squad.id, managed: false });
    b.ours.add(payments.id);
    const squad = { ...b.scopes.squad, productIds: [b.afk.id, payments.id] };

    const first = [
      "listClients", "listProductNames", "products", "inbox", "queue", "limits", "minute", "pools", "upNext",
      "working", "landedWindow", "deliveriesDeliveredSince", "latestSettledLandings", "latestDeliveries",
    ];
    // The explorations leave out the Inbox's sessions; the failed landings'
    // checks need the settled landings; the findings and what afk asked need the products.
    const second = ["explorations", "checkRunsForLandings", "routeFlags", "a11yCheck", "boardFlags", "stallSpells", "landingFlags", "browserFlags"];
    const expected = (extra: { first?: string[]; second?: string[] }) => ({
      ...Object.fromEntries([...first, ...(extra.first ?? [])].map((n) => [n, 0])),
      ...Object.fromEntries([...second, ...(extra.second ?? [])].map((n) => [n, 1])),
      // Read only where two or more route flags fold, so after them.
      routeTargets: 2,
    });
    const cases: [string, OverviewScope | null, ReturnType<typeof expected>][] = [
      ["All clients", null, expected({})],
      ["a client", squad, expected({ second: ["askedOfTeams"] })],
      ["a product", b.scopes.afk, expected({ first: ["getSpendCeiling"] })],
    ];
    // What each read that needs another's answer needs, as `buildOverview` reads it.
    const findings = ["products", "minute"];
    const needs: Record<string, string[]> = {
      explorations: ["inbox"],
      checkRunsForLandings: ["products", "latestSettledLandings", "inbox"],
      routeFlags: findings,
      a11yCheck: findings,
      boardFlags: findings,
      stallSpells: findings,
      landingFlags: findings,
      browserFlags: findings,
      routeTargets: [...findings, "routeFlags"],
      askedOfTeams: ["products"],
    };
    for (const [at, scope, want] of cases) {
      expect(await roundsOf(b.deps, (deps) => buildOverview(deps, { scope })), at).toEqual(want);
      // Held back one at a time, each read of the first round holds up only what needs it.
      for (const hold of Object.keys(want).filter((n) => want[n as keyof typeof want] === 0)) {
        const read = await readWhileHeld(b.deps, (deps) => buildOverview(deps, { scope }), hold);
        const behind = Object.keys(want).filter((n) => n === hold || (needs[n] ?? []).includes(hold));
        expect([...read].sort(), `${at}, ${hold} held back`).toEqual(Object.keys(want).filter((n) => !behind.includes(n)).concat(hold).sort());
      }
    }
  });
});

describe("one account for a scope, as Spend reads it (AFK-5269)", () => {
  const HOUR = 3_600_000;
  // Well inside a London month and a seat's month of credits, so a spend a
  // minute ago is in the running period whenever the suite runs.
  const NOW_MS = Date.parse("2026-11-18T12:00:00Z");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW_MS));
  });
  afterEach(() => vi.useRealTimers());
  const n = () => Math.random().toString(36).slice(2, 8);

  /**
   * The board's two clients and three products on pools of their own: Squad
   * on two subscriptions both at their week's limit, Acme on a paid account,
   * and Acme's shop on a Kiro seat alone. Each account spends on the
   * scopes, so a page reading the wrong account reads the wrong figure.
   */
  async function pooled() {
    const b = await board();
    const { store } = b;
    const nowMs = NOW_MS;
    const now = new Date(nowMs).toISOString();
    const iso = (ms: number) => new Date(nowMs + ms).toISOString();
    const sub = async (name: string, resetsInH: number) => {
      const a = await store.createAccount(`${name} ${n()}`, `/tokens/${n()}.token`);
      await store.recordLimitReading({ accountId: a.id, at: iso(-HOUR), window: "seven_day", resetsAt: iso(resetsInH * HOUR), utilization: 1 });
      return a;
    };
    // Stored first, resetting last: rule order would put the other first.
    const first = await sub("Squad first", 72);
    const soonest = await sub("Squad soonest", 24);
    const paid = await store.createAccount(`Acme paid ${n()}`, `/tokens/${n()}.token`, { provider: "anthropic" });
    const seat = await store.createAccount(`Shop seat ${n()}`, `/nowhere/seat-${n()}`, { provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.04 } });
    await store.recordLimitReadings([
      { accountId: seat.id, at: iso(-HOUR), window: "monthly_credits", resetsAt: iso(240 * HOUR), utilization: 0.1, credits: { used: 100, limit: 1000 } },
    ]);
    await store.setPool({ kind: "client", id: b.squad.id }, [{ accountId: first.id }, { accountId: soonest.id }]);
    await store.setPool({ kind: "client", id: b.acme.id }, [{ accountId: paid.id }]);
    await store.setPool({ kind: "product", id: b.shop.id }, [{ accountId: seat.id }]);

    const spend = async (accountId: string, where: { productId?: string; clientId?: string }, costUsd: number) => {
      const s = where.productId
        ? await store.createSession("product", where.productId, "Spent")
        : await store.createSession("client", where.clientId!, "Explore");
      await store.recordSpend({ source: "session", accountId, sessionId: s.id, productId: where.productId, costUsd, at: iso(-60_000) });
    };
    await spend(first.id, { productId: b.afk.id }, 3);
    await spend(soonest.id, { productId: b.afk.id }, 40);
    await spend(paid.id, { productId: b.platform.id }, 5.25);
    await spend(paid.id, { productId: b.shop.id }, 7);
    await spend(paid.id, { clientId: b.acme.id }, 1.5);
    await spend(seat.id, { productId: b.shop.id }, 0.8);

    b.state.minute = await computeOverviewMinute(store, now);
    const spendDeps: SpendScreenDeps = {
      ...store,
      pools: () => readPools(nowMs, { store }),
      hrefs: { todo: (p, ref) => `/p/${p}/t/${ref}`, epic: (p, ref) => `/p/${p}/e/${ref}`, exploration: (id) => `/explorations?session=${id}` },
    };
    const spendAt = (scope: OverviewScope) => buildSpendScreen(spendDeps, { now, scope });
    return { ...b, now, first, soonest, paid, seat, spendAt };
  }

  it("reads each scope on the account Spend opens on, and counts what Spend counts in its running period", async () => {
    const b = await pooled();
    const rowsAt = async (scope: OverviewScope | null) => {
      const below = (await b.read(scope, b.now)).below;
      return below.kind === "clients" ? below.clients : below.kind === "products" ? below.products : [];
    };
    const all = await rowsAt(null);
    const acmeRows = await rowsAt(b.scopes.acme);
    const squadRows = await rowsAt(b.scopes.squad);
    const shopPage = (await b.read(b.scopes.shop, b.now)).week.spend!.windows.at(-1)!;
    const afkPage = (await b.read(b.scopes.afk, b.now)).week.spend!.windows.at(-1)!;
    const platform = { kind: "product", name: b.platform.name, clientId: b.acme.id, productIds: [b.platform.id] } satisfies OverviewScope;

    const cases: [string, OverviewScope, { weekUsd: number | null; weekSince: string | null } | undefined, string, number][] = [
      // A pool with every account held: both pages on its first as stored.
      ["Squad at All", b.scopes.squad, all.find((r) => r.id === b.squad.id), b.first.id, 3],
      ["afk at Squad", b.scopes.afk, squadRows.find((r) => r.id === b.afk.id), b.first.id, 3],
      // A paid account: the London month, the shop's spend on it and the client's own client-wide work counted at the client.
      ["Acme at All", b.scopes.acme, all.find((r) => r.id === b.acme.id), b.paid.id, 5.25 + 7 + 1.5],
      ["platform at Acme", platform, acmeRows.find((r) => r.id === b.platform.id), b.paid.id, 5.25],
      // A product pool in effect, holding a Kiro seat alone: the seat's month, never Acme's paid account.
      ["shop at Acme", b.scopes.shop, acmeRows.find((r) => r.id === b.shop.id), b.seat.id, 0.8],
    ];
    for (const [at, scope, row, account, usd] of cases) {
      const s = await b.spendAt(scope);
      expect(s.account?.id, at).toBe(account);
      expect(row?.weekUsd, at).toBeCloseTo(usd, 9);
      expect(s.window!.totalUsd, at).toBeCloseTo(usd, 9);
      expect(row?.weekSince, at).toBe(s.window!.startsAt);
    }
    // A product's own page reads its own level too, in the period Spend shows.
    const shop = await b.spendAt(b.scopes.shop);
    expect(shop.period).toBe("month");
    expect(shopPage).toEqual({ startsAt: shop.window!.startsAt, resetsAt: shop.window!.resetsAt, usd: expect.closeTo(0.8, 9) });
    const afk = await b.spendAt(b.scopes.afk);
    expect(afkPage).toEqual({ startsAt: afk.window!.startsAt, resetsAt: afk.window!.resetsAt, usd: 3 });
    // The paid month is London's, as Spend's budgets count it.
    expect((await b.spendAt(platform)).window!.startsAt).toBe(monthBounds(monthKeyOf(new Date(b.now)))!.start);
  });

  it("reads a dash and nothing spent where the account has neither a window nor a month, as Spend shows nothing", async () => {
    const b = await pooled();
    // A seat that hasn't reported its credits, and a subscription that hasn't reported its week.
    const unread = await b.store.createAccount(`Unread seat ${n()}`, `/nowhere/seat-${n()}`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    const unreadSub = await b.store.createAccount(`Unread sub ${n()}`, `/tokens/${n()}.token`);
    for (const account of [unread, unreadSub]) {
      await b.store.setPool({ kind: "product", id: b.shop.id }, [{ accountId: account.id }]);
      await b.store.recordSpend({ source: "eval", accountId: account.id, costUsd: 2, at: new Date(Date.parse(b.now) - 60_000).toISOString(), productId: b.shop.id });
      b.state.minute = await computeOverviewMinute(b.store, b.now);
      const acme = await b.read(b.scopes.acme, b.now);
      const row = acme.below.kind === "products" ? acme.below.products.find((r) => r.id === b.shop.id) : undefined;
      expect(row).toMatchObject({ weekUsd: null, weekSince: null });
      expect((await b.read(b.scopes.shop, b.now)).week.spend!.windows).toEqual([]);
      const s = await b.spendAt(b.scopes.shop);
      expect(s.account?.id).toBe(account.id);
      expect(s.window).toBeNull();
    }
  });
});
