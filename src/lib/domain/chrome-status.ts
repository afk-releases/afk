/* ---------- the chrome's own status ---------- */

import type { AskWall } from "../walls";
import type { ReleaseHold } from "./releases";
import type { AccountProvider } from "./clients";
import type { DeliveryState, EvidenceItem } from "./declared-tools";
import type { ImageState, InboxKind } from "./delivery-chains";
import type { DemoCue } from "./demo-deck";
import type { KiroSeatFacts } from "./kiro-seat";
import type { Actor, RoleJob } from "./jobs";
import type { CheckRunKind, CheckRunState } from "./check-runs";
import type { VerifiedHow } from "./releases";
import type { CheckSelection } from "./check-selection";
import type { SpendKind } from "./spend";
import type { CodeHealthMetrics } from "./metrics-code-health";
import type { LandingState, TodoHold, TodoKind, VerificationState } from "./todos";

/**
 * What the sidebar tree lists: clients, each with the live products beneath
 * it. Trees list live things; a client's page lists the whole portfolio.
 */
export interface NavTree {
  clients: {
    id: string;
    name: string;
    /** What `/c/<slug>/…` names it by (AFK-829). */
    slug: string;
    /** `demo` is the product's demo cue (AFK-446), null when there is nothing to find. */
    /** `rolesOn` is which managers are on: the sidebar marks the others Off (AFK-829). */
    /** `managed` is false where another team runs it (AFK-2647): the sidebar lists only what applies, and the switcher says Unmanaged. */
    products: { id: string; name: string; slug: string; demo: DemoCue | null; rolesOn: RoleJob[]; managed: boolean }[];
  }[];
}

/**
 * GET /api/status — the one poll behind the app chrome: the sidebar's tree
 * and every pill on the status bar. Separate endpoints would each poll at the
 * app's cadence for the sake of a strip 24px tall.
 */
export interface AppStatus {
  nav: NavTree;
  /**
   * Every prefix refs are minted under, rotated-away ones included. The root
   * layout seeds these server-side so prose auto-links on first paint; they
   * ride the status poll as well so a tab left open across a rotation heals
   * itself within a tick instead of needing a refresh (TODO-121).
   */
  refPrefixes: string[];
  /**
   * afk's own version against origin's main (AFK-159), or null on a server
   * that is not a release — a dev server, which has nothing to install over.
   * Rides the chrome's poll because the badge is chrome: only what the
   * chrome draws of it (AFK-3924).
   */
  release: ReleaseChrome | null;
  /** The Ready queue (AFK-253): what the status bar pill and the cap stepper read (AFK-255). */
  queue: QueueStatus;
  /**
   * Each Claude account's own weekly and five-hour utilisation (AFK-316,
   * per account since AFK-429). The gauges in the status bar and the page
   * header's phone chip both read this one field. There is one entry per
   * account that has ever reported a reading, the default first, and the
   * list is empty on a board with no reading stored.
   */
  limits: AccountLimitStatus[];
  /**
   * Each paid account's budgets and what each period has spent (AFK-840):
   * the status bar's dollars meter and its popover read it. Every paid
   * account, budgets set or not; an Admin at All clients' read only, as
   * `limits` is.
   */
  budgets?: AccountBudgetStatus[];
  /**
   * The Inbox as the chrome reads it (AFK-723): its items' keys and nothing
   * else. The rail's and the phone tab's count is how many, and each page
   * closes the notifications whose items have all left. The items themselves
   * are `/api/inbox`'s, read only where they are shown.
   */
  inbox: {
    keys: string[];
    /**
     * Each open item's product, keyed as `keys` is, or null for one with
     * none (an install, a sealed OpenBao): what scopes the badge and gives
     * the switcher its per-product counts (AFK-829).
     */
    products: (string | null)[];
    /**
     * Who each item is addressed to, keyed as `keys` is (AFK-1040): read by
     * the server's cut for one person and never sent to a hub's person.
     * Absent on a Mac's read, all of which is its one person's.
     */
    people?: string[][];
    /**
     * Each item's client where a client owns it and no product does, keyed
     * as `keys` is (AFK-2031): what `itemReaches` reads beside `people` in
     * the server's cut, and what counts the item at its client
     * (`inboxItemAt`) in the switcher and the rail.
     */
    clients?: (string | null)[];
    /**
     * Where each item also lists, keyed as `keys` is (AFK-14296): a team's
     * item at each product of its client its requests are about, cut to the
     * products the reader sees; empty for every other item.
     */
    places?: string[][];
    /** A team's item's client's products, keyed as `keys` is (AFK-14296): read by the server's cut, and never sent to a hub's person. */
    under?: string[][];
    /** Each item's kind, keyed as `keys` is (AFK-2031): read by the server's cut beside `people`, and never sent to a hub's person. */
    kinds?: InboxKind[];
    /** Whom each is assigned to, keyed as `keys` is (AFK-13843): read by the server's cut beside `people`, and never sent to a hub's person. */
    assigned?: (string | null)[];
    /** Who each reaches as a Guest at its client, keyed as `keys` is (AFK-14304): read by the server's cut, and never sent to a hub's person. */
    guests?: string[][];
    /**
     * The keys of what is addressed to a hub person but assigned to someone
     * else (AFK-13843), beside `keys`, which is their Yours and Unclaimed:
     * never what the badge counts.
     */
    groupKeys?: string[];
  };
  /** How many explorations wait on a turn you started (`explorationsWaiting`): the rail's Explorations count. */
  explorationsWaiting: number;
  /** Who each waiting exploration waits on (AFK-1040), for the server's cut; never sent to a hub's person. */
  explorationsWaitingTo?: string[][];
  /**
   * For a person who isn't an Admin at All clients (AFK-1039): how many
   * sessions are live on the scopes they hold, which their status bar shows
   * in place of the Ready queue and its cap. Absent for everyone else.
   */
  liveHere?: number;
  /**
   * How many sessions are working now, whatever their job (AFK-1274): the
   * status bar's Working pill. Idle sessions and those waiting on a person
   * are left out (`isWorking`). An Admin at All clients' read only.
   */
  working?: number;
  /**
   * The build this server runs (AFK-723, as `/api/version` answers it):
   * `ReleaseBanner` compares it with the one baked into the page, on the
   * read every page already makes rather than a poll of its own.
   */
  version: string;
}

/** One account's gauge: `LimitStatus`, and whose it is. */
/** One budget period of a paid account (AFK-840), as the meter, the dialog and Spend read it. */
export interface BudgetPeriodStatus {
  period: "daily" | "weekly" | "monthly";
  /** The budget in dollars, or null for none set. */
  budgetUsd: number | null;
  /** What the account's ledger rows in this period came to, guessed-rate dollars included. */
  spentUsd: number;
  /** The share of `spentUsd` priced at a guessed rate. */
  guessedUsd: number;
  startsAt: string;
  resetsAt: string;
  /** When it resets, in words: "at 00:00", "Monday", "1 Nov". */
  resets: string;
  /** The month's name for a monthly period ("October"), else null. */
  label: string;
  /** Its spend has reached its budget. */
  reached: boolean;
}

/** A paid account's money (AFK-840): its three periods, the one nearest its budget, and why it holds, if it does. */
/** A client's weight over one Claude account (AFK-1187): its share of the account's money, against the others it serves. */
export interface AccountShare {
  accountId: string;
  clientId: string;
  /** 0 to 10; a client with no share set weighs 1. */
  weight: number;
}

export interface AccountBudgetStatus {
  accountId: string;
  accountName: string;
  provider: AccountProvider;
  isDefault: boolean;
  periods: BudgetPeriodStatus[];
  /** The budget nearest its limit, as a share spent; null when none is set. */
  nearest: BudgetPeriodStatus | null;
  /** Why it holds its clients' work, as the queued line says it; null when it doesn't. */
  stopLine: string | null;
}

export interface AccountLimitStatus extends LimitStatus {
  accountId: string;
  accountName: string;
  /**
   * Its provider. A Kiro seat's `week` is its month of credits (AFK-6742),
   * and it has no five-hour window. Absent on an older read.
   */
  provider?: AccountProvider;
  isDefault: boolean;
  /**
   * The meter guard holds new starts on the clients that run on it
   * (AFK-1946): its week is more than 10 points ahead of an even one, and
   * some client's work runs on it. Absent on an older read.
   */
  startsWait?: boolean;
}

/** One meter of the limit gauge. */
export interface LimitWindowStatus {
  /**
   * 0–100. `null` when `stale` — the newest reading names a window that
   * has already reset, so there is nothing live to show.
   */
  utilization: number | null;
  resetsAt: string;
  /** Where the window began, where it names its own: a Kiro seat's month of credits (AFK-6742). A week's began a week before its reset. */
  startsAt?: string;
  /** No reading has arrived since this window's own reset. */
  stale: boolean;
  /**
   * When the window was last read, changed or not (AFK-2692): the meters say
   * how old their figure is from this, since an account nothing on the board
   * runs on keeps its last reading indefinitely.
   */
  readAt: string;
  /**
   * A Kiro seat with no cap (AFK-7193): its credits used this month, null
   * where `stale`. The meters show these in place of a share, and its
   * `utilization` is 0.
   */
  uncapped?: { used: number | null };
  /** A Kiro seat's plan, overage and grants, as its newest reading this month said them (AFK-10905): the Settings row's line. */
  seat?: KiroSeatFacts;
}

/**
 * The status-bar gauge's whole read (AFK-316): the account's own
 * utilisation, and the ledger's dollars turned into a share of it by the
 * share rule (`limit-share.ts`). Only as fresh as the last turn of any live
 * session — it feeds nothing, so that is acceptable.
 */
export interface LimitStatus {
  week: LimitWindowStatus | null;
  fiveHour: LimitWindowStatus | null;
  todayUsd: number;
  /** Today's $ as a share of the week, 0–100 — null with no rate to price it on. */
  todayPercent: number | null;
  weekUsd: number;
  /** True when `todayPercent` was priced on a borrowed or missing rate. */
  approx: boolean;
}

/**
 * What a piece of work has cost, both ways (AFK-318): dollars at API list
 * price, and its share of the account's weekly limit by the share rule
 * (`limit-share.ts`). A todo's, an epic's or an exploration's — the same shape
 * on all three panes, and `null` where nothing has been recorded.
 */
export interface SpendFigure {
  costUsd: number;
  /** Share of the weekly limit, 0–100 — null with no rate anywhere to price it on. */
  percent: number | null;
  /** `percent` was priced on a borrowed rate (or none): the `≈`. */
  approx: boolean;
  /** How many distinct sessions its rows name. */
  sessions: number;
  /** Every row falls in the week now running, so "this week" is true of it. */
  thisWeek: boolean;
}

export type { SpendKind };

/**
 * What the Spend screen reads (AFK-317): one of the account's own seven-day
 * windows, cut every way the screen draws it. Every percentage is the share
 * rule's (`spendShare`, `limit-share.ts`) — points on the weekly limit, 0–100
 * — and none is worked out on the client.
 *
 * `approx` on a figure is the plan's `≈`: it was priced on a rate borrowed
 * from a neighbouring window, or a window nothing read.
 */
export interface SpendScreen {
  /**
   * The Claude account this screen is (AFK-429): every figure below is its
   * rows on its own windows. Null on a board with no account at all.
   */
  account: { id: string; name: string } | null;
  /**
   * The accounts the switcher offers: every account with Claude spend, a
   * subscription once it has reported a reading and a paid account once it
   * has a ledger row (AFK-840), the default first. The switcher shows only
   * when there are two or more.
   */
  accounts: { id: string; name: string }[];
  /**
   * The client or product every figure is cut to (AFK-830): a product's
   * rows, or a client's products' rows and its own client-wide sessions'
   * (AFK-914). Null at All.
   */
  scope: { kind: "client" | "product"; name: string } | null;
  /** What a window is: a subscription's seven-day window, or a paid account's London calendar month (AFK-840). */
  period: "week" | "month";
  /**
   * A paid account's view (AFK-840): its provider, and in the month now
   * running its three budgets with each period's spend and why it holds, if
   * it does. Null on a subscription.
   */
  paid: { provider: AccountProvider; periods: BudgetPeriodStatus[] | null; stopLine: string | null } | null;
  /**
   * A Kiro seat's view (AFK-6742): its windows are its months of credits,
   * its figures dollars as every account's are, and the month's dollars as
   * credits at its price per credit. Absent on any other account.
   */
  credits?: { provider: AccountProvider; credits: number; price: number };
  /** The window's dollars priced at a guessed rate (AFK-840): counted in `totalUsd`, and shown apart. */
  guessedUsd: number;
  /** Null on a board where the account has never reported a window: no week to show. */
  window: SpendWindow | null;
  /** The previous window's `resetsAt`, or null at the earliest one holding spend. */
  prev: string | null;
  /** The next window's `resetsAt`, or null at the window now running. */
  next: string | null;
  kinds: Record<SpendKind, SpendKindFigure>;
  /** How many distinct todos the todos-kind sessions worked on. */
  todoCount: number;
  days: SpendDay[];
  products: SpendProductRow[];
  todos: SpendItemRow[];
  explorations: SpendItemRow[];
  epics: SpendItemRow[];
  other: SpendOtherRow[];
}

export interface SpendWindow {
  startsAt: string;
  resetsAt: string;
  /** The window now running. */
  current: boolean;
  /** The window's whole ledger total, at API list price. */
  totalUsd: number;
  /** The busiest local day of the window, by dollars. */
  busiestDay: { day: string; usd: number } | null;
}

export interface SpendKindFigure {
  usd: number;
  /** Distinct sessions; for `other`, ledger rows instead (evals and classifier calls have none). */
  count: number;
}

/** One local day of the window. */
export interface SpendDay {
  /** `YYYY-MM-DD`, local. */
  day: string;
  usd: number;
  /** Each kind's dollars on the day. */
  kinds: Record<SpendKind, number>;
  /** The day has not started yet. */
  future: boolean;
}

export interface SpendProductRow {
  /** Null for spend that belongs to no product — a client's explorations. */
  productId: string | null;
  name: string;
  sessions: number;
  usd: number;
  /** Each kind's dollars. */
  kinds: Record<SpendKind, number>;
}

/** A row of the Todos, Explorations or By epic list — one thing and what it took. */
export interface SpendItemRow {
  /** The ref, or null on an exploration born before refs. */
  ref: string | null;
  title: string;
  /** Where the row opens. */
  href: string | null;
  product: string | null;
  /** Set on a client exploration, which has a client and no product. */
  client: string | null;
  sessions: number;
  usd: number;
}

/**
 * A row of the Other list: an eval run, one classifier, or a standing role
 * (AFK-345), each over the window.
 */
export interface SpendOtherRow {
  /**
   * `seat`: a Kiro seat's credits its reading counted and no session reported (AFK-6742).
   * `session`: a job's sessions that are no role's: the Verifies and the go-ahead check (AFK-10942).
   */
  source: "eval" | "classifier" | "role" | "seat" | "session";
  /** An eval's own label, a classifier's name, or a role's label — as each reads on the screen. */
  title: string;
  /** A classifier's model, as the alias the CLI was handed (`haiku`); null on an eval or a role. */
  model: string | null;
  /** What a classifier is for, in a few words; null on an eval or a role. */
  blurb: string | null;
  /** An eval run's moment; absent on a classifier or a role, each a window's worth. */
  at: string | null;
  /** The ref of the todo whose session started an eval. */
  startedFrom: string | null;
  product: string | null;
  /** How many calls a classifier row adds up, or how many sessions a role row does. */
  calls: number;
  usd: number;
}

/**
 * What the Metrics screen reads (AFK-499's plan): one calendar week, Monday
 * to Monday in this machine's local time, across every product or one. Not
 * Spend's week, which is one account's limit window on that account's clock.
 *
 * A figure that needs events from before they began is null, which the
 * screen draws as *not recorded* and never as zero. Every count, rate and
 * duration is the server's; the screen only formats them.
 *
 * Sections follow in the order they are drawn: *Without you* (AFK-500),
 * *Flow* (AFK-501), *Speed* (AFK-2373), *Unit cost* (AFK-502), *Verify*
 * (AFK-1748), *Code health* (AFK-11279) and *Asks* (AFK-464).
 */
export interface MetricsScreen {
  week: MetricsWeek;
  /** The Monday (`YYYY-MM-DD`) before, or null at the first week a Do ran in. */
  prev: string | null;
  /** The Monday after, or null at the week now running. */
  next: string | null;
  /**
   * The client or product every figure is cut to (AFK-830), or null for all
   * of them. A client's figures are its live products' together.
   */
  scope: { kind: "client" | "product"; name: string } | null;
  withoutYou: WithoutYou;
  flow: Flow;
  speed: Speed;
  unitCost: UnitCost;
  verify: VerifyMetrics;
  codeHealth: CodeHealthMetrics;
  asks: Asks;
}

/**
 * What `/api/metrics` answers while the finished weeks a look needs are
 * still being read, past the look's bound (AFK-3862, rule 2.33): the page
 * says so and asks again.
 */
export interface MetricsReading {
  reading: true;
}

export const isMetricsReading = (x: MetricsScreen | MetricsReading | MetricsUnread): x is MetricsReading => "reading" in x && x.reading === true;

/**
 * What `/api/metrics` answers while a finished week a look needs failed to
 * read and nothing good is kept (AFK-8041): the page says so, and asks again
 * at `retryAt`, when a look starts the read again.
 */
export interface MetricsUnread {
  unread: true;
  /** When a look starts the read again, as an ISO time. */
  retryAt: string;
}

export const isMetricsUnread = (x: MetricsScreen | MetricsReading | MetricsUnread): x is MetricsUnread => "unread" in x && x.unread === true;

/**
 * *Speed* (AFK-2373): how long a todo took once a Do started on it, and
 * where the time went, by week and by day. Every figure is `line-speed.ts`'s
 * (AFK-2372, AFK-2376), and its meaning is the "Line speed figures"
 * document's. A landing or a check run counts on the day it ended.
 */
export interface Speed {
  /** Six weeks, oldest first, the last of them the week shown. */
  weeks: SpeedWeek[];
  /** The week shown's seven days, Monday first. */
  days: SpeedDay[];
  /** *Where the time went*, over the todos closed done in the week shown that had a Do. */
  parts: { todos: number; rows: SpeedPart[] };
  /** The week shown's checks, by product, repo and name; a sub-second check is here too, and the screen folds it into one line. */
  checks: SpeedCheck[];
}

/** One window's figures: a week's or a day's. */
export interface SpeedFigures {
  /** Todos closed done that had a Do: what Start to close is over. */
  done: number;
  /** Median from a todo's first Do to its close; null where none closed. */
  startToCloseMs: number | null;
  /**
   * Whether the lander kept records for the window: one that ended before
   * 11 Oct 2026 has none, and every landing and check figure is null there.
   */
  recorded: boolean;
  /** Landings that ended landed, in conflict and failed. */
  landed: number;
  conflict: number;
  failed: number;
  /** Median from `land` to main having it, over the landings that landed. */
  landToLandedMs: number | null;
  /** Median from `land` to the lander starting it. */
  queueMs: number | null;
  /** Of the todos closed done that made a landing, how many, and how many landed at their first try. */
  firstTime: { todos: number; first: number };
  /** The check with the highest median of its passing runs. */
  slowestCheck: { productId: string; repo: string; name: string; medianMs: number; passed: number } | null;
}

export interface SpeedWeek extends SpeedFigures {
  monday: string;
  current: boolean;
}

export interface SpeedDay extends SpeedFigures {
  /** `YYYY-MM-DD`, local. */
  date: string;
  /** Today, so its figures are "so far". */
  today: boolean;
  /** A day still to come: every figure is empty. */
  future: boolean;
  /** The versions of afk first booted that day, oldest first, by their first 8 characters. */
  installs: { version: string; at: string }[];
}

/** The parts of Start to close, in the order the screen lists them. */
export const SPEED_PARTS = ["atWork", "verify", "queue", "landing", "landingAgain", "waitingOnYou", "held"] as const;
export type SpeedPartKey = (typeof SPEED_PARTS)[number];

export interface SpeedPart {
  part: SpeedPartKey;
  /** The todos that had any of it. */
  todos: number;
  /** Its median and 9-in-10 figure over those; null where none did. */
  medianMs: number | null;
  p90Ms: number | null;
}

export interface SpeedCheck {
  productId: string;
  /** Its product's name, for grouping at a client or All. */
  product: string;
  repo: string;
  name: string;
  /** The median of its passing runs on each day of the week shown, Monday first. */
  days: (number | null)[];
  /** The test files each day's latest passing run counted, where its runner prints them. */
  testFiles: (number | null)[];
  /** Over the week shown, and the week before it. */
  weekMs: number | null;
  lastWeekMs: number | null;
  /** The week's runs, and how many of them were lost rather than judged. */
  runs: number;
  lost: number;
}

/**
 * *Verify* (AFK-1748): how a Do's Verify rounds went, week by week, by the
 * week a round reached its verdict. What AFK-1754 tunes the round cap and
 * the lenses by. A lapsed round reached no verdict and counts nowhere; a
 * release Verify or a plan Verify is no Do's and counts nowhere here.
 */
export interface VerifyMetrics {
  /** Six weeks, oldest first, the last of them the week shown. */
  weeks: VerifyWeek[];
}

export interface VerifyWeek {
  monday: string;
  current: boolean;
  /** Rounds that reached a verdict this week: passed or sent back. */
  rounds: number;
  /** Of them, the ones that sent the change back. */
  sentBack: number;
  /** Changes, a todo's repo, whose Verify passed this week. */
  passed: number;
  /** The rounds with a verdict those changes took, the pass included: rounds per change is this over `passed`. */
  passedRounds: number;
  /** Todos closed done this week that had a Verify. */
  verifiedDone: number;
  /** The median of what their Verifies cost, in dollars; null where none. */
  costMedianUsd: number | null;
}

/**
 * *Asks* (AFK-464, Decided 8): what reached the user as an ask, week by
 * week — filed, by the wall that made it theirs; closed done, by their own
 * Close or a passing check alike; and handed back as work, with how many
 * were the user's own "an agent can do this". Overuse shows in hand-backs.
 */
export interface Asks {
  /** Six weeks, oldest first, the last of them the week shown. */
  weeks: AsksWeek[];
}

export interface AsksWeek {
  monday: string;
  current: boolean;
  /** Asks filed in the week. */
  filed: number;
  /** Of those, by wall; `none` is an ask filed before the gate that has no wall yet. */
  byWall: Record<AskWall | "none", number>;
  /** Asks closed done in the week. */
  done: number;
  /** Asks handed back as work in the week, by anyone. */
  handedBack: number;
  /** Of those, by the user rather than the ops manager's re-check. */
  handedBackByYou: number;
  /** Asks the user sent back in the week — "Can't do this…" (AFK-864); one ask counts once, by its last send-back. */
  sentBack: number;
  /** Asks the user declined in the week: closed won't do by them, with a reason its asker was told (AFK-864). */
  declined: number;
  /** Questions that handed the user an act, put to them in the week (AFK-566): on a card, a stored card or the sitting. */
  handsPut: number;
  /** Of those, by wall. */
  handsByWall: Record<AskWall, number>;
}

export interface MetricsWeek {
  /** Its Monday, `YYYY-MM-DD`, local: the name the route takes it by. */
  monday: string;
  startsAt: string;
  endsAt: string;
  /** The week now running, so its figures are "so far". */
  current: boolean;
}

/** How much of the week the platform got done without you, over Do sessions only. */
export interface WithoutYou {
  /** Six weeks, oldest first, the last of them the week shown. */
  weeks: WithoutYouWeek[];
  /** Each product with a Do ending in the week, most Do first. Empty when scoped to one. */
  byProduct: WithoutYouProductRow[];
  /** The five todos whose Do sessions waited longest on you in the week. */
  longestWaits: LongestWaitRow[];
}

export interface WithoutYouWeek {
  monday: string;
  current: boolean;
  /** Do sessions whose last end fell in the week. */
  doEnded: number;
  /** Of those, ended cleanly with nothing typed after the opening prompt and no card. */
  handsOff: number;
  /** Time a Do waited on you inside the week; null before rest events began. */
  waitingMs: number | null;
  /** The part of it that asked you something: cards, and rests not counted as stuck. */
  askedMs: number | null;
  /** The part a `needs_you` rest held with nothing set to wake it. */
  stuckMs: number | null;
  /** Questions settled without you, whoever answered them; null before routing began. */
  answered: number | null;
  /** Questions on the question cards that reached you. */
  cameToYou: number | null;
  /** Cards that reached you: questions and permissions. */
  cards: number;
  questionCards: number;
  permissionCards: number;
}

export interface WithoutYouProductRow {
  productId: string;
  name: string;
  doEnded: number;
  handsOff: number;
  waitingMs: number | null;
  cameToYou: number | null;
}

export interface LongestWaitRow {
  ref: string;
  title: string;
  kind: TodoKind | null;
  /** An ask or a trust todo, whose row wears its hold's icon (AFK-1837). */
  hold: TodoHold | null;
  /** An ask carrying a click op, whose row wears its own mark (AFK-10492). Absent from a release before. */
  clickOp?: true;
  /** A milestone, whose row wears the Flag (AFK-3404). Absent from a release before. */
  milestone?: boolean;
  product: string;
  href: string;
  waitMs: number;
  askedMs: number;
  stuckMs: number;
  /** Which share was the larger: the row's dot. */
  mostly: "asked" | "stuck";
  /** How many separate waits made up the total. */
  waits: number;
  /** The latest rest's line or the latest card's question, whichever came last. */
  latest: string | null;
}

/**
 * What went through, and how long it waited before anyone started it
 * (AFK-501). Every figure is over todos, not sessions: a todo belongs to the
 * week it was filed or closed in.
 */
export interface Flow {
  /** Six weeks, oldest first, the last of them the week shown. */
  weeks: FlowWeek[];
  /** Todos open now, whatever week is shown. */
  openNow: number;
}

export interface FlowWeek {
  monday: string;
  current: boolean;
  /** Todos filed in the week. */
  filed: number;
  /** Todos closed in the week, *done* and *won't do*. */
  done: number;
  wontDo: number;
  /**
   * How many todos the medians are over: closed *done* in the week, having
   * had at least one Do session. Medians are null where that is none.
   */
  led: number;
  /** Median filed to closed. */
  leadMs: number | null;
  /** Median filed to the first Do session's start. */
  waitingMs: number | null;
  /** Median first Do session's start to closed. Medians don't add up. */
  workingMs: number | null;
}

/**
 * What a finished todo costs, and what the week spent that was no session's
 * (AFK-502). Dollars are API-equivalent: the real cost is the share of the
 * weekly limit, which stays on Spend.
 */
export interface UnitCost {
  /** One row per kind, in `TODO_KINDS` order, whether or not any was done. */
  kinds: UnitCostKind[];
  overhead: Overhead;
}

/**
 * The median cost of a kind's done todos, week by week. A todo's cost is
 * every spend row Spend puts on it (`spend.ts`'s `RESOLVED`), all time. A
 * done todo with no spend of its own was paid for on another todo and is
 * left out.
 */
export interface UnitCostKind {
  kind: TodoKind;
  /** Six weeks, oldest first: the median in dollars, or null where none was done. */
  medians: (number | null)[];
  /** How many done todos each median is taken over. */
  counts: number[];
}

/** The week's ledger grouped as Spend groups it, in dollars. */
export interface Overhead {
  /** Session turns: Spend's *todos* and *explorations* together. */
  sessionsUsd: number;
  /** Classifier calls and eval runs: Spend's *other*. */
  otherUsd: number;
  /** The share of last week's spend that was no session's, 0–1; null where last week spent nothing. */
  lastWeekShare: number | null;
}

/** The Ready queue, derived at every read and never stored (AFK-253, ADR 0029). */
export interface QueueStatus {
  /**
   * Where Dos run, and how much room each has (AFK-1188): the local cell
   * off a hub, every hosted cell on one.
   */
  cells: QueueCell[];
  /**
   * What holds a slot (AFK-2041): off a hub, every holder of the local
   * cell's slots (`slotsHeld`: Dos, hand starts included, Verifies and
   * landings); on a hub, the live Dos.
   */
  live: number;
  /**
   * How many todos are queued (AFK-1184): in some product's order, nobody
   * on them, and not held by a stop, ice, a day or a wait — with the due
   * rests, which wait on headroom as they do.
   */
  queued: number;
  /**
   * What the queue is stalled on, oldest filed first: every todo in some queued
   * todo's needs closure that will not finish by itself — parked, won't do,
   * iced, scheduled, or open and outside the order. Empty while healthy.
   */
  stalledOn: string[];
  /**
   * Queued todos and due rests waiting for an account their owner may use
   * (AFK-1053), oldest filed first: their client's subscription is someone
   * else's. Frees itself once the client's account serves the owner, or the
   * work is reassigned to the holder.
   */
  heldForAccount: string[];
  /**
   * Each of `heldForAccount`'s product ids, in the same order (AFK-4045), as
   * the Inbox keeps `products` beside `keys`: what the status read cuts by a
   * person's sight and Activity by its scope. Absent from a server of the
   * release before, which sent the refs alone.
   */
  heldForAccountProducts?: string[];
  /**
   * The same queue product by product (AFK-979): what Overview's Ready and
   * Working tiles count at a client or a product, and what holds each.
   * Every product with a queued todo, a due rest or a live Do, by name.
   */
  products: QueueProduct[];
  /**
   * What holds work back (AFK-1274), one entry per thing, read off the
   * holds the sweep decides: the status bar's Held pill and its menu. Empty
   * while nothing is held, and never a cell that is only full.
   */
  held: HeldFlag[];
}

/** The status bar's Working menu (AFK-1274): one block per cell with anything live. */
export interface WorkingRead {
  hub: boolean;
  cells: WorkingCell[];
}

export interface WorkingCell {
  id: string;
  name: string;
  kind: "local" | "hosted";
  /** The local cell's ceiling; null for a hosted cell, whose room is memory. */
  ceiling: number | null;
  /**
   * What holds its slots, idle Dos included: the pips. On the local cell, the
   * ready sweep's one count (AFK-2287): live Dos, live Verifies and running
   * landings; on a hosted cell, its live Dos.
   */
  doSlots: number;
  /** Under a hosted cell's Kubernetes placement (AFK-2627), its sessions on a node and those waiting for one, from its pods; absent elsewhere. */
  queue?: { running: number; waiting: number };
  /** By client, the heaviest first; the menu heads them only where there are several. */
  clients: {
    id: string;
    name: string;
    weight: number | null;
    /** What of its work holds a slot in this cell, counted as `doSlots` is. */
    doSessions: number;
    sessions: WorkingRow[];
  }[];
}

/** One working session in the Working menu, or a running landing holding a slot (AFK-2287). */
export interface WorkingRow {
  /** The session's id, or the landing's. */
  id: string;
  ref: string | null;
  title: string;
  /** Its job as the menu says it: Do, Exploration, Security lead… or "landing". */
  job: string;
  /** Holding a slot, as a Do, a Verify or a landing does: the filled square. */
  slot: boolean;
  /** Opens the session. */
  href: string | null;
}

/**
 * One thing holding work back, as the status bar's Held pill says it
 * (AFK-1274). `waiting` counts the queued todos and due rests it holds.
 */
export type HeldFlag =
  | {
      kind: "paused";
      cell: string;
      by: string | null;
      at: string;
      strength: "todos" | "turn" | "now";
      /** What still holds its slots, as the pause lets them finish (AFK-2041). */
      live: number;
      waiting: number;
    }
  | { kind: "over"; cell: string; live: number; ceiling: number }
  /**
   * A wholly held pool (AFK-2754): an account at its weekly limit, at its
   * ceiling or out of credits (`stop` null, `limit` saying which), or one
   * stopped on money or its credential (`stop` says how). For a pool of
   * several, `account` is the one that comes back first, and `pool` names
   * the level and when.
   */
  | {
      kind: "account";
      account: string;
      stop: string | null;
      /** With `stop` null: a ceiling below 100, or a Kiro seat's credits used up (AFK-10677); absent, a full week. */
      limit?: "ceiling" | "credits";
      resetsAt: string | null;
      refs: string[];
      pool?: { name: string; size: number; backAt: string | null };
    }
  /** Work waiting for an account its owner may use (AFK-1053), with the clients it is on. */
  | { kind: "holder"; refs: string[]; clients: { name: string; slug: string }[] }
  /** Nothing working while work waits: the cell's ceiling is 0. */
  | { kind: "no-room"; cell: string; waiting: number }
  /** Nothing working while work waits: every product with work waiting has spent a week at the pace over the last 7 days. */
  | { kind: "pace"; waiting: number }
  /**
   * The meter guard holds a client's new starts (AFK-1946): with `room`,
   * its accounts' room would run low before the next one is back
   * (AFK-8265), `when` naming that one as the line does; without it, with no
   * rate to read, they run more than the guard's points ahead of their
   * windows, `points` where the installation set its own (AFK-8998), else
   * 10. `ahead` is their lead on an even window under either rule, kept a
   * number so the release before still reads the flag. `accounts` is how
   * many it read, a pool's being more than one, and `seats` how many of them
   * are Kiro seats (AFK-10678), absent with none; `line` says it whole.
   * `started` names the tier-1 upkeep that started anyway (AFK-3084), absent
   * with none.
   */
  | {
      kind: "meter";
      client: string;
      ahead: number;
      room?: true;
      accounts: number;
      seats?: number;
      when?: string;
      points?: number;
      line: string;
      refs: string[];
      started?: string[];
    }
  /**
   * An open incident the sweep passed over (AFK-4027), one flag each, as
   * soon as it is stamped, even where the only reason is a full cell: when
   * it was marked, and why it waits in the words of AFK-3995's stamp. `slug`
   * is its product's, for the link to its Plan.
   */
  | { kind: "incident"; ref: string; slug: string; markedAt: string; line: string };

/** One product's part of the queue (AFK-979). */
export interface QueueProduct {
  productId: string;
  /** Its queued todos and due rests, as `queued` counts them. */
  queued: number;
  /** Its queued todos whose needs will not finish by themselves (`stalledOn`'s). */
  stalled: number;
  /** Its live Do sessions that hold a slot. */
  live: number;
  /** When the longest-running of them started; null with none. */
  liveSince: string | null;
  /** Its first todo the sweep could start, and where that falls in the sweep's one list across products. */
  next: { ref: string; at: number } | null;
  /** When its placed order runs out at its pace (AFK-1187: the chosen one, else last week's rate) (AFK-1184); null with no pace yet or nothing placed. */
  runOutAt: string | null;
  /** Its client's Claude account is at its weekly limit, or a paid account's budget or provider stop holds it (AFK-840), so nothing of it starts. */
  accountAtLimit: boolean;
  /** Why, as the queued line says it, where `accountAtLimit` (AFK-840). Absent on an older read. */
  accountStop?: string | null;
  /** How many of its queued todos and due rests wait for an account their owner may use (AFK-1053). */
  accountHeld: number;
  /** Its own spend ceiling is reached, so nothing new of it starts (AFK-342). */
  overCeiling: boolean;
  /**
   * Why its next start waits on its pace (AFK-1266), as `paceHold` says it:
   * "the last 7 days spent $840, a week at $120 a day". Null where the pace has room,
   * or nothing of it could start. Absent on an older read.
   */
  paceHold?: string | null;
  /**
   * Why its next start waits on the meter guard (AFK-1946), as `meterLine`
   * says it: "Acme's subscription is 12 points ahead of its week; new
   * starts wait". Null while it doesn't hold. Absent on an older read.
   */
  meterHold?: string | null;
  /**
   * Where its guard holds, its tier-1 upkeep that started anyway (AFK-3084):
   * the guard's line and their refs, oldest filed first. Absent with none.
   */
  meterStarted?: { line: string; refs: string[] };
  /**
   * Where its next start waits for room in a cell placed by Kubernetes
   * (AFK-4037): the cell, and how many of its sessions wait for room ahead,
   * as `aheadWords` says it. Null where nothing holds it there, or
   * something before room does. Absent off a hub.
   */
  roomHold?: { cellId: string; cell: string; ahead: number } | null;
  /**
   * Where its next start waits for room on its pool's accounts, kept for
   * the sessions running there (AFK-12491): the pool's level as the pool
   * section names it, and the reason, R. Null where nothing holds it there,
   * or something before it does. Absent on an older read.
   */
  roomKept?: { level: string; line: string } | null;
}

/** One cell's room, as the status bar and Settings say it (AFK-1188). */
export interface QueueCell {
  id: string;
  name: string;
  kind: "local" | "hosted";
  /** How many Dos it runs at once, where that is a count; null for a hosted cell, whose room is memory. */
  ceiling: number | null;
  /** What holds its slots: off a hub, every holder (`slotsHeld`); on one, its live Dos (AFK-2041). */
  live: number;
  /** Whether it is paused, and how hard; null while it runs. */
  pause: { strength: "todos" | "turn" | "now"; at: string; by: string | null } | null;
  /** Under a hosted cell's Kubernetes placement (AFK-2627), its sessions on a node and those waiting for one, from its pods; absent elsewhere. */
  queue?: { running: number; waiting: number };
}

/** One commit a release would install. */
export interface ReleaseCommit {
  /** Abbreviated, as `git log %h` gives it. */
  sha: string;
  subject: string;
  /** The todo its `Afk-Todo` trailer names, the first where it names several; null where it has none (AFK-2220). */
  todo?: string | null;
}

/**
 * Where afk's version is. `current` is up to date with main (or origin has not
 * answered yet); `available` means main has moved on and afk will install it
 * the moment nothing is mid-turn; `installing` covers any release under way,
 * including one started by hand; `failed` is a release of what main still is
 * that did not land, and stays so until main moves or someone tries again.
 */
export type ReleasePhase = "current" | "available" | "installing" | "failed";

/** The version as the badge and its panel show it. Built by `release-train.ts` on a hub. */
export interface ReleaseSummary {
  /** The short sha this server was built from. */
  running: string;
  /** origin's main, short, at its last answer — null before the first. */
  main: string | null;
  checkedAt: string | null;
  /** Why the last check could not reach origin, when it could not. */
  checkError: string | null;
  phase: ReleasePhase;
  /** From `running` to `main`, newest first; empty unless there is something to install. */
  commits: ReleaseCommit[];
  /** How many commits main is ahead, where `commits` lists only the newest of them (AFK-8984); absent where it lists them all. */
  commitsAhead?: number;
  install: {
    target: string;
    /** `outside`: a release this server did not start, holding the lock. */
    by: "you" | "afk" | "outside";
    /** The person who pressed Install now (AFK-1040), named as "Started by Sam Okafor"; absent where none is recorded. */
    person?: Actor | null;
    startedAt: string | null;
    /** The step a release has reached; null on a hub, whose step is `hub.step`. */
    step: number | null;
    /** The latest line the release printed. */
    line: string | null;
  } | null;
  failure: {
    target: string;
    /** A sentence without its full stop: "The build failed". */
    reason: string;
    tail: string[];
    logPath: string;
  } | null;
  /** Why the last try at main stepped back instead of installing. */
  backOff: string | null;
  /** On a hub (AFK-638): its release train, built in a cell and promoted by the hub's delivery. */
  hub?: HubReleaseView | null;
}

/**
 * What the chrome draws of the release (AFK-3924), on `/api/status` every
 * page polls: the version, its dot, its state and a failure's lines. The
 * commits and a hub's view ride `/api/release`, which the panel reads.
 */
export type ReleaseChrome = Omit<ReleaseSummary, "commits" | "commitsAhead" | "hub">;

/** The chrome's part of a summary. */
export function releaseChrome(summary: ReleaseSummary | null): ReleaseChrome | null {
  if (!summary) return null;
  const { commits: _commits, commitsAhead: _ahead, hub: _hub, ...chrome } = summary;
  return chrome;
}

/** The board setting a hub's release proof is kept in (AFK-1368, `release-proof.ts`). */
export const PROOF_SETTING = "release_proof";

/**
 * A hub's release proof (AFK-1368, `release-proof.ts`): a real Do on a
 * fixture todo, run by the board itself at the commit it boots at, as
 * staging's hub does since AFK-5519.
 */
export interface ReleaseProof {
  commit: string;
  /** `skipped`: it couldn't run: the day's proofs spent, its start refused, or the key's cap reached (AFK-5519). */
  state: "starting" | "running" | "passed" | "failed" | "skipped";
  /** The fixture todo the Do is on. */
  todo: string | null;
  sessionId: string | null;
  /** Why it failed, or what its start waits on. */
  why: string | null;
  startedAt: string;
  endedAt: string | null;
  /** Why a skipped one couldn't run, where it is one the soak's line names (AFK-10322): the day's proofs `spent`, or the key's spend `cap`. */
  cause?: ProofCause | null;
}

/** Why a release proof couldn't run, as the soak's proof line names it (AFK-10322). */
export type ProofCause = "spent" | "cap";

/** The board setting a staging hub's build of its own release is kept in (AFK-12618, `soak-build.ts`). */
export const SOAK_BUILD_SETTING = "soak_build";

/** The cell agent's pod as a build saw it, from the agent's own hello (`agent-restarts.ts`). */
export interface SoakBuildPod {
  pod: string;
  restarts: number;
  startedAt: string;
}

/**
 * A staging hub's build of its own release in its cell (AFK-12618,
 * `soak-build.ts`): the images and chart a release builds, from the source
 * the hub image carries, under the cell agent the candidate brought.
 */
export interface SoakBuild {
  /** The fixture product whose cell builds it (`AFK_SOAK_BUILD`). */
  product: string;
  commit: string;
  /**
   * `waiting` to start a try, `building`, `passed`, `failed` where the build
   * failed or the agent restarted across it, and `unrun` where it reached no
   * verdict, for the reason {@link SoakBuild.cause} names.
   */
  state: "waiting" | "building" | "passed" | "failed" | "unrun";
  /** Why it failed or couldn't run, or what it waits on. */
  why: string | null;
  /** What keeps it from a try, or kept it from a verdict, while it waits or once it stands unrun; null or absent on a fresh one, or one kept before it was said. */
  cause?: SoakBuildCause | null;
  /** How many builds were started for the commit. */
  tries: number;
  /** When the board first read the commit's build as due. */
  since: string;
  startedAt: string | null;
  endedAt: string | null;
  /** The agent's pod as the newest try started under it. */
  pod: SoakBuildPod | null;
  /** The agent's memory limit, in bytes, as its pod said it at the newest try's start; null where it didn't say. */
  limitBytes: number | null;
  /** The same, as its pod said it once the try ended, on the same pod; null until then, or where it didn't say. */
  endLimitBytes: number | null;
  /** The agent's highest own memory across the try (`peaks` in `CellAgentPod`), in bytes, from its own per-minute peaks; null until read, or where it said none. */
  peakBytes: number | null;
}

/**
 * What kept a staging hub's build of its own release from a verdict
 * (AFK-12618):
 * - `staging`: tries lost to staging itself, {@link SOAK_BUILD_TRIES} of
 *   them (the agent's pod replaced, the hub restarting, BuildKit lost, the
 *   cell's disk or reach), or no cell serving the build's product, or no
 *   afk-cell chart named by the hub;
 * - `quiet`: no try could start in time, because the cell's agent was ready
 *   but a session was still mid-turn on the board at the last look;
 * - `agent`: no try could start in time because the cell's agent never said
 *   its pod, never ran the afk-cell chart the candidate names, or never ran
 *   long enough under it, which can be the candidate's own agent failing to
 *   come up;
 * - `commit`: the hub's image names no whole commit (`AFK_BUILD_COMMIT`).
 */
export type SoakBuildCause = "staging" | "quiet" | "agent" | "commit";
export const SOAK_BUILD_CAUSES: readonly SoakBuildCause[] = ["staging", "quiet", "agent", "commit"];

/**
 * How many tries staging's own faults may take before the build stands
 * unrun: three, since one lost try is chance (a node recycled, a restart
 * under it), two in a row may be, and a third says staging needs mending.
 * A try took about 4 minutes on the kind copy's arm64 cell, so three and
 * their gaps fit well inside the 3 hours a build may wait to start.
 */
export const SOAK_BUILD_TRIES = 3;

/** The board setting a staging hub's run of afk's own setup in its cell is kept in (AFK-14021, `soak-setup.ts`). */
export const SOAK_SETUP_SETTING = "soak_setup";

/**
 * A staging hub's run of afk's own `setup:` in its cell (AFK-14021,
 * `soak-setup.ts`): check pods of the source the hub image carries, under
 * the cell agent the candidate brought, until one links its kept copy from
 * the copy's image and runs setup through it.
 */
export interface SoakSetup {
  /** The fixture product whose cell runs it (`AFK_SOAK_SETUP`). */
  product: string;
  commit: string;
  /**
   * `waiting` to start a try, `running`, `passed` where a pod linked the kept
   * copy from its image and setup passed through it, `failed` where setup
   * failed or the agent restarted across the try, and `unrun` where it
   * reached no verdict, for the reason {@link SoakSetup.cause} names.
   */
  state: "waiting" | "running" | "passed" | "failed" | "unrun";
  /** Why it failed or couldn't run, or what it waits on. */
  why: string | null;
  cause?: SoakBuildCause | null;
  /** How many tries were started for the commit. */
  tries: number;
  /** When the board first read the commit's run as due. */
  since: string;
  startedAt: string | null;
  endedAt: string | null;
  /** The agent's pod as the newest try started under it. */
  pod: SoakBuildPod | null;
  /** The pods the newest try asked for, each as `{how}`: what its setup did with the kept copy (`soak-setup-verdict.ts`). */
  pods: string[];
  /** The tail of setup's output in the pod that decided it, a failed one's error among it; null until one did. */
  tail: string | null;
  /** Until when a pod of a try lost to this hub's restart may still stand in the cell, which the next try waits out; absent where none may. */
  podUntil?: string | null;
}

/**
 * What Install now reads on a hub (AFK-638): the release the cell built last,
 * the one prepared with the change set of the hub's delivery, which Install
 * now confirms exactly, and what a preparation is doing.
 */
export interface HubReleaseView {
  /** `<product>/<target>` it promotes through; null where this hub promotes none. */
  target: string | null;
  /** The newest build that finished, built or not. */
  latest: { id: string; sha: string; state: ImageState; createdAt: string; endedAt: string | null; output: string | null } | null;
  /** The newest build that built: what the ops manager's prepare writes. */
  built: { id: string; sha: string; createdAt: string; chart: string | null } | null;
  /** A build under way. */
  building: { sha: string; createdAt: string } | null;
  prepared: {
    buildId: string;
    sha: string;
    deployCommit: string | null;
    deliveryId: string;
    state: DeliveryState;
    changeText: string;
    judgement: string | null;
    output: string | null;
    /** A newer release has built since. An evaluated one stays installable all the same (AFK-4278). */
    stale: boolean;
    /** Who prepared it (AFK-1925): the ops manager, woken for a release a waiting todo needs, afk itself (AFK-9441), or null for a person's Prepare before AFK-5520 took it off the hub. */
    by?: "ops_manager" | "afk" | null;
    /**
     * Why the last press failed before anything ran, while the delivery is
     * still evaluated (AFK-5422): its first line and the output's last lines,
     * from the delivery's row, so a restart keeps them. Null where none did.
     */
    pressFailure?: { why: string; tail: string[] } | null;
  } | null;
  /**
   * The open todos whose delivery wait the release Install now would install
   * meets (AFK-1925): the prepared one's delivery, else the newest built.
   */
  waiting?: { todoId: string; ref: string; title: string }[];
  /** Whether the release target's `deliver:` line names afk, so afk delivers a prepared release once its gates are met and Install now only goes sooner (AFK-9440). */
  byAfk?: boolean;
  /** Whether its staging step's line names afk too, so afk prepares each build itself rather than the ops manager (AFK-9441). */
  afkPrepares?: boolean;
  /** What a preparation is doing now, and why the last one failed. */
  step: string | null;
  error: string | null;
  /**
   * Install now's press on this leader (AFK-4610): from the moment it is
   * accepted, the step it is on, judging and then the delivery's own, and
   * `error` where it ended without the delivery running, such as a gate the
   * fresh judgement found unmet. Null where nobody has pressed since this
   * server started, or the press was for another delivery.
   */
  pressed?: { deliveryId: string; sha: string; by: string; startedAt: string; step: string; error: string | null } | null;
  /**
   * The ops manager's hold on new releases while it stands (AFK-5884), which
   * the line under a built release nothing has prepared says (AFK-5520); null where none stands, it has
   * lifted, or an open incident waits on the newest built release.
   */
  hold?: ReleaseHold | null;
}

/** One persisted, replayable event in a session's transcript stream. */
export interface SessionEvent {
  seq: number;
  sessionId: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

/** A stored event with its payload still the JSON text the store holds (AFK-11490), for a reader that parses one at a time. */
export type SessionEventRow = Omit<SessionEvent, "payload"> & { payload: string };

/**
 * Where a landing stands (AFK-648, ADR 0059). `queued` and `running` are in
 * flight; the rest are how it ended:
 * - `landed`: main carries it (and the git of record, unless the repo holds its push);
 * - `opened`: its checks passed and its pull request was opened — history only, from before every repo landed direct (AFK-742);
 * - `nothing`: main already carried every commit on the branch;
 * - `conflict`: it would not rebase onto main, and `result` names the files and the landings it met;
 * - `failed`: a gating check failed, or a step did, and `result` says which;
 * - `interrupted`: afk restarted under it, so it was never finished.
 */

export interface Landing {
  id: string;
  productId: string;
  repoName: string;
  sessionId: string | null;
  /** The namespace the branch is under on afk's remote: `s/<ref>/`. */
  ref: string;
  branch: string;
  /** The branch's head as the session pushed it. */
  headSha: string;
  state: LandingState;
  /** What it is doing now, while running: rebasing, a check's name, pushing. */
  step: string | null;
  /** The rebased head it landed, or the pull request's head. */
  landedSha: string | null;
  /**
   * The main it fast-forwarded from, written with `landedSha` (AFK-11423): a
   * life of it after afk restarts puts main back there where the git of
   * record refuses its push. Null wherever `landedSha` is, and on rows kept
   * before it was recorded.
   */
  movedFrom: string | null;
  /** The Verify pass its gate let through (AFK-1746): its head is `headSha`, and what landed is `landedSha`. Null where no gate applied. */
  verificationId: string | null;
  /** The structured result `land` hands back, as JSON. */
  result: Record<string, unknown> | null;
  createdAt: string;
  /**
   * When its change was first asked to land (AFK-5118): the first ask of its
   * run of asks on the branch, which a re-ask after a conflict keeps, else
   * `createdAt`. Its place in the queue, and every "asked … ago", read it.
   */
  askedAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

/** What Releases by version reads of a landing (AFK-6186): its ref, repo, landed commit and end. */
export type LandedRef = Pick<Landing, "ref" | "repoName" | "landedSha" | "endedAt">;

/** A Do's landing as its card on Activity carries it (AFK-2291): what the card's word and line say. */
export interface LandingOnCard {
  id: string;
  repo: string;
  state: LandingState;
  /** The landings ahead of it in its repo's queue, the running one included; 0 once it runs. */
  ahead: number;
  /** Its place in its repo's train while it runs, 0 the head, in the order they started (AFK-5129); null otherwise. */
  train: number | null;
  /** About how long until it starts, while queued: null where the repo has no landed run this week to go by. */
  startsInMs: number | null;
  /** What it is doing while it runs: the lander's step, or `checking:` the checks still running. */
  doing: string | null;
  /** Since when it has been doing that. */
  doingSince: string | null;
  /** The commit it landed, from its push. */
  landed: string | null;
  /** Its restart, where its record keeps one: integration's deploy after its push, before no product kept one (AFK-2282, AFK-10070). */
  restart: "restarting" | "restarted" | "held" | "failed" | null;
  /** Where its pull request on GitHub stands, on a landing through one (AFK-10415); null otherwise. */
  pull: PullOnCard | null;
}

/** A landing's pull request as its card says it (AFK-10415): what it waits on and since when. */
export interface PullOnCard {
  kind: "checks" | "approval" | "merging" | "refused" | "queue" | "held" | "following" | "woke" | "merged" | "unchecked";
  since: string | null;
  /** The approvals still needed, while it waits for them. */
  approvals: number;
  /** The wake's cause, as the band says it. */
  cause: string | null;
  /** The commit a merge put on main, once afk landed it. */
  sha: string | null;
}

/**
 * A step of a landing as its page draws it (AFK-4951): `passed`, `running`,
 * `room` (waiting for room in its cell), `need` (waiting for a check it
 * needs), `failed`, `not_run` (skipped, stopped, or past where the landing
 * ended), `reused`, or `pending`, still to come.
 */
export type LandingGraphState = "passed" | "running" | "room" | "need" | "failed" | "not_run" | "reused" | "pending" | "waiting" | "commented";

/**
 * The page's columns, left to right: Rebase onto main, Every landing, the
 * repo's checks, and main's steps. A landing through a pull request
 * (AFK-10415) has Push to GitHub as its main step, then the checks on GitHub
 * (`github`), Review (`review`: a `waiting` step waits on people, a
 * `commented` one said something on GitHub), and Merge on GitHub and
 * Update afk's main (`after`).
 */
export type LandingStage = "rebase" | "every" | "checks" | "main" | "github" | "review" | "after";

/** One step of a landing (AFK-4951): a lander step, one of its own checks, or a check of the repo. */
export interface LandingGraphStep {
  /** `rebase`, `every:<check>`, `check:<check>` (a shard's `check:<check>#<n>`), `fast-forward`, `push` or `restart`. */
  id: string;
  label: string;
  stage: LandingStage;
  /** The step that folds it on the page, where one does: `every` for the lander's own checks, `check:<name>` for a sharded check's shards. */
  group: string | null;
  state: LandingGraphState;
  /** Beside the label: a skip's reason, a reuse's commit, "timed out". */
  detail: string | null;
  /** When its run started, where it runs or ran: what the browser ticks from. */
  startedAt: string | null;
  /** Its run's time so far or taken; null where it has no run time, a wait for room it ended in included. */
  ms: number | null;
  /** When its wait began, where it waits for room or a need, or waited before it ran. */
  waitingSince: string | null;
  /** Its wait's time so far, or before it ran, apart from its run. */
  waitedMs: number | null;
  /** Its median over passing runs in the last 7 days, as Metrics reads it; null with none. */
  usualMs: number | null;
  /** The steps it needs, by id. */
  needs: string[];
  /**
   * What a check said it ran, once its `[afk] selected:` or `[afk] whole:`
   * line says (AFK-11880, AFK-11886): `selected` of `of` test files, or all
   * `of` where `selected` is null, `since` the path a whole run names.
   */
  selection?: { selected: number | null; of: number; since: string | null } | null;
}

/** One landing, whatever its state and whatever became of its Do: `GET /api/landings/[id]` (AFK-4951). */
export interface LandingView {
  id: string;
  productId: string;
  state: LandingState;
  repo: string;
  ref: string;
  /** Its todo's title, where its ref names a todo of the landing's own product. */
  title: string | null;
  /** Whether that todo's Do still sleeps on this landing, so the page says when it wakes only while it hasn't (AFK-4952). */
  doSleeps: boolean;
  /** Its branch on afk's remote: `s/<ref>/<branch>`. */
  branch: string;
  headSha: string;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  landedSha: string | null;
  /** The Verify round it passed, where it went through one. */
  verifyRound: number | null;
  /** While queued: the landings ahead of it on its repo, in queue order, and about how long until it starts. */
  queue: { ahead: { id: string; ref: string; title: string | null; state: LandingState }[]; startsInMs: number | null } | null;
  /** How many steps are done, of how many. */
  done: number;
  total: number;
  /** About how long is left, while it runs; null while any check waits for room or a step to finish has no usual time. */
  leftMs: number | null;
  /** How many of its checks wait for room in their cell. */
  waitingForRoom: number;
  steps: LandingGraphStep[];
  /** One step's output, redacted on read: the step asked for, or the one the page opens first. */
  output: { step: string; text: string | null; live: boolean } | null;
  /** A conflict's files and the commits on main they met. */
  conflict: { files: string[]; met: { sha: string; subject: string; todo: string | null }[] } | null;
  /** Why it ended, where no check's output says. */
  error: string | null;
  /** Its pull request on GitHub, where the landing went through one (AFK-10415): the rows of one pull request read as one landing. */
  pull: PullView | null;
}

/** A check on GitHub at afk's head, as the watch last read it (AFK-10415). */
export interface PullCheckView {
  name: string;
  state: "queued" | "running" | "passed" | "failed" | "skipped";
  conclusion: string | null;
  startedAt: string | null;
  endedAt: string | null;
  title: string | null;
  summary: string | null;
  url: string | null;
  app: string | null;
  /** Whether its summary is in this answer: only the shown step's is, as only its output is. */
  sent: boolean;
}

/** A Do's reply on GitHub under what it answers (AFK-10414). */
export interface PullReplyView {
  at: string;
  body: string;
  url: string | null;
}

/** A review or a comment on the conversation, with its comments on lines and afk's replies (AFK-10415). */
export interface PullReviewView {
  /** `review:<id>` or `comment:<id>`: its step's id after `review:`. */
  key: string;
  kind: "review" | "comment";
  who: string;
  bot: boolean;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  /** Which of afk's pushes it was on, where its head is one of them. */
  push: number | null;
  at: string | null;
  dismissedAt: string | null;
  body: string;
  url: string | null;
  lines: { id: number; who: string; path: string; line: number | null; body: string; replyTo: number | null; replies: PullReplyView[] }[];
  replies: PullReplyView[];
  /** Whether its words, its comments' and the replies are in this answer: only the shown step's are, as only its output is; the rest come empty, their count kept. */
  sent: boolean;
}

/** One push to the pull request, afk's numbered, or a person's commit, unnumbered (AFK-10415). */
export interface PullPushView {
  push: number | null;
  head: string;
  at: string | null;
  /** Why it was pushed: "Opened the pull request.", a person's commit's subject. */
  why: string;
  /** What came of it, where anything has yet: what, when, and what followed, which the page joins as "CodeScene commented on push 1 at 09:21, and the Do woke." */
  came: { text: string; at: string | null; then: string | null } | null;
  /** A person's commit: whose. */
  who: string | null;
}

/** A landing's pull request, its rows read as one (AFK-10415). */
export interface PullView {
  number: number;
  url: string;
  method: string;
  /** The live record's push, and its head and time. */
  push: number;
  head: string;
  pushedAt: string;
  /** When its first push was asked: how long the landing took counts from here. */
  firstAt: string;
  /** Every push, newest first. */
  pushes: PullPushView[];
  /** The checks on GitHub at the live head; empty while afk hasn't read them there yet. */
  checks: PullCheckView[];
  reviews: PullReviewView[];
  /** The approving reviews main requires, and who has given one still standing on the latest push. */
  approvals: { required: number; given: string[] };
  refused: { at: string; said: string } | null;
  closed: { who: string; at: string | null; comment: string | null; url: string | null } | null;
  /** Once merged: who merged it (null for afk), when, and the commits it put on main with their subjects. */
  merged: { by: string | null; at: string | null; commits: { sha: string; subject: string | null }[] } | null;
  /** A merge that isn't afk's checked landing: its cause, as the Do heard it. */
  unchecked: string | null;
  /** The wake that sent it back to the Do, as afk worded it, without its "pull request #n: ". */
  woke: string | null;
  /** Whose credential pushed. */
  through: { by: { kind: "app"; app: string; owner: string } | { kind: "token"; connection: string; clientName: string }; who: string | null } | null;
  /** Why the live row is being brought up to date, while it is. */
  updating: string | null;
  /** In main's merge queue, at this place where GitHub says one. */
  queue: { position: number | null } | null;
  /** Held as the lander's own step, and why. */
  held: string | null;
  /** The live record's step as the watch or the lander last said it, such as a merge being followed. */
  step: string | null;
}

/** The kinds a finding can be, which are the questions chain's: an escalated finding is asked as its kind. */
export const FINDING_KINDS = ["product", "ux", "verification", "ops", "security", "architecture"] as const;

export type FindingKind = (typeof FINDING_KINDS)[number];

/** One finding a Verify sends back: the rule it breaks, where, why it matters and the fix. */
export interface VerifyFinding {
  /** Its number, kept across rounds for the same finding: `F1`. */
  id: string;
  kind: FindingKind;
  severity: "blocker" | "major" | "minor";
  rule: string;
  where: string;
  why: string;
  fix: string;
  /** A failed release Verify's headline for the todo this finding files (AFK-2059); absent on every other Verify's. */
  title?: string;
  /**
   * A failed release Verify's: the earlier fix todo, by ref, that another
   * chain's review filed for this same finding over the same commits, which
   * its brief listed (AFK-2246). Cited rather than filed again, it takes the
   * finding's place in `fixTodos`.
   */
  cites?: string;
  /** Set by the platform: the Do disputed it last round and this round raised it again (AFK-1746, decision 15). */
  arguedTwice?: boolean;
}

/** The Do's answer to a finding it won't fix. */
export interface VerifyDispute {
  finding: string;
  why: string;
}

/**
 * One entry of a Do's criteria map (AFK-10641): a numbered acceptance
 * criterion, what shows it, and what those cases did on the merge base's
 * code. The round keeps it as data; the Verify's brief leaves it out, since
 * an eval run showed the Do's claims pulling verdicts.
 */
export interface VerifyCriterion {
  n: number;
  shownBy: string;
  atBase: string;
}

/**
 * An escalated finding's answer, and who gave it, which binds the next round.
 * Since AFK-2104 it is resolved from the store, never taken as the asker's
 * words: `ruling` and `by` are the answer and the answerer as the answer's
 * event records them, and the rest says which event that was. A row written
 * before then carries only the first three.
 */
export interface VerifyRuling {
  finding: string;
  ruling: string;
  by: string;
  /** The question put through ask_questions, as it was asked. */
  question?: string;
  /** How the answerer said they derived it, where they did (a role's, an origin's). */
  why?: string;
  /** The answer's event: its session, its seq and when it was recorded. */
  answer?: { sessionId: string; seq: number; at: string };
  /** Whether a person gave it, rather than a role or the origin (AFK-2430); absent on a row written before then, which reads as not. */
  person?: boolean;
}

/**
 * A ruling as an asker hands it over (AFK-2104): the finding, and the
 * question it put through ask_questions on it, verbatim. `ruling` and `by`
 * are the shape before AFK-2104, still accepted by the tool's input and
 * refused at run time.
 */
export interface RulingAsk {
  finding: string;
  question?: string;
  ruling?: string;
  by?: string;
}

export interface Verification {
  id: string;
  productId: string;
  todoId: string;
  doSessionId: string;
  repoName: string;
  branch: string;
  /** The branch head it reads, and the patch-id of that head's diff against main: a pass holds for any head with the same patch-id and messages. */
  headSha: string;
  patchId: string;
  /**
   * The sha256 of the branch's commit messages it reads, merge-base to head
   * in order (AFK-2716), so a reword after a pass needs a new round. Null
   * only on a round recorded before the column, which holds by patch-id.
   */
  messagesId: string | null;
  round: number;
  state: VerificationState;
  sessionId: string | null;
  /** The Do's own record of what it ran and what it saw. */
  proof: string;
  /** The Do's criteria map (AFK-10641), in its words: empty where the todo has no numbered criteria, or on a round asked before the map. */
  criteria: VerifyCriterion[];
  disputes: VerifyDispute[];
  rulings: VerifyRuling[];
  findings: VerifyFinding[];
  note: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /**
   * Its session's last failed start (AFK-4781): when, why, and how many
   * since the round was asked, which `startBackoffMs` doubles the sweep's
   * wait on, as a todo's are for a Do's start.
   */
  startFailedAt: string | null;
  startFailedWhy: string | null;
  startFailures: number;
}

/** A Do's wait on its Verify as every surface says it (AFK-1747): "its Verify · round 2", after "waiting for". */
export function verifyWaitWords(round: number): string {
  return `the Verify · round ${round}`;
}

/** A send-back, as every surface says it (AFK-1676's answers; the journey since AFK-2011): "round 1 · its Verify sent back 2 findings". */
export function verifySentBackWords(round: number, findings: number): string {
  return `round ${round} · the Verify sent back ${findings} ${findings === 1 ? "finding" : "findings"}`;
}

/** A Verify's title (AFK-1746): "Verify AFK-n · round n". */
export function verifyTitle(ref: string, round: number): string {
  return `Verify ${ref} · round ${round}`;
}
/**
 * A plan Verify round (AFK-1750, T9 of AFK-1676's plan): a Verify session that
 * reads one of an exploration's drafts, a document or a design, against the
 * product's policies and the code it touches, before `make_plan` makes it a
 * plan. It starts when asked, outside the cell's ceiling, as the exploration
 * itself runs, so it is never queued. A pass holds for the draft's content as
 * it was read (`contentKey`): `make_plan` reads one on the draft as it stands.
 */
export type PlanVerificationState = Exclude<VerificationState, "queued">;

export interface PlanVerification {
  id: string;
  productId: string;
  /** The exploration that asked, which hears the verdict. */
  explorationSessionId: string;
  /** The draft it reads: exactly one of the two. */
  docId: string | null;
  designId: string | null;
  /** What it read: `doc:<sha256 of title and text>` or `design:<id>@<version>`. */
  contentKey: string;
  round: number;
  state: PlanVerificationState;
  sessionId: string | null;
  /** What the exploration wanted it to know: the user's decisions it rests on, what to read hardest. */
  context: string;
  /** The user's answers on findings the exploration would not fix, which bind this round and every later one. */
  rulings: VerifyRuling[];
  findings: VerifyFinding[];
  note: string | null;
  createdAt: string;
  endedAt: string | null;
}

/** A plan Verify's title (AFK-1750): "Verify AFK-n's plan · round n", by the exploration's ref. */
export function planVerifyTitle(ref: string, round: number): string {
  return `Verify ${ref}'s plan · round ${round}`;
}

export type RangeReviewState = "queued" | "running" | "passed" | "failed" | "lapsed";

/** One repo's stretch of main a range review reads: after `from`, up to and including `to`. */
export interface ReviewedRange {
  repo: string;
  from: string;
  to: string;
  /** How many commits it holds. */
  commits: number;
  /**
   * Its commits no Verify read at their Do (AFK-1751), full shas, newest
   * first, each with any standing role fail or hold it carries: the release
   * Verify reads each as its Do's Verify would have. Absent where none.
   */
  unverified?: { sha: string; note?: string }[];
}

/**
 * The lander's own commit of what a landing's checks handed back (AFK-2564),
 * as its landing's result records it under `regenerated`: the one record
 * `delivery/verified.ts` knows it by, since a branch could write any trailer.
 */
export interface Regenerated {
  sha: string;
  /** The checks whose hand-back it lands. */
  checks: string[];
  /** The paths it changes. */
  paths: string[];
}

/** Whether a commit judged so is left to the range review to read: the `verified` gate is met beside it only with a range review (AFK-2564). */
export const LEFT_TO_RANGE: Record<VerifiedHow, boolean> = { do: false, export: false, role: false, regenerated: true, range: true };

/**
 * A release Verify of a delivered range (AFK-1749, T8 of AFK-1676's plan): a
 * `verify`-job session that reads the commits a delivery would carry as a
 * whole, the version's repo and the code it runs at a pin, for how they
 * interact. Queued when a chain step naming `range` is evaluated, started at
 * once and retried by its clock; a fail files a fix todo per finding.
 */
export interface RangeReview {
  id: string;
  productId: string;
  chain: string;
  /** The target whose evaluation asked for it. */
  target: string;
  /** The version's repo first, then the pinned source repo's, where it moves. */
  ranges: ReviewedRange[];
  state: RangeReviewState;
  sessionId: string | null;
  /** The session whose delivery asked for it, told of a fail; null for a person's. */
  askedBy: string | null;
  findings: VerifyFinding[];
  /** The refs of the todos filed for its findings' fixes, one per finding, on a fail. */
  fixTodos: string[];
  note: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /**
   * Its session's last failed start (AFK-4781): when, why, and how many
   * since it was asked, which `startBackoffMs` doubles the sweep's
   * wait on, as a todo's are for a Do's start.
   */
  startFailedAt: string | null;
  startFailedWhy: string | null;
  startFailures: number;
}

/** What a range review's session goes by in its peer name, `<product>/verify/range-<target>`: lower case, so never a todo's ref. */
export function rangeVerifyName(target: string): string {
  return `range-${target}`;
}

/** A range review's session title. */
export function rangeReviewTitle(target: string, ranges: ReviewedRange[]): string {
  const n = ranges.reduce((a, r) => a + r.commits, 0);
  return `Verify the range to ${target} · ${n} commit${n === 1 ? "" : "s"}`;
}

/**
 * `interrupted`: afk restarted under it, so it never ended (AFK-2013).
 * `skipped`: it declares `paths:` and the landing touched none of them, so
 * it never ran (AFK-2435). Its output says why. A skip is no pass and no
 * failure, and takes no time.
 * `stopped`: another check of its landing failed first, so the lander ended
 * it, or never began it (AFK-2483). Its output is what it printed, then why.
 * Like a skip, it is no pass, no failure of its own and no run's time.
 */

/**
 * Where a check run ran (AFK-3327): `mac` for a `where: mac` check, whichever
 * place ran its landing; `colima` for an image check in Colima's docker on a
 * Mac's afk; `cell` for one in the client's cell on a hub. A run the release
 * before recorded, or one the lander works out itself, has none.
 */
export const CHECK_RUN_PLACES = ["colima", "cell", "mac"] as const;
export type CheckRunPlace = (typeof CHECK_RUN_PLACES)[number];

/** One run of one check from `.afk/checks.yaml`, at a landing or on a schedule. */
export interface CheckRun {
  id: string;
  productId: string;
  repoName: string;
  landingId: string | null;
  name: string;
  trigger: CheckRunKind;
  sha: string;
  state: CheckRunState;
  /** The tail of its output. */
  output: string | null;
  startedAt: string;
  endedAt: string | null;
  /** Where it wasn't run, since a landed run published its key (AFK-4128): that run's commit. Null where it ran. */
  reusedFrom?: string | null;
  /** Which of its check's shards it ran as (AFK-4129), or null for a check run whole. */
  shard?: { index: number; count: number } | null;
  /** What it waits for now (AFK-4951): room in its cell, or the checks it needs; null once it runs. */
  waitsFor?: CheckRunWait | null;
  /** When its last wait began, kept once it runs: a wait for room ends where `startedAt` begins. */
  waitingSince?: string | null;
  /** What its last wait was for, kept once it runs (AFK-2484); null where it never waited, or ran before this was kept. */
  waitedFor?: CheckRunWait | null;
  /** The time its pod took before its command, as the agent in its cell read it (AFK-4131); null where none was recorded. */
  beforeMs?: number | null;
  /** The names of the checks it needs, as its row was made (AFK-4951); empty for a run recorded before. */
  needs?: string[];
  /** A release run's (AFK-11878): the test files its report failed, where it ended red and declared a report; null otherwise. */
  failedFiles?: string[] | null;
  /** A red release run's incident (AFK-11878): the ref of the one afk filed, or added a Seen again line to, for it; null until then. */
  incident?: string | null;
  /** When afk told the tech lead of this run, the third its commit lost (AFK-11878); null where it never did. */
  toldAt?: string | null;
  /** What it said it ran (AFK-11880), from its `[afk] selected:` or `[afk] whole:` line; null where it printed neither. */
  selection?: CheckSelection | null;
  /** A probe's (AFK-11882): the red release run whose search for the landing that broke it ran it; null otherwise. */
  probeOf?: string | null;
  /** A red release run's (AFK-11882): when its search for the landing that broke it ended; null until then. */
  searchedAt?: string | null;
}

/** What a check run waits for before it runs (AFK-4951). */
export type CheckRunWait = "room" | "needs";

/** What a product's `.afk/environment.yaml` declares, as the app needs it (AFK-637). */
export interface EnvironmentDeclaration {
  /** The repo carrying the file. */
  repo: string;
  /** null where the file could not be read, and `error` says why. */
  kind: "cluster" | null;
  error: string | null;
}

