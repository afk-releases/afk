import { type PoolLevel } from "./domain/clients";
import { BY_HUMAN, type Todo, BY_PLATFORM } from "./domain/todos";
import type { Store } from "./store";

/**
 * The real board, described once (AFK-2035): its counts, and the unit of
 * board that both the route budgets (`route-budgets.test.ts`,
 * `statement-budget.ts`) and the integration tier's seed (`seed-tier.mts`)
 * build. The budgets measure each route on a board of N, 2N and 3N units and
 * project each list to `Q3`, beside `REAL`, which holds no count under
 * `REAL`'s (AFK-4526); the seed adds units to the afk stand-in until it holds
 * `REAL`, so a Do's proof on the tier is a proof at size. A shape the
 * real board grows goes in the unit, and both read it.
 */

/**
 * The real board's counts (AFK-1769), what the tier's afk stand-in holds and
 * the floor of each of `Q3`'s, which each list's payload is projected to. Each says what it counts and
 * what the real board held when it was last read, with `query_history` on the
 * replica at 00:18 to 00:19 UTC on 18 Nov 2026 (AFK-7267) unless it says
 * otherwise, as the board-size statement (`store/board-flags.ts`) reads it.
 * Verification standard 2.26 sets the figure: what the board holds plus two
 * weeks at its growth per day since the figure read before, rounded up to the
 * next 10 under 100, 50 under 1,000 and 100 above; a count two weeks would
 * leave under its figure keeps it. Raise them when the board outgrows one,
 * and `Q3`'s with any a raise takes past it, which a route budgets test
 * holds: the board-size reading
 * (`board-size.ts`) says when, on Overview's *Worth a look*, and wakes the
 * tech lead.
 */
export const REAL = {
  /** Open todos across the board's active products (1,031; 1,176 on 11 Nov 2026, and 661 on 23 Oct). */
  openTodos: 1600,
  /** Open todos on one product, its Todos' open half (afk's 497; 645 on 11 Nov 2026, and the largest held 296 on 23 Oct). */
  productOpenTodos: 950,
  /** Closed todos on one product (afk's 7,911 at 02:26 UTC on 31 Dec 2026; 6,078 on 29 Nov, about 57 a day since), which the Todos tab pages. */
  productClosedTodos: 8800,
  /**
   * Cards on Activity, which falls as well as grows, so it is raised from its
   * highest (rule 2.26): 311 at 13:59 UTC on 26 Nov 2026, the board-size
   * reading's, the most read since 221 at 10:32 UTC on 17 Nov, about 9.8 a
   * day (222 at 00:56 UTC on 29 Nov, 145 of them open).
   */
  cards: 450,
  /** Items in the Inbox, as the platform counts them (138, `board_flags` at 01:29 UTC on 11 Nov 2026; 49 to 56 on 23 Oct, about 4.8 a day from 49). */
  inboxItems: 250,
  /**
   * Explorations in Open, which Explorations lists unpaged: the platform's
   * count, which `query_history` can't read. At most 31 had an event in the
   * week to 11 Nov 2026, of 516 (55 of some 400 on 22 Oct); 31 of 544 had
   * not ended on 18 Nov.
   */
  liveExplorations: 100,
  /** Members of the largest epic (134, as on 11 Nov 2026; 88 on 23 Oct). */
  epicMembers: 200,
  /** Rows of a product's Roadmap (95, afk's, at 00:57 UTC on 29 Nov 2026; 75 on 18 Nov, about 1.8 a day since). */
  roadmapRows: 150,
  /** Commits one delivery's range carries: hundreds, after a long hold. No board's count, so no reading reads it. */
  rangeCommits: 1000,
  /** Todos needing one todo (35; 36 on 11 Nov 2026, and 15 on 23 Oct). */
  neededBy: 60,
  /** Todos and documents naming one todo (469; 455 on 11 Nov 2026, and 206 on 23 Oct, AFK-815's). */
  mentions: 650,
  /**
   * Sessions with a live process or a stored card, which falls as well as
   * grows, so it is raised from its highest (rule 2.26): 141 at 21:19 UTC on
   * 26 Nov 2026, the board-size reading's `held`, the most read since 49 on
   * 11 Nov (37 with a stored card and 12 running or idle), about 5.8 a day
   * (30 with a stored card and 27 running or idle at 00:57 UTC on 29 Nov).
   */
  sessions: 250,
  /** Mac jobs live at once, and those one session holds (0). Never on the tier, where a Mac joining would run them. */
  macJobs: 50,
  /** Active products (9). */
  products: 20,
  /** Clients (4). */
  clients: 10,
  /** Claude accounts, which Settings, the pools and the meters list (6; 5, all subscriptions, on 28 Oct 2026). */
  accounts: 20,
  /** Epics with an open member, which Overview reads (40, as on 11 Nov 2026, and 36 on 23 Oct). */
  liveEpics: 60,
  /**
   * Todos one Claude account spent on in seven days, which Spend lists for
   * the account's window (236, the most of the six accounts'; 316 on 11 Nov
   * 2026). The 601 read on 27 Oct (AFK-3082) counted every account's at once.
   */
  spentTodos: 1000,
  /**
   * Documents and designs one session touched, which its
   * details pane lists (AFK-2242): 265, as on 11 Nov 2026, AFK-4578's Do,
   * which gave afk's tree documents their descriptions (48 on 23 Oct, a Do
   * on AFK-1047).
   */
  sessionTouches: 450,
  /**
   * One role's sessions on one product, which its tab pages by 20, counted by
   * the tab's own filter (product altitude, the product's id, the role's job
   * as `mode`): 2,001, afk's ops manager's, at 02:26 UTC on 31 Dec 2026
   * (1,411 on 29 Nov, about 18 a day since).
   */
  roleSessions: 2300,
  /**
   * Open vulnerability findings on one product, which the Security lead's
   * card counts and a tab on the release before reads a page of (AFK-3567):
   * afk's 3,936 (9,584 on 11 Nov 2026, and 4,050 on 2 Nov). They grow in
   * steps, as the vulnerability sweep reads image digests it hasn't read
   * before: 1,501 were first seen on 9 Nov and 2,494 on 5 Nov.
   */
  productOpenFindings: 18700,
};

export type RealCount = keyof typeof REAL;

/**
 * The board at Q3's size (AFK-4526), what the route budgets project each list
 * to: Q3 in the Quality register names the size Q1 and Q2 hold at, 20
 * products and 30,000 todos (8,000 open) and 70,000 sessions, while 300
 * sessions work in an hour, 50 start in a minute and 5 people use afk at
 * once. A count Q3 names takes its figure. Each other takes what the real
 * board held, times the ratio of the Q3 figure it grows with to the board's
 * own, both read with `query_history` on the replica at 23:29 UTC on 20 Nov
 * 2026 unless it says otherwise: 6,525 todos on 9 active products, 1,009 of
 * them open, and 14,746 sessions. A count that grows with sessions working in
 * an hour was read at 17:20 to 17:40 UTC on 29 Nov 2026 (AFK-11826), against
 * the most sessions with spend in one hour over the 14 days before: 127, at
 * 14:00 and 21:00 UTC on 26 Nov. Each is rounded up as rule 2.26
 * rounds `REAL`'s, and none is under `REAL`'s, so the projection here is never
 * looser than one at `REAL`; a count nothing Q3 names grows keeps `REAL`'s.
 * Q3's starts in a minute and people at once size no list: they are load,
 * which the route timings read. `REAL` stays what the tier's seed holds and
 * what the board-size reading compares the board with.
 */
export const Q3 = {
  /** Q3's 8,000 open todos. */
  openTodos: 8000,
  /**
   * Q3's open todos at the largest product's highest share in the 14 days
   * before, since the share falls as well as grows (rule 2.26): afk's 667 of
   * 1,202 on 13 Nov 2026, 55.5% (the tech lead's reading, AFK-8789), so 4,440 (471 of 1,009, 46.7%, today).
   */
  productOpenTodos: 4500,
  /**
   * Q3's 22,000 todos less open at the largest product's highest share in the
   * 14 days before: afk's 7,911 of 9,092 closed at 02:26 UTC on 31 Dec 2026,
   * 87.0%, the fortnight's highest (86.5% on 17 Dec), so 19,142.
   */
  productClosedTodos: 19200,
  /**
   * Grows with sessions working in an hour, 300 to 127, read from its highest
   * in the 14 days to 29 Nov 2026 since it falls as well as grows (rule
   * 2.26): `REAL`'s 311 at 13:59 UTC on 26 Nov (259 at 17:19 UTC on 29 Nov),
   * so 735.
   */
  cards: 750,
  /**
   * Grows with sessions working in an hour, 300 to 127, read from its highest
   * in the 14 days to 29 Nov 2026: 153 items in the Inbox at once at 03:00 UTC
   * on 21 Nov, the most `inbox_stays` held open in any half hour, since the
   * platform's own count is kept nowhere `query_history` reads (107 at 17:30
   * UTC on 29 Nov), so 362.
   */
  inboxItems: 400,
  /**
   * Grows with sessions working in an hour, 300 to 127, read from its highest
   * in the 14 days to 29 Nov 2026: 31 Open at 12:00 UTC on 26 Nov, the most in
   * any hour as `explorationPlace` decides Open, rebuilt with `query_history`
   * from the standings, their sessions' rests, ends and answers and their
   * stored questions (the tech lead's reading for AFK-11826), so 74, under
   * `REAL`'s.
   */
  liveExplorations: REAL.liveExplorations,
  /** Grows with todos, 30,000 to 6,525: afk's largest epic's 134, so 616. */
  epicMembers: 650,
  /**
   * Grows with todos, 30,000 to 9,833 at 02:26 UTC on 31 Dec 2026: afk's 108
   * rows, so 330. Not with open todos, since a row stays once its work closes:
   * from 20 Nov the rows went from 78 to 108 and all todos from 6,525 to
   * 9,833, while open todos fell from 1,009 to 737 (AFK-15288).
   */
  roadmapRows: 350,
  /** Nothing Q3 names grows it. */
  rangeCommits: REAL.rangeCommits,
  /** Grows with todos, 30,000 to 6,525: 35, so 161. */
  neededBy: 200,
  /** Grows with todos, 30,000 to 6,525: 472 naming one todo, so 2,170. */
  mentions: 2200,
  /**
   * Grows with sessions working in an hour, 300 to 127, read as `cards` is:
   * from its highest in the 14 days to 29 Nov 2026, 141 at 21:19 UTC on 26
   * Nov, the board-size reading's highest hourly `held`, the last before the
   * count's flag cleared at 22:19 UTC (27 with a stored card at 17:19 UTC on
   * 29 Nov), so 334.
   */
  sessions: 350,
  /** Nothing Q3 names grows it. */
  macJobs: REAL.macJobs,
  /** Q3's 20 products. */
  products: 20,
  /** Nothing Q3 names grows it. */
  clients: REAL.clients,
  /** Nothing Q3 names grows it. */
  accounts: REAL.accounts,
  /** Grows with open todos, 8,000 to 737 at 02:26 UTC on 31 Dec 2026: 35 epics with an open member, so 380. */
  liveEpics: 400,
  /**
   * Grows with sessions working in an hour, 300 to 127, read from its highest
   * in the 14 days to 29 Nov 2026 since its seven days' window falls as well
   * as grows: 589 todos for the busiest one of six accounts in the seven days
   * to 18:13 UTC on 29 Nov, as the board-size statement counts them per
   * account, the most read in the fortnight, hourly over its last three days
   * and six-hourly before (583 at 16:00 UTC), so 1,392.
   */
  spentTodos: 1400,
  /** Nothing Q3 names grows it. */
  sessionTouches: REAL.sessionTouches,
  /** Grows with sessions, 70,000 to 24,748 at 02:26 UTC on 31 Dec 2026: afk's ops manager's 2,001, so 5,660. */
  roleSessions: 5700,
  /** Nothing Q3 names grows it. */
  productOpenFindings: REAL.productOpenFindings,
} satisfies Record<RealCount, number>;

/**
 * How far under `REAL` the integration tier's seed fills each count
 * (AFK-2159): a proof there files todos and puts up cards, and a seed at
 * `REAL` exactly would take a count past it and raise the board-size row on
 * every proof. Each count keeps the larger of 5% and 20 free, so a proof
 * filing ten todos into one epic, all needing one todo, and putting up five
 * cards stays under it; `SEEDED` still holds more than the real board did
 * on 31 Dec 2026 (1,520 open todos to its 737, 8,360 closed on one product
 * to 7,911, 180 epic members to 134, 40 needed-by to 35), so a proof on the
 * tier is still one at its size, while the route budgets and the reading
 * keep to `REAL`. The tier's units stop short of three of `SEEDED`'s counts,
 * since one product's open todos set how many there are (`unitsForReal`):
 * its 341 cards pass the board's highest, 311, but its 112 sessions with a
 * stored card are short of the board's highest 141, which live processes,
 * none on a tier, make up, and one role's 450 sessions are short of the
 * 2,001 afk's ops manager held on 31 Dec 2026.
 */
export const TIER_MARGIN = { share: 0.05, atLeast: 20 };

/** `REAL`'s counts less `TIER_MARGIN`, which the tier's seed holds. Products, clients and accounts are no unit's, so the seed reads none of them. */
export const SEEDED = Object.fromEntries(
  Object.entries(REAL).map(([k, v]) => [k, Math.max(0, v - Math.max(Math.ceil(v * TIER_MARGIN.share), TIER_MARGIN.atLeast))]),
) as Record<RealCount, number>;

/**
 * What one unit adds to each of `REAL`'s counts, on its product, where none
 * is capped (`BoardProduct.upTo`). Open and closed todos the seed tops up in
 * bulk; range commits and Mac jobs are not the unit's; and the products,
 * clients, epics and Claude accounts the route budgets grow between
 * measures are no unit's (AFK-2105, AFK-2126).
 */
export const PER_UNIT = {
  /** Unit, Found, Active and Placed, and the ask and trust todo beside its Inbox items. */
  productOpenTodos: 6,
  productClosedTodos: 1,
  /** Active, and Closed, which is a card until the Done sweep retires it six hours on (ADR 0004). */
  cards: 2,
  /** The unit's Do's question and its exploration's, an ask and an amendment. */
  inboxItems: 4,
  /** Its exploration, open on its stored card. */
  liveExplorations: 1,
  /** Unit and Placed, in the product's epic. */
  epicMembers: 2,
  /** Placed. */
  roadmapRows: 1,
  /** The hub, needed by each unit's open todo. */
  neededBy: 1,
  /** The hub, named by the unit's body and its document. */
  mentions: 2,
  /** The two whose stored cards wait in the Inbox. */
  sessions: 2,
  /** Unit, Found, Active, Closed and Placed, and the hub, each spent on this week (`weekOfSpend`). */
  spentTodos: 6,
  /** The most of one role's sessions (`weekOfSpend`): its product sessions less its exploration, 17 over six roles. */
  roleSessions: 3,
  /** The unit's findings, under a source of its own (`securityHistory`). */
  productOpenFindings: 5,
} satisfies Partial<Record<RealCount, number>>;

type UnitCount = keyof typeof PER_UNIT;

/**
 * How many units a board of `real` holds: as many as its open todos on one
 * product hold, each unit's shapes stopping at `real` (`upTo`). The tier's
 * seed passes `SEEDED`, so the tier holds no count past `REAL` and the
 * board-size reading stays quiet there, a proof included.
 */
export function unitsForReal(real: Record<RealCount, number> = REAL): number {
  return Math.floor((real.productOpenTodos - 1) / PER_UNIT.productOpenTodos);
}

/** The longest chain of needs units make: the real board's deepest was 14, and one chain through the board would make every row's closure as long as it. */
export const CHAIN = 12;

/** What a unit is built through: a store, or the platform's store bindings (`statement-budget.ts`). */
export type UnitStore = Pick<
  Store,
  | "addTodoNeed"
  | "appendSessionEvent"
  | "createDoc"
  | "createEpic"
  | "createGuardrailHold"
  | "judgeGuardrailHold"
  | "markHoldTold"
  | "markVulnerabilitiesWoken"
  | "recordVulnerabilityScan"
  | "createProduct"
  | "createSession"
  | "createTodo"
  | "setWaitReading"
  | "deferQuestion"
  | "createVerification"
  | "draftAmendment"
  | "endVerification"
  | "fileHold"
  | "getProduct"
  | "importSpend"
  | "listPoolMembers"
  | "markAmendmentTold"
  | "markReadinessChecked"
  | "placeRow"
  | "recordLimitReading"
  | "recordTurnSpend"
  | "setSessionStatus"
  | "setSessionVerifyKind"
  | "startVerification"
  | "setTodoEpic"
  | "setTodoOnActivity"
  | "setTodoRest"
  | "setTodoState"
>;

/** One product of the board: what each unit hangs off. */
export interface BoardProduct {
  id: string;
  /** The exploration that filed the product's todos. */
  origin: string;
  /** Its ref, which `read_todo` reads it by. */
  originRef: string;
  /** A todo every unit's open todo needs, and a Do revives once per unit. */
  hub: Todo;
  /** The Do session on the hub that reads `read_todo` and gets the briefing. */
  hubSession: string;
  epic: string;
  /** The previous unit's open todo, which the next one needs. */
  last: Todo;
  /** The previous unit's document, which `update_doc` rewrites. */
  lastDoc: string;
  units: number;
  /** What its units have added to each count. */
  held: Record<UnitCount, number>;
  /** Where given, each unit's shapes stop once they would take a count past it: the seed's `REAL`. */
  upTo?: Partial<Record<RealCount, number>>;
  /**
   * Where given, the first this many units' placed todos are startable, as
   * the hub's placed rows hold work the sweep could start (AFK-8490): out of
   * the epic, on a row of their own and needing nothing. Only the tier's
   * seed sets it, and holds them with a spend ceiling; the route budgets'
   * units keep every placed todo on its need.
   */
  startablePlaced?: number;
  /** The account its spend is stamped with: the first of the pool its product runs on (AFK-2754). */
  accountId: string;
}

/** Whether a shape adding `adds` keeps each count within `upTo`; where it does, what it adds is counted. */
function room(p: BoardProduct, adds: Partial<Record<UnitCount, number>>): boolean {
  const over = (k: UnitCount, n: number) => p.upTo?.[k] !== undefined && p.held[k] + n > p.upTo[k]!;
  if (Object.entries(adds).some(([k, n]) => over(k as UnitCount, n))) return false;
  for (const [k, n] of Object.entries(adds)) p.held[k as UnitCount] += n;
  return true;
}

/** A product's fixed scaffolding and no units yet, on a product of its own (of `clientId`'s, where named) or on `productId`. */
export async function boardProduct(store: UnitStore, name: string, productId?: string, clientId?: string): Promise<BoardProduct> {
  const id = productId ?? (await store.createProduct(name, clientId ? { clientId } : {})).id;
  const origin = await store.createSession("product", id, `${name}'s exploration`);
  await store.setSessionStatus(origin.id, "ended");
  const filed = { creator: "agent" as const, sessionId: origin.id };
  const hub = await store.createTodo(id, `${name}'s hub`, filed, "The todo every unit needs.");
  const hubSession = await store.createSession("todo", hub.id, "Do", "do");
  await store.setSessionStatus(hubSession.id, "ended");
  const epic = await store.createEpic({ productId: id, title: `${name}'s epic`, creatorSessionId: origin.id });
  const held = Object.fromEntries(Object.keys(PER_UNIT).map((k) => [k, 0])) as Record<UnitCount, number>;
  const accountId = await poolAccount(store, id);
  return { id, origin: origin.id, originRef: origin.ref!, hub, hubSession: hubSession.id, epic: epic.id, last: hub, lastDoc: "", units: 0, held, accountId };
}

/** The first account of the pool a product runs on: its own, else its client's, else All clients' (AFK-2754). */
async function poolAccount(store: UnitStore, productId: string): Promise<string> {
  const clientId = (await store.getProduct(productId))?.clientId ?? null;
  const members = await store.listPoolMembers();
  const at = (level: PoolLevel) => members.find((m) => m.level.kind === level.kind && (level.kind === "all" || ("id" in m.level && "id" in level && m.level.id === level.id)))?.accountId;
  const account = at({ kind: "product", id: productId }) ?? (clientId ? at({ kind: "client", id: clientId }) : undefined) ?? at({ kind: "all" });
  if (!account) throw new Error("All clients' model account pool is empty");
  return account;
}

/**
 * The real board's week of Code health's records (AFK-11279), read with
 * `query_history` at 04:45 UTC on 28 Nov 2026: 1,175, 1,534 and 1,521
 * landings landed in the three weeks to 23 Nov, every product's, each of
 * which runs `code-health` once the count is on every landing; 1,292 Verify
 * rounds in the seven days before, each opened by an ask, with the asks a
 * gate refused besides; and 33 repos on active products, each read at main
 * once a day. Raised as `REAL` is, two weeks ahead (rule 2.26): the seed
 * puts them on the afk stand-in's neighbour, whose landings no schedule
 * reads, so Metrics' Code health section reads at size.
 */
export const WEEK_OF_CODE_HEALTH = {
  landings: 1_700,
  asks: 1_500,
  repos: 40,
};

/**
 * The real board's week of spend (AFK-3082), read with `query_history` at
 * 01:09 UTC on 29 Nov 2026 (AFK-10769): 32,957 rows in seven days, 22,528 of
 * them a classifier's with no session, and 10,429 on 3,790 sessions. Of those:
 * 5,841 on 1,043 Dos; 1,511 on 1,491 Verifies; and 4,588 on 2,747 roles and
 * explorations at product altitude, 771 stamped with the todo a turn served
 * and 463 shared, over 2,216 shares. Kept at that week when read again at
 * 02:27 UTC on 31 Dec 2026 (AFK-15288): a holiday week's 2,582 rows, 1,591 of
 * them a classifier's, since a smaller week here would make the tier's spend
 * reads easier than the hub's have been.
 * The pace's spend statement reads every row of the week through the spend
 * seam (`spendTodos`), so it costs what they cost: AFK-1945's form took
 * 2.6 to 5 s over them, where a board of a turn a unit read it in 31 ms.
 */
export const WEEK_OF_SPEND = {
  classifierRows: 22_528,
  doRows: 5_841,
  verifyRounds: 1_491,
  productRows: 4_588,
  productSessions: 2_747,
  stampedRows: 771,
  sharedRows: 463,
};

/**
 * What one unit carries of it: a 158th, the units a board of `REAL` holds,
 * rounded up, so the tier's 150 hold about 95% of the board's week. Its Dos
 * are the unit's own five; its Verify rounds are ten over four of its
 * todos; its product sessions are its exploration and 17 over six roles.
 */
export const SPEND_PER_UNIT = (() => {
  const per = (n: number) => Math.ceil(n / unitsForReal(REAL));
  return {
    classifierRows: per(WEEK_OF_SPEND.classifierRows),
    doRows: per(WEEK_OF_SPEND.doRows),
    verifyRounds: per(WEEK_OF_SPEND.verifyRounds),
    productRows: per(WEEK_OF_SPEND.productRows),
    productSessions: per(WEEK_OF_SPEND.productSessions),
    stampedRows: per(WEEK_OF_SPEND.stampedRows),
    sharedRows: per(WEEK_OF_SPEND.sharedRows),
  };
})();

/**
 * What a row of each kind cost on the board's week, on average (0.014, 2.03,
 * 0.92 and 3.05 dollars, as `WEEK_OF_SPEND` was read), to the nearest binary
 * fraction, so the sums a list shows are exact and a payload grows with its
 * rows, not its digits.
 */
const ROW_USD = { classifier: 0.015625, do: 2, verify: 0.875, product: 3 };
/** The roles whose turns the board's product-altitude spend is, beside explorations. */
const ROLES = ["ops_manager", "tech_lead", "delivery_lead", "security_lead", "ux_manager", "product_manager"] as const;

const WEEK = 7 * 24 * 3600 * 1000;
/**
 * How long the units' current window runs on past the first unit's seeding
 * (AFK-3199): a read made within a day of the seed reads the window every
 * unit's week of spend falls in, whatever the wall clock says.
 */
const WINDOW_AHEAD = 24 * 3600 * 1000;

/**
 * Words of a real item's length (AFK-2105): a list's payload is what grows
 * with it, so the unit's items carry as much as the real board's do.
 */
function words(n: number, what: string): string {
  const sentence = `${what} says what it is about, why it matters now and what happens next, as a real one does. `;
  return sentence.repeat(Math.ceil(n / sentence.length)).slice(0, n).trimEnd();
}

/**
 * The real board's Inbox items by kind, read on 23 Oct 2026 (AFK-2105): its
 * 18 open stored questions averaged 628 characters of question and 351 of
 * options; its 16 open asks 508 of body, 793 of steps and 787 of working;
 * its 15 pending amendments 2,311 characters of old string and 7,047 of
 * edit in all. On the wire those were about 3.8 KB a question, 5.6 KB an ask
 * and 14 KB an amendment.
 */
const SIZES = { question: 628, option: 160, askBody: 508, askStep: 260, askWorking: 260, amendmentOld: 2311, amendmentNew: 4736 };

/**
 * The Security lead's history a unit adds (AFK-3567): the real board's afk
 * settled 25 guarded landings on 28 Oct 2026, their diffs 9.8 KB a hold on
 * average, and held 4,050 open findings at HIGH or above under 101 sources
 * on 2 Nov. The budgets' board holds 2 units a product at N, so a unit
 * settles more than half the 5 holds the guardrail card shows and opens more
 * than half the 8 findings the vulnerability card shows: each capped answer
 * is at its cap from the first measure, and measured flat after (rule 2.7).
 */
const SECURITY = { holds: 3, holdDiff: 9800 };

const question = (who: string) => ({
  question: words(SIZES.question, `${who}'s question`),
  options: [
    { label: "Yes", description: words(SIZES.option, "Yes"), recommended: true },
    { label: "No", description: words(SIZES.option, "No") },
  ],
});

/**
 * One unit of board: everything a board accumulates as it is worked. Every
 * session in it has ended with no CLI session, so a boot on a board of units
 * resumes and wakes nobody. Where the product has `upTo`, a shape that would
 * take a count past it is left out, or its todo left off Activity, out of
 * the epic, unplaced or not needing the hub.
 * - an exploration, which filed the unit's open todo, so each of an epic's
 *   members has a filer of its own (AFK-2105);
 * - that open todo, in its epic, with a document, both naming the hub,
 *   needing the hub and the previous unit's todo (in chains of `CHAIN`), with
 *   a Do on it;
 * - in the Inbox: the exploration open on a question it stored for the user,
 *   the Do's question stored too, and an ask and a trust todo whose Ops
 *   policy amendment waits, already told, each at the real board's size;
 * - a placed todo nobody has started, in the epic, readiness-checked and
 *   needing that open todo, so the ready sweep holds it; or, for the first
 *   `startablePlaced` units, out of the epic and needing nothing, so the
 *   schedule takes it as it comes;
 * - a Do on the hub, as a revive leaves one, which filed a todo with a Do
 *   on it, as a Do files what it finds, and filed the ask and the trust todo;
 * - a todo on Activity with a Do on it resting a year out, and a closed one
 *   still there, whose Do's question nobody now waits on;
 * - a closed week of spend before the current window, each unit's a week
 *   before the last's: two limit readings and a turn;
 * - and this week's, a 158th of the board's (`SPEND_PER_UNIT`), dated over
 *   the six days before it was added: a classifier's rows on its
 *   product, rows on its five Dos, Verify rounds on four of its todos, and
 *   rows on its exploration and roles, some stamped with a todo of its
 *   and one shared by two.
 */
export async function addUnit(store: UnitStore, p: BoardProduct): Promise<void> {
  const n = ++p.units;
  const ended = async (todoId: string) => {
    const s = await store.createSession("todo", todoId, "Do", "do");
    await store.setSessionStatus(s.id, "ended");
    return s;
  };
  room(p, { productOpenTodos: 4, productClosedTodos: 1 });
  const inbox = room(p, { inboxItems: 4, sessions: 2, liveExplorations: 1, productOpenTodos: 2 });
  const free = n <= (p.startablePlaced ?? 0);
  const inEpic = room(p, { epicMembers: free ? 1 : 2 });
  const names = room(p, { mentions: 2 });

  const exploration = await store.createSession("product", p.id, `Exploration ${n}`);
  await store.setSessionStatus(exploration.id, "ended");
  if (inbox) await store.deferQuestion({ productId: p.id, todoId: null, sessionId: exploration.id, ...question(`Exploration ${n}`) });

  const filed = { creator: "agent" as const, sessionId: exploration.id };
  const after = names ? `, after ${p.hub.ref}` : "";
  const todo = await store.createTodo(p.id, `Unit ${n}`, filed, `Unit ${n}'s body${after}.`);
  if (inEpic) await store.setTodoEpic(BY_PLATFORM, todo.id, p.epic);
  p.lastDoc = (await store.createDoc({ todoId: todo.id }, `Unit ${n}'s plan`, `A plan${after}.`)).id;
  if (room(p, { neededBy: 1 })) await store.addTodoNeed(BY_PLATFORM, todo.id, p.hub.id);
  if (p.last.id !== p.hub.id && (n - 1) % CHAIN !== 0) await store.addTodoNeed(BY_PLATFORM, todo.id, p.last.id);
  p.last = todo;
  const doSession = await ended(todo.id);
  if (inbox) await store.deferQuestion({ productId: p.id, todoId: todo.id, sessionId: doSession.id, ...question(`Unit ${n}`) });

  const placed = await store.createTodo(p.id, `Placed ${n}`, BY_HUMAN, `Placed ${n}'s body.`);
  if (inEpic && !free) await store.setTodoEpic(BY_PLATFORM, placed.id, p.epic);
  if (!free) await store.addTodoNeed(BY_PLATFORM, placed.id, todo.id);
  await store.markReadinessChecked([placed.id]);
  if (room(p, { roadmapRows: 1 })) await store.placeRow(BY_PLATFORM, p.id, `todo:${placed.id}`);

  const hubDo = await ended(p.hub.id);
  const found = await store.createTodo(p.id, `Found ${n}`, { creator: "agent", sessionId: hubDo.id });
  // What afk read the placed todo's proof waits for (AFK-3166): an install, a day, and the found todo's landing.
  await store.setWaitReading(placed.id, { anchor: { kind: "install" }, windowHours: 24, event: null, provesAfter: [found.ref] }, "sonnet");
  const foundDo = await ended(found.id);
  if (inbox) {
    const byHubDo = { creator: "agent" as const, sessionId: hubDo.id };
    await store.fileHold({
      productId: p.id,
      hold: "ask",
      title: `Ask ${n}`,
      body: words(SIZES.askBody, `Ask ${n}`),
      action: null,
      check: null,
      working: { wall: "physical", platform: "A device", why: words(SIZES.askWorking, "The wall"), tried: words(SIZES.askWorking, "What was tried") },
      steps: [1, 2, 3].map((i) => ({ text: words(SIZES.askStep, `Step ${i}`) })),
      filedBy: byHubDo,
      forTodos: [],
    });
    const trust = await store.fileHold({
      productId: p.id,
      hold: "trust",
      title: `Trust ${n}`,
      body: words(SIZES.askBody, `Trust ${n}`),
      action: null,
      check: null,
      filedBy: byHubDo,
      forTodos: [],
    });
    const amendment = await store.draftAmendment({
      productId: p.id,
      trustTodoId: trust.hold.id,
      sessionId: hubDo.id,
      oldString: words(SIZES.amendmentOld, `The entry amendment ${n} replaces`),
      newString: words(SIZES.amendmentNew, `The entry amendment ${n} writes`),
      replaceAll: false,
    });
    // Told, as one the ops manager has already been woken for: a boot wakes nobody over it.
    await store.markAmendmentTold(amendment.id);
  }

  await securityHistory(store, p, n, [todo, found, placed]);

  const cards = room(p, { cards: 2 });
  const active = await store.createTodo(p.id, `Active ${n}`, BY_HUMAN);
  if (cards) await store.setTodoOnActivity(BY_PLATFORM, active.id, true);
  const activeDo = await ended(active.id);
  // Resting a year out, as a Do waiting on the world does: on Activity, but no Inbox item, as a parked one would be.
  await store.setTodoRest(BY_PLATFORM, active.id, { at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(), why: "Waits on the world.", for: "blocked" });
  const closed = await store.createTodo(p.id, `Closed ${n}`, BY_HUMAN);
  if (cards) await store.setTodoOnActivity(BY_PLATFORM, closed.id, true);
  // A question its todo closed under: nobody waits on it, and a read must
  // leave it out without writing (AFK-721).
  const closedDo = await ended(closed.id);
  await store.deferQuestion({
    productId: p.id,
    todoId: closed.id,
    sessionId: closedDo.id,
    question: `Closed ${n}'s question?`,
    options: [{ label: "Yes" }, { label: "No" }],
  });
  await store.setTodoState(BY_PLATFORM, closed.id, "closed");

  windowResets ??= Date.now() + WINDOW_AHEAD;
  const start = windowResets - ++seededWeeks * WEEK - WEEK;
  const resetsAt = new Date(start + WEEK).toISOString();
  const at = (ms: number) => new Date(start + ms).toISOString();
  await store.recordLimitReading({ accountId: p.accountId, at: at(0), window: "seven_day", resetsAt, utilization: 0 });
  await store.recordLimitReading({ accountId: p.accountId, at: at(6 * 24 * 3600 * 1000), window: "seven_day", resetsAt, utilization: 0.1 });
  const event = await store.appendSessionEvent(doSession.id, "sdk", { type: "result", total_cost_usd: 1 });
  await store.recordTurnSpend({ accountId: p.accountId, sessionId: doSession.id, eventSeq: event.seq, at: at(60_000), cumUsd: 1, label: `Unit ${n}` });

  const worked = [
    { todoId: todo.id, sessionId: doSession.id },
    { todoId: found.id, sessionId: foundDo.id },
    { todoId: active.id, sessionId: activeDo.id },
    { todoId: closed.id, sessionId: closedDo.id },
  ];
  await weekOfSpend(store, p, n, [...worked.map((w) => w.sessionId), hubDo.id], worked, exploration.id, [todo.id, found.id, placed.id]);
}

/**
 * A unit's settled guardrail holds and open findings (`SECURITY`). Each hold
 * is approved and told, so no sweep asks the Security lead or tells a Do
 * about it. The findings are open at HIGH and woken, so no wake fires, under
 * a source of the unit's own, one ok scan, as the real board's sources grow.
 */
async function securityHistory(store: UnitStore, p: BoardProduct, n: number, todos: Todo[]): Promise<void> {
  for (const todo of todos.slice(0, SECURITY.holds)) {
    const hold = await store.createGuardrailHold({
      productId: p.id,
      repoName: "app",
      ref: todo.ref,
      todoId: todo.id,
      sessionId: null,
      branch: "guarded",
      landingId: null,
      what: `${todo.title}'s landing`,
      digest: `unit-${n}-${todo.ref}`,
      guarded: [".afk/guardrails.yaml"],
      others: ["src/app.ts"],
      diff: words(SECURITY.holdDiff, `${todo.ref}'s guarded change`),
    });
    await store.judgeGuardrailHold(hold.id, "approve", words(SIZES.askWorking, "The verdict"), "The fence");
    await store.markHoldTold(hold.id);
  }
  if (!room(p, { productOpenFindings: PER_UNIT.productOpenFindings })) return;
  const readings = Array.from({ length: PER_UNIT.productOpenFindings }, (_, i) => ({
    advisory: `GHSA-unit-${n}-${i + 1}`,
    package: `unit-${n}-package-${i + 1}`,
    installedVersion: "1.0.0",
    fixedVersion: "1.0.1",
    severity: "HIGH" as const,
    target: "package-lock.json",
  }));
  const opened = await store.recordVulnerabilityScan(p.id, `repo:unit-${n}`, { readings });
  await store.markVulnerabilitiesWoken(opened.map((f) => f.id));
}

/**
 * A unit's week of spend (`SPEND_PER_UNIT`, AFK-3082), each row dated over
 * the six days before now, so inside the units' current window (AFK-3199),
 * spread so the hours and days between fill
 * evenly whatever the counts: a classifier's rows on the product; rows on
 * the unit's Dos in turn; a Verify round of a change on each of `worked` in
 * turn, its session ended with one row, every third passed and the rest
 * sent back; and rows on its exploration and roles in turn, the first
 * `stampedRows` of them stamped with one of `stamps` and the last
 * `sharedRows` shared by the first two. Written in one `importSpend`.
 */
async function weekOfSpend(
  store: UnitStore,
  p: BoardProduct,
  n: number,
  dos: string[],
  worked: { todoId: string; sessionId: string }[],
  exploration: string,
  stamps: string[],
): Promise<void> {
  const k = SPEND_PER_UNIT;
  const now = Date.now();
  let i = 0;
  // The golden ratio's steps fill the six days evenly in any order, and each unit starts somewhere else.
  const at = () => new Date(now - (WEEK - WINDOW_AHEAD) * ((n * 0.381966 + ++i * 0.618034) % 1)).toISOString();
  const row = (source: "classifier" | "session", costUsd: number, more: { sessionId?: string; productId?: string; todoId?: string; shares?: string[] }) => ({
    source,
    costUsd,
    at: at(),
    accountId: p.accountId,
    label: source === "classifier" ? "todo kind" : null,
    ...more,
  });
  const rows = [];
  for (let j = 0; j < k.classifierRows; j++) rows.push(row("classifier", ROW_USD.classifier, { productId: p.id }));
  for (let j = 0; j < k.doRows; j++) rows.push(row("session", ROW_USD.do, { sessionId: dos[j % dos.length] }));
  for (let j = 0; j < k.verifyRounds; j++) {
    const { todoId, sessionId } = worked[j % worked.length];
    const round = Math.floor(j / worked.length) + 1;
    const v = await store.createVerification({
      productId: p.id,
      todoId,
      doSessionId: sessionId,
      repoName: "unit",
      branch: `unit-${n}`,
      headSha: String(round).repeat(40),
      patchId: `unit-${todoId}-${round}`,
      messagesId: "m".repeat(64),
      round,
      proof: "Ran the suite.",
      disputes: [],
      rulings: [],
    });
    const s = await store.createSession("product", p.id, `Verify · round ${round}`, "verify");
    await store.setSessionVerifyKind(s.id, "change");
    await store.startVerification(v.id, s.id);
    await store.endVerification(v.id, round % 3 === 0 ? "passed" : "sent_back", [], null);
    await store.setSessionStatus(s.id, "ended");
    rows.push(row("session", ROW_USD.verify, { sessionId: s.id }));
  }
  const sessions = [exploration];
  for (let j = 1; j < k.productSessions; j++) {
    const role = ROLES[(j - 1) % ROLES.length];
    const s = await store.createSession("product", p.id, `${role} · unit ${n}`, role);
    await store.setSessionStatus(s.id, "ended");
    sessions.push(s.id);
  }
  for (let j = 0; j < k.productRows; j++) {
    const sessionId = sessions[j % sessions.length];
    const stamp = j < k.stampedRows ? { todoId: stamps[j % stamps.length] } : j >= k.productRows - k.sharedRows ? { shares: stamps.slice(0, 2) } : {};
    rows.push(row("session", ROW_USD.product, { sessionId, ...stamp }));
  }
  await store.importSpend(rows);
}

/**
 * When the units' current window resets, set as the first unit is seeded:
 * every unit's closed week comes before the last's, whatever its product, so
 * no two share one, and its week of spend falls in the window after them.
 */
let windowResets: number | null = null;
let seededWeeks = 0;

export async function addUnits(store: UnitStore, p: BoardProduct, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await addUnit(store, p);
}
