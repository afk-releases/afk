import { poolOrder, weekNow, type PassedOver, type PoolMember } from "./account-pick";
import { countedResets } from "./account-resets";
import { creditPriceOf } from "./domain/clients";
import { creditsCapped, meterPoints, monthStart, weekPace, WEEK_MS } from "./limit-share";
import { METER_GUARD_POINTS, meterNoun, meterWhen, meterWindows, type MeterRead } from "./meter-words";

/**
 * The meter guard (AFK-1946, decisions 9 and 11 of AFK-1827's plan): a
 * client's new starts wait while the room left on the subscriptions its
 * work can still use would not last until the next one is back (AFK-8265).
 * Admission holds on it (`admission.ts`), on the start path alone: never a
 * revive, an answer or an incident. This module is the rule, reading
 * nothing, so Plan's schedule (`projection-pool.ts`) and a still can run it;
 * `meter-guard.ts` reads the board for it.
 *
 * The rule (`meterHold`): new starts wait where the usable subscriptions'
 * room to their ceilings, less `METER_RESERVE_POINTS` and
 * `METER_TAIL_POINTS`, is no more than the
 * pool's rate times the hours until the next pooled subscription is back,
 * its week resetting or its usage-limit stamp ending. The rate is the rise
 * of every subscription in the pool, usable or held, over the last
 * `RATE_WINDOW_MS` (`poolRate`): one reaching its ceiling leaves the room,
 * but its spend moves on to the next, so it stays in the rate. Where the
 * readings reach back less than `RATE_MIN_MS` the rate can't be read, and
 * the guard holds as it did before: while the usable subscriptions are
 * more than 10 points ahead of an even week, read with `weekPace`, as
 * Settings' meter says "N points ahead".
 *
 * Nor tier-1 upkeep (AFK-3084): a todo the Delivery lead scored tier 1
 * (`upkeep_scores.tier`, the Balance standard's "Stops the line or loses
 * someone's work") starts past the guard as an incident does, one per
 * client at a time. A client with a tier-1 Do live or resting already is
 * held as before, since a rest revives without meeting the guard. Every
 * other hold still holds it. Overview's Ready line and the Held flag name
 * what started anyway (`tierOneGate`).
 *
 * Its room and its fallback read only the subscriptions the pick could
 * still use (AFK-3115): `poolOrder` leaves out a member held whatever its
 * room (its credential, its provider's stop, a running usage-limit stamp, a
 * full week) and one at or past its ceiling. Such a member can spend no
 * more of its week, and averaging it in held the line on the ones that
 * could. It comes back after its reset, once a reading of the new week
 * arrives. A pool with none usable is held by its own line
 * (`poolHeldLine`), never this one.
 *
 * A pooled Kiro seat with a cap is read as a subscription is, on its month
 * of credits (AFK-10678): its room to its own ceiling, its rate from its
 * `monthly_credits` readings, its credits resetting as a next back, and its
 * lead on an even month in the fallback. A point of a month is not a point
 * of a week, so wherever a pool holds such a seat the room, the rate, the
 * reserve and the tail are read in dollars (`GuardPool.unit`): a seat's
 * point is its allowance times its price per credit over 100
 * (`seatUsdPerPoint`), and a subscription's the dollars a point its caller
 * reads (the forecast's `usdPerPoint`). A pool of subscriptions alone is read
 * in points, as it always was. A seat with no cap (AFK-7193) has no room to
 * read, and is never read.
 *
 * A paid account has no window, so it is never guarded here; AFK-840's
 * budgets hold it.
 *
 * Claude resets in hand count as room (AFK-10638): each one a subscription
 * holds is one more week of it, the subscription's whole ceiling in points,
 * until its last usable day starts (`countedResets`), on a subscription
 * the pick could use or one held only by its ceiling, its full week or its
 * usage-limit stamp, since a press on claude.ai makes any of those usable.
 * One held by its credential or its provider's stop counts none. Counting a
 * reset is a bet that its holder presses it; the Inbox asks them to
 * (`reset-asks.ts`), from the guard counting none (`withoutResets`). Only
 * the room rule counts them: the fallback is a pace, which a reset doesn't
 * move.
 *
 * The Dos started lately spend from the room before the rate shows them
 * (AFK-11620): the rate is read over the last 3 hours of readings, so a Do
 * it admits adds nothing to it until that Do spends. Under the room rule
 * each start the sweep made in the rate's window counts a start's spend
 * (`startSpend`, the pool's own 7 days of rise over its starts) times the
 * share of the window still ahead of it (`startsUnseen`) against the room
 * (`GuardPool.unseen`), so the tick that sees the guard lift lets through
 * only what the room lasts for. The schedule counts them by the same rule
 * (`unseenSpend`, AFK-11735), its own starts beside the sweep's. The
 * fallback reads no rate, so it counts none.
 *
 * Its line differs from `WINDOW_STOP_LINE`, which reads as a full window.
 */

export { METER_GUARD_POINTS };
export const METER_GUARD_SETTING = "meter_guard_points";

/** The guard's points from the setting as stored, or the default where it is unset or not a number from 0 to 100. */
export function meterGuardPoints(stored: string | null | undefined): number {
  const v = Number(stored);
  return stored != null && stored.trim() !== "" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : METER_GUARD_POINTS;
}

/** What the room must still hold when the next subscription is back, in points (AFK-8265). */
export const METER_RESERVE_POINTS = 10;

/*
 * A seat's reserve and tail (AFK-10678, Verification standard 2.47), each
 * from what it protects rather than carried over from the week's 30 points:
 * - the reserve is what must be left when the next account back comes back.
 *   Where that is a seat's credits resetting, whatever is left then is lost
 *   at the reset, so the reserve is nothing; where it is a subscription, it
 *   is that subscription's `METER_RESERVE_POINTS` at its dollars a point;
 * - the tail is what the starts let in as the guard lifts spend before its
 *   rate sees them: 3 hours of the pool at its busiest, the highest rise of
 *   any 3 hours its own readings show over the last 7 days (`poolTail`), in
 *   dollars. It follows the cell's slots and the seat's size as they are,
 *   where a figure read on one installation would misfit another. Where the
 *   next one back is a seat's own reset, what starts then spends past it
 *   into the next month, so the tail counts only the hours left before it,
 *   at that rate (`meterHold`): a month's last credits are spent rather
 *   than held to the reset.
 */

/** How far back a pool with a seat reads its busiest 3 hours, for its tail. */
export const TAIL_LOOKBACK_MS = 7 * 24 * 3_600_000;

/**
 * Dollars a point where a subscription has no rate of its own and no
 * window to borrow one from (decision 8 of AFK-3123's plan): AFK-1030's fit
 * of about $3,000 a week, kept as a first guess beside the projection's
 * `FIRST_GUESS`.
 */
export const FIRST_GUESS_USD_PER_POINT = 30;

/**
 * What the starts let in as the guard lifts spend before its rate sees
 * them, in points: about 3 hours of a full cell, at 6.8 points an hour, as
 * work in flight runs on once the guard holds again. The rate is read over
 * 3 hours, so after a quiet stretch it lags; AFK-8265's backtest ran the
 * pool dry for 12 hours on the reserve alone, and never with this beside it.
 */
export const METER_TAIL_POINTS = 20;

/** How far back the pool's rate is read. */
export const RATE_WINDOW_MS = 3 * 3_600_000;

/** The least span of readings the rate is read over; less, and the guard holds as before. */
export const RATE_MIN_MS = 3_600_000;

/**
 * Where the rows `poolRate` reads begin: the window's start, floored to the
 * minute, so every read in one request asks the store the same question and
 * the store's cache answers all but the first. The rows reach back a little
 * further than the window, and `poolRate` takes its own start from them.
 */
export function rowsSince(now: number): string {
  return new Date(Math.floor((now - RATE_WINDOW_MS) / 60_000) * 60_000).toISOString();
}

const HOUR = 3_600_000;

/** One subscription's newest weekly reading, or a seat's month of credits, as a percentage. */
export interface WeekReading {
  accountId: string;
  percent: number;
  resetsAt: string;
  /** A seat's month began here (`monthStart`); a week begins 7 days before its reset. */
  startsAt?: string;
}

/**
 * Whether a pool member is a Kiro seat with a cap (AFK-10678), which the
 * guard reads on its month: one reporting its month of credits with an
 * allowance, as `creditsCapped` decides it.
 */
export function cappedSeat(m: PoolMember): boolean {
  return m.account.provider === "kiro" && !!m.week?.monthly && creditsCapped(m.week.limit);
}

/** A capped seat's dollars a point: its allowance in credits, at its price per credit, over 100. */
export function seatUsdPerPoint(m: PoolMember): number {
  return ((m.week?.limit ?? 0) * creditPriceOf(m.account)) / 100;
}

/** The accounts the guard reads: subscriptions, and seats with a cap. */
const guarded = (m: PoolMember) => m.account.provider === "subscription" || cappedSeat(m);

/**
 * How far ahead of their weeks these readings stand together, in points:
 * each one's `weekPace` lead, averaged, which is a pool's own position
 * against its weeks. A reading naming a week already reset says nothing of
 * the week running, and is left out. Null with none left.
 */
export function pointsAhead(readings: readonly WeekReading[], now: number): number | null {
  const current = readings.filter((r) => Date.parse(r.resetsAt) > now);
  if (current.length === 0) return null;
  const sum = current.reduce((n, r) => n + weekPace({ utilization: r.percent, resetsAt: r.resetsAt, startsAt: r.startsAt }, now).ahead, 0);
  return sum / current.length;
}

/** The next pooled account back: its name, when, and whether that is a usable one's week or month resetting. */
export interface NextBack {
  accountId: string;
  name: string;
  at: string;
  /** A usable subscription's week, or a seat's credits, resetting, as against a held one coming back. */
  resets: boolean;
  /** A Kiro seat (AFK-10678): its credits reset, and what is left then is lost. */
  seat?: true;
}

/** Why the guard holds: the room won't last (`room`), or, with no rate to read, the pool's lead on an even week (`ahead`). */
export type MeterWhy =
  /** `resets`: the resets in hand the room counted (AFK-10638), absent where it counted none. */
  | { rule: "room"; room: number; rate: number; back: NextBack; resets?: number }
  | { rule: "ahead"; ahead: number };

/**
 * The guard's line, as Overview, a queued card and Plan say it: "Acme's
 * subscriptions would run low at the last 3 hours' rate before
 * ops@acme.com is usable again; new starts wait". Where it holds on the
 * fallback, "Acme's subscription is 12 points ahead of its week; new starts
 * wait": a pool is "subscriptions … of their weeks", the figure whole points
 * for one account, as its meter shows them, and to a tenth for a pool's
 * mean, so a held figure never reads as the 10 it is past. Seats read as
 * "Kiro seat", "Kiro seats … of their months", and seats with subscriptions
 * as "model accounts … of their weeks and months" (`meter-words.ts`,
 * AFK-10678); `accounts` is a count of subscriptions alone, or what the
 * guard read.
 */
export function meterLine(clientName: string, accounts: number | MeterRead, why: MeterWhy): string {
  return `${meterClause(clientName, accounts, why)}; new starts wait`;
}

/** The guard's reason alone, without what it holds. What a scheduled wake waiting for money says (AFK-1948). */
export function meterClause(clientName: string, accounts: number | MeterRead, why: MeterWhy): string {
  const read = typeof accounts === "number" ? { accounts, seats: 0 } : accounts;
  const noun = meterNoun(read);
  if (why.rule === "room") {
    const counting = why.resets ? `, counting ${why.resets === 1 ? "1 reset" : `${why.resets} resets`} in hand` : "";
    return `${clientName}'s ${noun} would run low at the last 3 hours' rate before ${meterWhen(why.back)}${counting}`;
  }
  return `${clientName}'s ${noun} ${read.accounts > 1 ? "are" : "is"} ${meterPoints(why.ahead)} ahead of ${meterWindows(read)}`;
}

/** Where the guard holds a product's new starts: its client's name, the accounts it read, why, and the line. */
export interface MeterHold {
  clientName: string;
  accountIds: string[];
  why: MeterWhy;
  /**
   * The accounts' lead on an even week, in points, under either rule: what
   * the status answer's meter flag has carried since AFK-1946, kept a number
   * so a tab on the release before still reads it.
   */
  ahead: number;
  line: string;
  /** The line's reason alone (`meterClause`). */
  clause: string;
  /** How many of `accountIds` are Kiro seats (AFK-10678); absent with none. */
  seats?: number;
  /** Under the room rule, the account it waits on, as the line says it (`meterWhen`). */
  when?: string;
  /** Under the fallback, the points it holds past where the installation set its own (`meterGuardPoints`); absent at the default. */
  points?: number;
}

/** What the guard reads of a pool now: the usable subscriptions' readings, their room, and the next one back. */
export interface GuardPool {
  readings: WeekReading[];
  /** The usable subscriptions' points to their own ceilings, summed; dollars where `unit` says so. */
  room: number;
  back: NextBack | null;
  /** The resets in hand counted as room (AFK-10638), and the room they add, in the pool's unit: absent reads as none. */
  heldResets?: number;
  resetRoom?: number;
  /** `usd` where the pool holds a capped seat (AFK-10678): the room, the rate, the reserve and the tail are dollars. Points where absent. */
  unit?: "usd";
  /** What the room must hold when `back` is back, in the pool's unit; `METER_RESERVE_POINTS` where absent. */
  reserve?: number;
  /** What the starts let in before the rate sees them, in the pool's unit (`poolTail`); `METER_TAIL_POINTS` where absent. */
  tail?: number;
  /** How many of `readings` are Kiro seats; absent with none. */
  seats?: number;
  /**
   * What the Dos the sweep started lately will spend that the rate doesn't
   * show yet, in the pool's unit (`startsUnseen` times `startSpend`,
   * AFK-11620): counted against the room. Absent reads as none.
   */
  unseen?: number;
}

/**
 * How far back a start's spend is read (AFK-11620): the pool's rise over
 * these 7 days, over the Dos the sweep started on its products in them, as
 * the tail reads a seat's busiest 3 hours over the same days.
 */
export const START_SPEND_MS = TAIL_LOOKBACK_MS;

/**
 * What one Do the sweep starts costs its pool, in the pool's unit
 * (AFK-11620): the pool's rise over `START_SPEND_MS` (`poolRise`), over the
 * starts the sweep recorded on its products in those days (`sweep_starts`).
 * All the pool's spend is in the rise, the Verifies and wakes a Do brings
 * with it included, so it reads what a start costs, never what a Do's own
 * turns cost. Null where the sweep started none, so nothing is counted.
 */
export function startSpend(rise: number, starts: number): number | null {
  return starts > 0 ? rise / starts : null;
}

/**
 * How many starts' spend the pool's rate doesn't show yet (AFK-11620): each
 * start at `ats` counts the share of the rate's window still ahead of it,
 * whole as it starts and nothing once `RATE_WINDOW_MS` has passed, since
 * the 3 hours' rise then holds as much of its spend as the rate ever reads.
 */
export function startsUnseen(ats: readonly number[], now: number): number {
  return ats.reduce((n, at) => n + Math.max(0, Math.min(1, 1 - (now - at) / RATE_WINDOW_MS)), 0);
}

/** The Dos lately started on a pool (AFK-11620): when each started, by its todo, and what one start costs the pool (`startSpend`). */
export interface PoolStarts {
  spend: number;
  ats: ReadonlyMap<string, number>;
}

/**
 * What a pool's lately started Dos will spend at `at` that its rate doesn't
 * show yet (`GuardPool.unseen`): a start's spend times `startsUnseen` over
 * those started by then, each todo once. The guard, the reset asks and the
 * schedule all count it here (AFK-11735), so none reads a pool's room apart.
 */
export function unseenSpend(starts: PoolStarts | null | undefined, at: number): number {
  if (!starts) return 0;
  return startsUnseen([...starts.ats.values()].filter((x) => x <= at), at) * starts.spend;
}

/** The same pool as the guard reads it counting no resets in hand (AFK-10638): what the Inbox asks for one from. */
export function withoutResets(pool: GuardPool): GuardPool {
  return { ...pool, heldResets: 0, resetRoom: 0 };
}

/** The room the room rule reads: the usable members' and the resets in hand, less what the Dos started lately will spend before the rate shows it (AFK-11620). */
function countedRoom(pool: GuardPool): number {
  return pool.room + (pool.resetRoom ?? 0) - (pool.unseen ?? 0);
}

/**
 * Why the guard holds, or null where it doesn't. With a rate (points an
 * hour, `poolRate`), where the room less what the lately started Dos will
 * spend (`unseen`), the reserve and the tail is no
 * more than the rate times the hours until the next one back, the tail cut
 * to the hours left where that is a seat's own reset; without one,
 * more than `guardPoints` ahead of an even week (`METER_GUARD_POINTS`
 * unless the installation set its own, `meterGuardPoints`).
 */
export function meterHold(clientName: string, pool: GuardPool, rate: number | null, now: number, guardPoints = METER_GUARD_POINTS): MeterHold | null {
  const read = pool.readings.filter((r) => Date.parse(r.resetsAt) > now);
  if (read.length === 0) return null;
  const ahead = pointsAhead(read, now)!;
  let why: MeterWhy;
  if (rate !== null && pool.back) {
    const hours = Math.max(0, Date.parse(pool.back.at) - now) / HOUR;
    const room = countedRoom(pool);
    // Before a seat's own reset, the tail spends only the hours left before it.
    const left = pool.back.seat && pool.back.resets ? Math.min(1, (hours * HOUR) / RATE_WINDOW_MS) : 1;
    if (room - (pool.reserve ?? METER_RESERVE_POINTS) - (pool.tail ?? METER_TAIL_POINTS) * left > rate * hours) return null;
    why = { rule: "room", room, rate, back: pool.back, ...(pool.heldResets ? { resets: pool.heldResets } : {}) };
  } else {
    if (!(ahead > guardPoints)) return null;
    why = { rule: "ahead", ahead };
  }
  const seats = read.filter((r) => r.startsAt !== undefined).length;
  const counted: MeterRead = { accounts: read.length, seats };
  return {
    clientName,
    accountIds: read.map((r) => r.accountId),
    why,
    ahead,
    line: meterLine(clientName, counted, why),
    clause: meterClause(clientName, counted, why),
    ...(seats > 0 ? { seats } : {}),
    ...(why.rule === "room" ? { when: meterWhen(why.back) } : {}),
    ...(why.rule === "ahead" && guardPoints !== METER_GUARD_POINTS ? { points: guardPoints } : {}),
  };
}

/**
 * The readings the guard reads from a pool's members: the newest weekly
 * reading of each subscription, and the month of each capped seat, the pick
 * could still use, by `poolOrder`'s own rules, so the two never drift. No
 * holder or model is asked, since those depend on the work starting; a paid
 * member has no window.
 */
export function guardReadings(members: PoolMember[], now: number): WeekReading[] {
  return guardPool(members, now).readings;
}

/** What holds a subscription that a reset pressed on claude.ai would make usable again (AFK-10638). */
const PRESSABLE: ReadonlySet<PassedOver["kind"]> = new Set(["ceiling", "week", "usage"]);

/**
 * Each guarded member's price of a point, in the pool's unit: 1 (a point)
 * in a pool of subscriptions alone; dollars where it holds a capped seat, a
 * seat's from its allowance (`seatUsdPerPoint`) and a subscription's as its
 * caller reads it (`usdPerPoint`), `FIRST_GUESS_USD_PER_POINT` where none is.
 */
export function pointPrices(members: readonly PoolMember[], usdPerPoint?: (accountId: string) => number | undefined): { unit?: "usd"; price(accountId: string): number } {
  if (!members.some(cappedSeat)) return { price: () => 1 };
  const seats = new Map(members.filter(cappedSeat).map((m) => [m.account.id, seatUsdPerPoint(m)]));
  return { unit: "usd", price: (id) => seats.get(id) ?? usdPerPoint?.(id) ?? FIRST_GUESS_USD_PER_POINT };
}

/**
 * What the guard reads of a pool's members now (`GuardPool`): the usable
 * subscriptions' and capped seats' readings and room, by `poolOrder`'s own
 * rules, and the soonest moment ahead any of them in it, usable or held, is
 * back: a usable one's week or month resetting, a held one's `until` (its
 * window's reset, its ceiling's, its usage-limit stamp's end). One held with
 * no known return (its credential, its provider's stop) gives none. Where
 * the pool holds a capped seat, the room is in dollars (`pointPrices`), and
 * the reserve is what the next one back needs (AFK-10678): nothing where it
 * is a seat, `METER_RESERVE_POINTS` at a subscription's dollars a point.
 * Beside them, the resets in hand it counts and the room they add
 * (AFK-10638), at each subscription's price.
 */
export function guardPool(members: PoolMember[], now: number, usdPerPoint?: (accountId: string) => number | undefined): GuardPool {
  const { usable, passed } = poolOrder(members, { now });
  const { unit, price } = pointPrices(members, usdPerPoint);
  const readings: WeekReading[] = [];
  let room = 0;
  let seats = 0;
  let back: NextBack | null = null;
  const sooner = (b: NextBack) => {
    const at = Date.parse(b.at);
    if (at > now && (!back || at < Date.parse(back.at))) back = b;
  };
  for (const m of usable) {
    if (!guarded(m) || !m.week) continue;
    const seat = cappedSeat(m);
    readings.push({
      accountId: m.account.id,
      percent: m.week.utilization * 100,
      resetsAt: m.week.resetsAt,
      ...(seat ? { startsAt: monthStart(m.week.resetsAt) } : {}),
    });
    if (seat) seats++;
    const week = weekNow(m.week, now);
    if (!week) continue;
    room += Math.max(0, (m.stopAt ?? 100) - week.utilization * 100) * price(m.account.id);
    sooner({ accountId: m.account.id, name: m.account.name, at: week.resetsAt, resets: true, ...(seat ? { seat: true as const } : {}) });
  }
  const read = new Map(members.filter(guarded).map((m) => [m.account.id, cappedSeat(m)]));
  for (const p of passed) {
    if (read.has(p.accountId) && p.until) sooner({ accountId: p.accountId, name: p.accountName, at: p.until, resets: false, ...(read.get(p.accountId) ? { seat: true as const } : {}) });
  }
  let heldResets = 0;
  let resetRoom = 0;
  const pressable = new Set([...usable.map((m) => m.account.id), ...passed.filter((p) => PRESSABLE.has(p.kind)).map((p) => p.accountId)]);
  for (const m of members) {
    if (m.account.provider !== "subscription" || !pressable.has(m.account.id)) continue;
    const n = countedResets(m.account, now);
    heldResets += n;
    resetRoom += n * (m.stopAt ?? 100) * price(m.account.id);
  }
  if (!unit) return { readings, room, back, heldResets, resetRoom };
  const next = back as NextBack | null;
  // A seat next back needs nothing left: at its own reset what is left is lost, and back from a usage stamp it brings its month's credits with it.
  const reserve = !next || next.seat ? 0 : METER_RESERVE_POINTS * price(next.accountId);
  return { readings, room, back, heldResets, resetRoom, unit, reserve, ...(seats > 0 ? { seats } : {}) };
}

/**
 * The one reader of a pool for the guard (AFK-10873): what `guardPool`
 * reads, its tail where it holds a capped seat (`poolTail`), and its rate
 * (`poolRate`), all at the same prices. `readMeterGuard` and the reset asks
 * (`resetAsks`) both read a pool through it, so they never read one apart.
 */
export function guardInputs(
  members: PoolMember[],
  rows: readonly WeekRow[],
  now: number,
  usdPerPoint?: (accountId: string) => number | undefined,
): { pool: GuardPool; rate: number | null } {
  const pool = guardPool(members, now, usdPerPoint);
  const tail = poolTail(members, rows, now, usdPerPoint);
  if (tail !== null) pool.tail = tail;
  return { pool, rate: poolRate(members, rows, now, usdPerPoint) };
}

/** One stored reading of an account, raw (0–1), as `listPoolWeekRows` reads them: a week, or a seat's month (`monthly`). */
export interface WeekRow {
  accountId: string;
  at: string;
  resetsAt: string;
  utilization: number;
  monthly?: true;
  /** A seat's credits used, where the reading stored them: its rise is read from these, which a raised allowance never lowers. */
  credits?: number;
}

/** The guarded members' rows, at or before `now`, by account, oldest first. */
function rowsByAccount(members: readonly PoolMember[], rows: readonly WeekRow[], now: number): Map<string, WeekRow[]> {
  const read = new Set(members.filter(guarded).map((m) => m.account.id));
  const byAccount = new Map<string, WeekRow[]>();
  for (const r of rows) {
    if (!read.has(r.accountId) || Date.parse(r.at) > now) continue;
    const list = byAccount.get(r.accountId) ?? [];
    list.push(r);
    byAccount.set(r.accountId, list);
  }
  for (const list of byAccount.values()) list.sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  return byAccount;
}

/**
 * Each row's level, as a share of the member's allowance now: a seat's
 * credits used over its limit where the row stored them, so a rise in
 * credits reads at the seat's price and an allowance raised mid-month never
 * shows as a fall; its utilization otherwise.
 */
function levelOf(members: readonly PoolMember[]): (r: WeekRow) => number {
  const limits = new Map(members.filter(cappedSeat).map((m) => [m.account.id, m.week!.limit!]));
  return (r) => {
    const limit = limits.get(r.accountId);
    return r.monthly && r.credits !== undefined && limit ? r.credits / limit : r.utilization;
  };
}

/** A seat's row with no credits stored whose level fell inside one month: its allowance grew, so its rise starts again there. */
const regrown = (r: WeekRow, level: number, last: number) => r.monthly === true && r.credits === undefined && level < last;

/** When the window resetting at `resetsAt` began: a week before it, or a seat's month. */
const windowStart = (r: WeekRow, resetsAt: number) => (r.monthly ? Date.parse(monthStart(new Date(resetsAt).toISOString())) : resetsAt - WEEK_MS);

/**
 * The pool's rate (AFK-8265): the rise of every subscription and capped
 * seat in it, usable or held, from its level at the window's start to now,
 * over the hours that covers, or null where that is less than
 * `RATE_MIN_MS`. Points an hour, or dollars an hour where the pool holds a
 * capped seat (`pointPrices`, AFK-10678). A reading is stored only when it
 * changes, so an account's latest row at or before the window's start is
 * its level there. A week or month that resets inside the window counts from
 * 0 at its reset, and a window's rise is its last level less its first, so
 * the provider's one-point wobbles count nothing and no fall counts. A
 * seat's level is its credits used (`levelOf`), and where a row stored none,
 * a fall inside its month starts its rise again (`regrown`). An account
 * whose first row is inside the window counts from it.
 */
export function poolRate(
  members: readonly PoolMember[],
  rows: readonly WeekRow[],
  now: number,
  usdPerPoint?: (accountId: string) => number | undefined,
): number | null {
  const { rise, hours } = poolRise(members, rows, { now, ms: RATE_WINDOW_MS }, usdPerPoint);
  if (!(hours * HOUR >= RATE_MIN_MS)) return null;
  return rise / hours;
}

/**
 * The pool's rise over the `span.ms` before `span.now`, in points (dollars where
 * it holds a capped seat), read as `poolRate` reads it, and the hours the
 * readings cover of it: `poolRate` over its 3 hours, and a start's spend
 * over 7 days (`startSpend`, AFK-11620).
 */
export function poolRise(
  members: readonly PoolMember[],
  rows: readonly WeekRow[],
  span: { now: number; ms: number },
  usdPerPoint?: (accountId: string) => number | undefined,
): { rise: number; hours: number } {
  const { price } = pointPrices(members, usdPerPoint);
  const level = levelOf(members);
  const now = span.now;
  const since = now - span.ms;
  let rise = 0;
  let from = Number.POSITIVE_INFINITY;
  for (const [id, list] of rowsByAccount(members, rows, now)) {
    const before = list.filter((r) => Date.parse(r.at) <= since).at(-1);
    const inside = list.filter((r) => Date.parse(r.at) > since);
    let reset: number;
    let base: number;
    let last: number;
    let rest: WeekRow[];
    let own = 0;
    if (before) {
      reset = Date.parse(before.resetsAt);
      // A window that reset before this one opened stands at 0 there.
      base = last = reset <= since ? 0 : level(before);
      rest = inside;
      from = Math.min(from, since);
    } else if (inside.length > 0) {
      const first = inside[0];
      reset = Date.parse(first.resetsAt);
      const began = windowStart(first, reset);
      // A window that began inside this one counts from 0 at its start.
      base = began >= since ? 0 : level(first);
      last = level(first);
      rest = inside.slice(1);
      from = Math.min(from, began >= since ? began : Date.parse(first.at));
    } else continue;
    for (const r of rest) {
      const resets = Date.parse(r.resetsAt);
      if (resets < reset) continue;
      if (resets > reset) {
        own += Math.max(0, last - base);
        base = 0;
        reset = resets;
      } else if (regrown(r, level(r), last)) {
        own += Math.max(0, last - base);
        base = level(r);
      }
      last = level(r);
    }
    own += Math.max(0, last - base);
    rise += own * price(id);
  }
  return { rise: rise * 100, hours: from === Number.POSITIVE_INFINITY ? 0 : (now - from) / HOUR };
}

/**
 * The tail where a pool holds a capped seat (AFK-10678): the highest rise of
 * any `RATE_WINDOW_MS` inside the `TAIL_LOOKBACK_MS` before now, as the
 * pool's own readings show it, in dollars, the members priced as `poolRate`
 * prices them. Each account's rise climbs with the highest level it has read
 * since its last reset (a seat's credits used, as `poolRate` reads them),
 * so a wobble or a fall counts nothing, and a reset starts it again from 0.
 * A rise is spread evenly between the reading before it and the one that
 * showed it, since a reading is stored only when it changes: a gap in the
 * readings never reads as a burst. Null in a pool of
 * subscriptions alone, whose tail is `METER_TAIL_POINTS`; 0 where the
 * readings show no rise.
 */
export function poolTail(
  members: readonly PoolMember[],
  rows: readonly WeekRow[],
  now: number,
  usdPerPoint?: (accountId: string) => number | undefined,
): number | null {
  const { unit, price } = pointPrices(members, usdPerPoint);
  if (!unit) return null;
  const levelAt = levelOf(members);
  const since = now - TAIL_LOOKBACK_MS;
  // The pool's spend so far as a line of slopes: each rise, in dollars, spread over the time between its two readings.
  const bends: { at: number; slope: number; jump: number }[] = [];
  for (const [id, list] of rowsByAccount(members, rows, now)) {
    let reset = Number.NEGATIVE_INFINITY;
    let high = 0;
    let last = 0;
    let prev = Number.NEGATIVE_INFINITY;
    for (const r of list) {
      const resets = Date.parse(r.resetsAt);
      if (resets < reset) continue;
      const at = Date.parse(r.at);
      const v = levelAt(r);
      if (resets > reset) {
        // The first row is the level it stood at; a later reset starts the window from 0.
        const fresh = reset !== Number.NEGATIVE_INFINITY;
        reset = resets;
        high = fresh ? 0 : v;
      } else if (regrown(r, v, last)) high = v;
      last = v;
      if (v > high) {
        const usd = (v - high) * 100 * price(id);
        const from = Math.max(prev, at - TAIL_LOOKBACK_MS);
        if (at > from) {
          bends.push({ at: from, slope: usd / (at - from), jump: 0 }, { at, slope: -usd / (at - from), jump: 0 });
        } else bends.push({ at, slope: 0, jump: usd });
        high = v;
      }
      prev = at;
    }
  }
  if (bends.length === 0) return 0;
  bends.sort((x, y) => x.at - y.at);
  // The busiest window ends at a bend, or a window's length after one.
  const ends = [...new Set([now, ...bends.flatMap((b) => [b.at, b.at + RATE_WINDOW_MS])])].filter((t) => t >= since + RATE_WINDOW_MS && t <= now);
  const asks = [...new Set(ends.flatMap((t) => [t, t - RATE_WINDOW_MS]))].sort((x, y) => x - y);
  // The spend so far at each moment asked, swept once along the bends.
  const spentAt = new Map<number, number>();
  let i = 0;
  let level = 0;
  let slope = 0;
  let last = Number.NEGATIVE_INFINITY;
  for (const t of asks) {
    while (i < bends.length && bends[i].at <= t) {
      const b = bends[i++];
      if (last !== Number.NEGATIVE_INFINITY) level += slope * (b.at - last);
      last = b.at;
      level += b.jump;
      slope += b.slope;
    }
    spentAt.set(t, level + (last === Number.NEGATIVE_INFINITY ? 0 : slope * (t - last)));
  }
  let peak = 0;
  for (const t of ends) peak = Math.max(peak, spentAt.get(t)! - spentAt.get(t - RATE_WINDOW_MS)!);
  return peak;
}
