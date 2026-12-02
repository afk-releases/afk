import { pickFrom, poolHeldLine, poolOrder, type AccountPick, type PoolMember } from "./account-pick";
import { providerStopNow } from "./provider-stop";
import type { Hold } from "./admission";
import { isPaidProvider } from "./domain/clients";
import {
  cappedSeat,
  FIRST_GUESS_USD_PER_POINT,
  guardPool,
  meterClause,
  meterHold,
  pointPrices,
  RATE_MIN_MS,
  RATE_WINDOW_MS,
  seatUsdPerPoint,
  unseenSpend,
  type MeterHold,
  type PoolStarts,
} from "./meter-rule";
import { monthNow, monthsFrom, WEEK_MS } from "./limit-share";

export { FIRST_GUESS_USD_PER_POINT };

/**
 * The subscription pool in the schedule (AFK-3144, P1 of AFK-3123's plan,
 * decisions 8 to 12): each pool a cell's products draw on, as the sweep's
 * meter guard and pick see it, run forward as the schedule spends into it.
 * Pure: the caller reads the pools (`readPools`) and each subscription's
 * dollars a point, and `projectCell` asks it at each moment whether a new
 * start waits.
 *
 * It calls the guard's and the pick's own rules rather than copying them
 * (`pickFrom`, `guardPool`, `meterHold`), so the two can't part:
 * - spend goes to the subscription the pick would use, the soonest reset
 *   among those still usable, at its dollars a point;
 * - one at its ceiling leaves the average until its reset (`poolOrder`);
 * - at its reset it leaves too, since the guard keeps only readings whose
 *   reset is still ahead, and comes back at 0% a quarter of an hour later,
 *   the freshness AFK-2755's sweep keeps a pooled subscription's reading at;
 * - a start waits while the usable subscriptions' room, less the guard's
 *   reserve, would not last until the next one is back at the rate over the
 *   guard's window (AFK-8265): the pool's rate now (`SchedulePool.rate`) for
 *   the part of the window before now, and the spend the schedule puts into
 *   the pool for the rest. Where neither reaches back an hour, the guard's
 *   fallback holds: the usable subscriptions' mean lead on an even week over
 *   `METER_GUARD_POINTS`;
 * - where the rate reads, the room less what the Dos lately started will
 *   spend before the rate shows them (`unseenSpend`, AFK-11735), as the
 *   guard counts them: the sweep's recorded starts (`SchedulePool.starts`)
 *   and each the schedule makes (`PoolRun.started`), from the moment each
 *   starts, fading over the rate's window;
 * - and while none is usable.
 *
 * A Kiro seat with a cap runs the same way on its month of credits
 * (AFK-10678): spend goes to it at its own dollars a point
 * (`seatUsdPerPoint`), and its month rolls on at its reset to the next
 * month's. Where a pool holds one, the guard's rate is read in dollars, as
 * the guard reads it. A seat with no cap has no room to fill, so spend on it
 * changes nothing.
 *
 * A paid member's budget stays as it reads now until its reached period
 * resets: the plan models no paid spend (its *Not in this plan*).
 */

const HOUR = 3_600_000;

/** How long after its reset a subscription's new week is first read: AFK-2755's freshness for a pooled reading. */
export const RESET_READ_MS = 15 * 60_000;

/** One pool as the schedule takes it. */
export interface SchedulePool {
  /** The level whose pool it is, as a key: the products naming it draw on it. */
  id: string;
  /** Its name, as a wholly held pool's line says it (`poolHeldLine`). */
  name: string;
  members: readonly PoolMember[];
  /** Each subscription's dollars a point: its window's own, else the nearest window's (`fillRates`). One missing takes `FIRST_GUESS_USD_PER_POINT`. */
  usdPerPoint?: ReadonlyMap<string, number>;
  /** What the products on it that another cell schedules spend an hour: their last seven days' average (decision 9). */
  othersPerHour?: number;
  /** How a line says a time, as `heldLine` does; the instant where not said. */
  clock?: (iso: string) => string;
  /** The pool's rate now, in points an hour (`poolRate`); null or absent where it can't be read. */
  rate?: number | null;
  /** The meter guard's points, as the installation sets them (`meterGuardPoints`, AFK-8998); the default where absent. */
  guardPoints?: number;
  /** Where it holds a capped Kiro seat, the guard's tail in dollars (`poolTail`, AFK-10678); absent otherwise. */
  tail?: number;
  /** The Dos the sweep started on it lately, by todo ref, and a start's spend, as the guard reads them (`startsReader`, AFK-11735); none where absent. */
  starts?: PoolStarts;
}

/** Why the pool holds a new start at a moment, with what the guard read. */
export type PoolHold = { kind: "account"; pick: Extract<AccountPick, { account: null }> } | { kind: "meter"; hold: MeterHold };

/** One subscription, or capped seat, as the schedule runs it: the window it is in, and the reading the guard last had. */
interface Sub {
  /** A seat's month, which rolls on a month at a time (AFK-10678). */
  monthly: boolean;
  /** Its dollars a point: a seat's own, a subscription's as the forecast reads it. */
  usdPerPoint: number;
  /** The week as it truly stands at the moment scheduled, 0–1. */
  utilization: number;
  resetsAt: number;
  /** The reading the guard and the pick have: the last week's until its new one is first read. */
  shown: { utilization: number; resetsAt: number } | null;
  /** When the new week's reading is first read; the shown one stands until then. */
  readAt: number;
}

/** A pool run forward from now. */
export interface PoolRun {
  pool: SchedulePool;
  /** Why it holds a new start at `atH` hours from now, or null. */
  hold(atH: number): PoolHold | null;
  /** Spend `usd` into it at `atH`, over the hours to `untilH`: on the subscription the pick would use, at its dollars a point. */
  spend(atH: number, usd: number, untilH?: number): void;
  /** The schedule starts a Do on this todo at `atH` (AFK-11735): its spend counts against the room as the guard counts a start it makes. */
  started(ref: string, atH: number): void;
  /** The moments after `atH` its state changes by itself: a reset, a new week first read, a budget or a stamp lifting. */
  events(atH: number): number[];
  /** The guard's clause for a reader of this client, or the pool's held line (`meterClause`, `poolHeldLine`). */
  clause(hold: PoolHold, clientName: string, atH: number): string;
}

export function runPool(pool: SchedulePool, now: number): PoolRun {
  // A member held by its credential, or by a provider's stop naming no time, is held for good (AFK-9701):
  // no reset or stamp brings it back, so it names no moment, and a pool held by such members alone ends
  // the schedule's run. A stop whose words name when access comes back lifts then (AFK-11829).
  const forGood = heldForGood(pool.members, now);
  const subs = new Map<string, Sub>();
  for (const m of pool.members) {
    if (isPaidProvider(m.account.provider) || !m.week) continue;
    // A seat with no cap (AFK-7193) has no room to fill.
    if (m.account.provider === "kiro" && !cappedSeat(m)) continue;
    const resetsAt = Date.parse(m.week.resetsAt);
    if (!Number.isFinite(resetsAt)) continue;
    const usdPerPoint = cappedSeat(m) ? seatUsdPerPoint(m) : (pool.usdPerPoint?.get(m.account.id) ?? FIRST_GUESS_USD_PER_POINT);
    subs.set(m.account.id, { monthly: !!m.week.monthly, usdPerPoint, utilization: m.week.utilization, resetsAt, shown: null, readAt: now });
  }
  // The guard's unit: dollars where a capped seat is pooled (AFK-10678), points otherwise.
  const inUsd = pointPrices(pool.members).unit === "usd";
  const price = (id: string) => pool.usdPerPoint?.get(id);
  const msAt = (h: number) => now + h * HOUR;
  // The hold at the last moment asked (AFK-3255): a step asks it once per
  // waiting todo, and only a spend or a week rolling over changes it, each of
  // which drops it.
  let asked: { at: number; hold: PoolHold | null } | null = null;
  let said: { hold: PoolHold; clientName: string; atH: number; clause: string } | null = null;
  // What the schedule spent into the pool, in the guard's unit, and over which hours: the guard's rate after now.
  const spent: { from: number; to: number; points: number }[] = [];
  // The starts the schedule makes, by ref, after the sweep's recorded ones, so a todo started in both counts once, as the guard's `made` does.
  const made = new Map<string, number>();
  const starts = (): PoolStarts | undefined =>
    pool.starts && made.size > 0 ? { spend: pool.starts.spend, ats: new Map([...pool.starts.ats, ...made]) } : pool.starts;
  // The pool's rate at a moment, as the guard reads it (`poolRate`): the rate now for the part of
  // the window before now, and what the schedule spent for the rest; null where neither reaches back an hour.
  const rateAt = (at: number): number | null => {
    const since = at - RATE_WINDOW_MS;
    const known = pool.rate !== undefined && pool.rate !== null;
    const span = known ? RATE_WINDOW_MS : Math.min(RATE_WINDOW_MS, at - now);
    if (span < RATE_MIN_MS) return null;
    let points = known ? (pool.rate! * Math.max(0, now - since)) / HOUR : 0;
    const from = Math.max(now, since);
    for (const s of spent) {
      if (s.to <= s.from) points += s.from > from && s.from <= at ? s.points : 0;
      else points += (s.points * Math.max(0, Math.min(at, s.to) - Math.max(from, s.from))) / (s.to - s.from);
    }
    return points / (span / HOUR);
  };
  // A week that has reset rolls on at 0%, its new reading first read a quarter of an hour later; a seat's month a month on.
  const roll = (at: number) => {
    for (const s of subs.values()) {
      while (s.resetsAt <= at) {
        asked = null;
        s.shown ??= { utilization: s.utilization, resetsAt: s.resetsAt };
        s.readAt = s.resetsAt + RESET_READ_MS;
        s.utilization = 0;
        s.resetsAt = s.monthly ? Date.parse(monthsFrom(new Date(s.resetsAt).toISOString(), 1)) : s.resetsAt + WEEK_MS;
      }
      if (s.shown && at >= s.readAt) {
        s.shown = null;
        asked = null;
      }
    }
  };
  // A week's reset as the pick reads it, written once for each instant rather than at every moment asked.
  const isos = new Map<number, string>();
  const isoOf = (at: number) => {
    let iso = isos.get(at);
    if (iso === undefined) isos.set(at, (iso = new Date(at).toISOString()));
    return iso;
  };
  // A reached budget lifts at its period's reset; until then the pick reads it as it stands.
  const membersAt = (at: number): PoolMember[] => {
    roll(at);
    return pool.members.map((m) => {
      const s = subs.get(m.account.id);
      if (s) {
        const w = s.shown ?? { utilization: s.utilization, resetsAt: s.resetsAt };
        return { ...m, week: { ...m.week!, utilization: w.utilization, resetsAt: isoOf(w.resetsAt) } };
      }
      if (m.budget?.stopLine) {
        const reached = m.budget.periods.filter((p) => p.reached).map((p) => Date.parse(p.resetsAt));
        if (reached.length && reached.every((r) => r <= at)) return { ...m, budget: null };
      }
      return m;
    });
  };
  const holdAt = (at: number): PoolHold | null => {
    if (asked?.at !== at) asked = { at, hold: freshHoldAt(at) };
    return asked.hold;
  };
  const freshHoldAt = (at: number): PoolHold | null => {
    const members = membersAt(at);
    const pick = pickFrom(members, { now: at });
    if (!pick.account) return { kind: "account", pick };
    const guard = guardPool(members, at, price);
    if (guard.unit && pool.tail !== undefined) guard.tail = pool.tail;
    if (!guard.readings.length) return null;
    const rate = rateAt(at);
    // The starts the rate doesn't show yet count only where it reads, as the guard counts them.
    if (rate !== null) guard.unseen = unseenSpend(starts(), at);
    // The guard's own test, with a stand-in name: the reader's client names it in `clause`.
    const hold = meterHold("", guard, rate, at, pool.guardPoints);
    return hold ? { kind: "meter", hold } : null;
  };
  return {
    pool,
    hold: (atH) => holdAt(msAt(atH)),
    spend(atH, usd, untilH = atH) {
      if (!(usd > 0)) return;
      const at = msAt(atH);
      const pick = pickFrom(membersAt(at), { now: at });
      const s = pick.account ? subs.get(pick.account.id) : undefined;
      if (!s) return;
      s.utilization += usd / s.usdPerPoint / 100;
      spent.push({ from: at, to: msAt(untilH), points: inUsd ? usd : usd / s.usdPerPoint });
      asked = null;
    },
    started(ref, atH) {
      if (!pool.starts) return;
      made.set(ref, msAt(atH));
      asked = null;
    },
    events(atH) {
      const at = msAt(atH);
      roll(at);
      const out: number[] = [];
      for (const [id, s] of subs) if (!forGood.has(id)) out.push(s.resetsAt, s.readAt);
      for (const m of pool.members) if (!forGood.has(m.account.id)) out.push(...stampMoments(m, now));
      return out.filter((x) => Number.isFinite(x) && x > at).map((x) => (x - now) / HOUR);
    },
    clause(hold, clientName, atH) {
      // Asked of every todo the hold holds, so the last is kept while the hold and the reader stand.
      if (said?.hold === hold && said.clientName === clientName && said.atH === atH) return said.clause;
      const clause =
        hold.kind === "meter"
          ? meterClause(clientName, { accounts: hold.hold.accountIds.length, seats: hold.hold.seats ?? 0 }, hold.hold.why)
          : poolHeldLine(pool.name, hold.pick, pool.clock ?? ((iso) => iso));
      said = { hold, clientName, atH, clause };
      return clause;
    },
  };
}

/**
 * What a pool's subscriptions refill a day (AFK-3149, the pace popover's
 * pool sentence): each one's week up to its ceiling, at its dollars a point
 * as the schedule spends them, over 7, and each capped Kiro seat's credits
 * up to its ceiling, at its price, over the days of the month it is in
 * (AFK-10678). One held for good, by its credential or its provider, leaves
 * the sum; one at its ceiling or its window's end still refills, so it
 * stays. Paid accounts hold budgets, not a window, and a seat with no cap
 * has no ceiling to refill to.
 */
export function poolRefillPerDay(pool: Pick<SchedulePool, "members" | "usdPerPoint">, now: number): number {
  const gone = heldForGood(pool.members, now);
  let usd = 0;
  for (const m of pool.members) {
    if (isPaidProvider(m.account.provider) || gone.has(m.account.id)) continue;
    if (cappedSeat(m)) {
      const month = monthNow(m.week!.resetsAt, now);
      const days = (Date.parse(month.resetsAt) - Date.parse(month.startsAt)) / (24 * HOUR);
      usd += ((m.stopAt ?? 100) * seatUsdPerPoint(m) * 7) / days;
    } else if (m.account.provider !== "kiro") {
      usd += (m.stopAt ?? 100) * (pool.usdPerPoint?.get(m.account.id) ?? FIRST_GUESS_USD_PER_POINT);
    }
  }
  return usd / 7;
}

/** How many of a pool's members refill (`poolRefillPerDay`): its subscriptions, and its capped Kiro seats. */
export function poolAccounts(pool: Pick<SchedulePool, "members">): { accounts: number; seats: number } {
  const refills = pool.members.filter((m) => m.account.provider === "subscription" || cappedSeat(m));
  return { accounts: refills.length, seats: refills.filter(cappedSeat).length };
}

/**
 * The members held for good, by their credential or a provider's stop naming
 * no time, by account id: what no clock brings back. A stop that names when
 * access comes back gives that time as its `until` (AFK-11829).
 */
function heldForGood(members: readonly PoolMember[], now: number): Set<string> {
  return new Set(
    poolOrder([...members], { now })
      .passed.filter((p) => p.kind === "credential" || (p.kind === "provider" && p.until === null))
      .map((p) => p.accountId),
  );
}

/** When a member's stamps lift by themselves: a reached budget's reset, a usage stamp's until, a provider stop's named time (AFK-11829). */
function stampMoments(m: PoolMember, now: number): number[] {
  const out = (m.budget?.periods ?? []).filter((p) => p.reached).map((p) => Date.parse(p.resetsAt));
  if (m.account.usageLimit) out.push(Date.parse(m.account.usageLimit.until));
  const stop = providerStopNow(m.account.providerStop, now);
  if (stop?.until) out.push(Date.parse(stop.until));
  return out;
}

/** Where the schedule stands on one kind of hold the sweep meets. */
export type HoldPlace = { modelled: true; how: string } | { modelled: false; why: string };

/**
 * Every hold `admission.ts` can meet, placed in the schedule (decision 12):
 * modelled, or left out with its reason. Typed over `Hold["kind"]`, so a new
 * kind of hold fails the typecheck until it is placed here.
 */
export const SCHEDULE_HOLDS = {
  slots: { modelled: true, how: "the cell's used slots (`usedSlots`), less the reserve" },
  pace: { modelled: true, how: "`paceHold` over the last seven days' spend, the window rolling as the schedule runs" },
  meter: { modelled: true, how: "the pool's room against its rate until the next subscription is back (`runPool`), short of which new starts wait" },
  account: { modelled: true, how: "a pool with nothing usable (`pickFrom`), a paid member at its budget included, until a member comes back" },
  "kill-switch": { modelled: false, why: "a person's act, engaged for minutes; nothing says when it lifts" },
  "revive-held": { modelled: false, why: "only a restored board's, until its transcript carry runs once at the switch (AFK-3342)" },
  paused: { modelled: false, why: "a person's act; nothing says when Resume comes" },
  adoption: { modelled: false, why: "lasts the minute after a restart" },
  holder: { modelled: false, why: "turns on who owns each piece of work, which the order doesn't carry; the pick's other members serve it" },
  cell: { modelled: false, why: "a hosted cell's room is its slots, which `doSlots` already counts" },
  never: { modelled: false, why: "the sweep fails such a Do rather than holding it" },
  "spend-ceiling": { modelled: false, why: "no product sets a weekly spend ceiling today (AFK-342)" },
  room: { modelled: false, why: "the projection doesn't model what running sessions will still spend, and a wait for room lifts within the hour, below the schedule's grain (AFK-12491)" },
} as const satisfies Record<Hold["kind"], HoldPlace>;
