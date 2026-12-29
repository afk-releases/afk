import { fits, type RoomWindow } from "./account-room";
import { accountStopLine, credentialStop, WINDOW_STOP_LINE, type TradeFault } from "./account-stop";
import { type AccountBudgetStatus } from "./domain/chrome-status";
import { isPaidProvider, type Account } from "./domain/clients";
import { FIVE_HOUR_MS, monthNow } from "./limit-share";
import { providerStopNow } from "./provider-stop";
import { possessive } from "./hold-words";
import { creditsStopLine, resetWords } from "./usage-limit";

/**
 * The pick (AFK-2754, ADR 0100): which account of a level's pool one spawn
 * runs on. Pure, so the store's one read of every pool (`pool-read.ts`)
 * feeds it, and its tests drive each step with no store at all.
 *
 * In order, for one spawn at a scope:
 *  1. The candidates are the scope's pool, its own or the one it uses.
 *  2. A held account drops out: its credential unreadable or refused, or
 *     its Roles Anywhere trade failing in the work's cell (AFK-15210), its
 *     provider's stop, a paid account's spent budget, a subscription's
 *     usage-limit stamp or a full week, a subscription that can't serve the
 *     work's owner (AFK-1053), or one that doesn't map the session's model.
 *     A Kiro account runs a session on kiro-cli (AFK-6741), afk's own model
 *     calls (AFK-7009) and research (AFK-7049), as a Claude account does.
 *  3. A warm session (revived within an hour of its last turn) stays on the
 *     account it last ran on, where that still has room. On a hub the
 *     client's slot account is kept the same way, however long ago.
 *  4. Subscriptions with room come first: raw week reading under the
 *     ceiling, soonest week reset first, then lowest week, then name. One
 *     never read comes after every one with a known reset. A Kiro seat is
 *     windowed the same way, on its month of credits (AFK-6742): held at
 *     100%, its reset a month on from the last.
 *     Asked for room kept (`room`, AFK-12490), the first of those whose
 *     every window covers the work after what the sessions running there
 *     reserve, a warm keep still first; where none does, the work waits, or
 *     takes the first with room as without it.
 *  5. Then paid accounts with room in every budget, least spent today first.
 *  6. Otherwise the whole pool is held: no account, and the earliest time
 *     one comes back.
 */

/** An hour covers both prompt caches' lifetimes, so a warm context never pays to re-cache. */
export const WARM_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** One account in a pool, with what the pick reads of it. */
export interface PoolMember {
  account: Account;
  /** A subscription's ceiling, a whole percentage of its week; null for none (100, or a paid account). */
  stopAt: number | null;
  /**
   * The newest seven-day reading, raw (0–1), and the reset it names, or a
   * Kiro seat's month of credits (`monthly`, AFK-6742) with its allowance
   * (`limit`, null for a seat with no cap, AFK-7193); null where it never
   * reported one.
   */
  week: { utilization: number; resetsAt: string; monthly?: true; limit?: number | null } | null;
  /**
   * The five-hour window now running, raw (0–1), and its reset, where the
   * account's newest five-hour reading falls inside the five hours it names
   * and they haven't reset (`fiveHourNow`, AFK-12487); absent or null
   * otherwise. Nothing in the pick reads it yet.
   */
  fiveHour?: { utilization: number; resetsAt: string } | null;
  /** A paid account's budgets now; null on anything else. */
  budget: AccountBudgetStatus | null;
}

/** Why a member was passed over, and when it comes back where that is known. */
export interface PassedOver {
  accountId: string;
  accountName: string;
  /** A held account's line, as the queued card says it; at a ceiling, "at its ceiling". */
  why: string;
  /** `pin`: a todo's pinned account it may not run on (AFK-7264), its grant lapsed or its client's cell holding one slot. */
  kind: "credential" | "provider" | "budget" | "usage" | "week" | "ceiling" | "holder" | "model" | "pin";
  /** When it comes back: a week's reset, a stamp's until, a budget period's start. Null where nothing says. */
  until: string | null;
  /** A Kiro seat's month of credits holds it, used up or at its ceiling (AFK-10677), rather than a week. */
  credits?: true;
}

/**
 * A passed-over member as `/api/pools` serves it, and as the held-account
 * still stands in for that answer (AFK-11326): `credits` only where the
 * pick sets it (AFK-10848).
 */
export function passedShown(p: PassedOver) {
  return { kind: p.kind, why: p.why, until: p.until, ...(p.credits ? { credits: true as const } : {}) };
}

/** A pick, from a pool or from a todo's pinned account alone (`pinned`, AFK-7264). */
export type AccountPick =
  | { account: Account; passed: PassedOver[]; pinned?: true }
  | {
      account: null;
      passed: PassedOver[];
      backAt: string | null;
      pinned?: true;
      /** No subscription or seat with room fits the work, which waits for room (`PickAsks.room`). */
      roomKept?: true;
    };

/**
 * Room kept for the work running on each account (AFK-12490, its plan's
 * Derived 5): what the pick reads to give work only an account whose every
 * window covers it after what the sessions there reserve.
 */
export interface RoomAsk {
  /** The work's expected stretch, in dollars; null with no estimate, when the pick reads as without room. */
  need: number | null;
  /** Dollars reserved on an account, the asking session's own left out (`reservedByAccount`). */
  reserved: (accountId: string) => number;
  /** A window's dollars a point (0–100), null where it has no price yet. */
  priceOf: (accountId: string, kind: RoomWindow["kind"]) => number | null;
  /** Waits where no subscription or seat fits, rather than taking the first with room. */
  waits: boolean;
}

export interface PickAsks {
  now: number;
  /** Why this account won't serve the work's owner (AFK-1053), or null where it will. Absent: nobody's work, the slot. */
  holder?: (account: Account) => string | null;
  /** Why this account can't run the session's model, or null. */
  model?: (account: Account) => string | null;
  /** The account to keep while it has room: a warm session's last, or a hub client's slot. */
  keep?: string | null;
  /** Room kept for running work (AFK-12490, AFK-12491). */
  room?: RoomAsk;
  /** Why the gateway of the work's cell can't trade this account's Roles Anywhere certificate (AFK-15210), or null. */
  trade?: (account: Account) => TradeFault | null;
}

/**
 * A week reading as of now: one naming a week already reset reads 0% on the
 * week that rolled on from it. A month of credits rolls on a month at a time
 * (AFK-6742).
 */
export function weekNow(week: PoolMember["week"], now: number): { utilization: number; resetsAt: string } | null {
  if (!week) return null;
  let resets = Date.parse(week.resetsAt);
  if (!Number.isFinite(resets)) return null;
  if (resets > now) return week;
  if (week.monthly) return { utilization: 0, resetsAt: monthNow(week.resetsAt, now).resetsAt };
  while (resets <= now) resets += WEEK_MS;
  return { utilization: 0, resetsAt: new Date(resets).toISOString() };
}

/**
 * A five-hour reading as a window now running (AFK-12487): the reading, where
 * it was read inside the five hours it names and those haven't reset by
 * `now`; null otherwise, since a window nobody has read since it rolled says
 * nothing of the one now running.
 */
export function fiveHourNow(reading: { utilization: number; resetsAt: string; at: string } | null | undefined, now: number): { utilization: number; resetsAt: string } | null {
  if (!reading) return null;
  const resets = Date.parse(reading.resetsAt);
  const at = Date.parse(reading.at);
  if (!Number.isFinite(resets) || !Number.isFinite(at)) return null;
  // Reset by now, or read outside the five hours it names.
  if (resets <= now) return null;
  if (at < resets - FIVE_HOUR_MS || at >= resets) return null;
  return { utilization: reading.utilization, resetsAt: reading.resetsAt };
}

/** A provider's stop while it stands: one whose words name when access comes back holds only until then (AFK-11829). */
function providerHeld(a: Account, now: number): { why: string; until: string | null } | null {
  const stop = providerStopNow(a.providerStop, now);
  if (!stop) return null;
  const lifts = stop.until ? { lifts: resetWords(stop.until, now) } : {};
  return { why: accountStopLine(a.name, { kind: "provider", reason: stop.reason, ...lifts }), until: stop.until };
}

/** Step 2's credential stop: the account's own, or its Roles Anywhere trade failing in the work's cell (AFK-15210). */
const credentialHeld = (a: Account, asks: PickAsks) => credentialStop(a, asks.trade?.(a));

/** Step 2: why a member is held whatever its room, or null. */
function heldWhy(m: PoolMember, asks: PickAsks): PassedOver | null {
  const a = m.account;
  const of = (kind: PassedOver["kind"], why: string, until: string | null, credits = false): PassedOver => ({ accountId: a.id, accountName: a.name, kind, why, until, ...(credits ? { credits: true as const } : {}) });
  const cred = credentialHeld(a, asks);
  if (cred) return of("credential", accountStopLine(a.name, cred), null);
  const provider = providerHeld(a, asks.now);
  if (provider) return of("provider", provider.why, provider.until);
  if (isPaidProvider(a.provider)) {
    if (m.budget?.stopLine) {
      const reached = m.budget.periods.filter((p) => p.reached).sort((x, y) => y.resetsAt.localeCompare(x.resetsAt))[0];
      return of("budget", m.budget.stopLine, reached?.resetsAt ?? null);
    }
  } else {
    // A Kiro seat's month of credits holds it in its own words (AFK-6742).
    const seat = a.provider === "kiro";
    const full = (until: string) => (seat ? creditsStopLine(a.name, until, asks.now) : WINDOW_STOP_LINE);
    // A stamp with its own reason, such as a seat's cloud lock, is not its credits.
    if (a.usageLimit && Date.parse(a.usageLimit.until) > asks.now) return of("usage", a.usageLimit.reason ?? full(a.usageLimit.until), a.usageLimit.until, seat && !a.usageLimit.reason);
    const week = weekNow(m.week, asks.now);
    if (week && week.utilization >= 1) return of("week", full(week.resetsAt), week.resetsAt, seat);
  }
  const holder = asks.holder?.(a) ?? null;
  if (holder) return of("holder", holder, null);
  const model = asks.model?.(a) ?? null;
  if (model) return of("model", model, null);
  return null;
}

/** Step 4's room: a subscription's raw week under its ceiling. A paid account held nowhere above has room. */
function ceilingHit(m: PoolMember, now: number): PassedOver | null {
  if (isPaidProvider(m.account.provider)) return null;
  const week = weekNow(m.week, now);
  const ceiling = (m.stopAt ?? 100) / 100;
  if (!week || week.utilization < ceiling) return null;
  const credits = m.week?.monthly ? { credits: true as const } : {};
  return { accountId: m.account.id, accountName: m.account.name, kind: "ceiling", why: `${m.account.name} is at its ceiling`, until: week.resetsAt, ...credits };
}

const spentToday = (m: PoolMember) => m.budget?.periods.find((p) => p.period === "daily")?.spentUsd ?? 0;

/** The members with room, in the order afk uses them (steps 4 and 5), and those passed over. */
export function poolOrder(members: PoolMember[], asks: PickAsks): { usable: PoolMember[]; passed: PassedOver[] } {
  const passed: PassedOver[] = [];
  const usable: PoolMember[] = [];
  for (const m of members) {
    const why = heldWhy(m, asks) ?? ceilingHit(m, asks.now);
    if (why) passed.push(why);
    else usable.push(m);
  }
  return { usable: ruleOrder(usable, asks.now), passed };
}

/**
 * Members in the rule's order (steps 4 and 5), held or not: subscriptions
 * by soonest week reset, then lowest week, then name, one never read after
 * every one with a known reset; then paid accounts, least spent today
 * first. The pool editor lists a pool this way (AFK-2757), so a held member
 * keeps its place and the order never follows a reading's rise to a ceiling.
 */
export function ruleOrder<M extends PoolMember>(members: M[], now: number): M[] {
  const windowed = members.filter((m) => !isPaidProvider(m.account.provider));
  const paid = members.filter((m) => isPaidProvider(m.account.provider));
  const resetOf = (m: PoolMember) => {
    const w = weekNow(m.week, now);
    return w ? Date.parse(w.resetsAt) : Number.POSITIVE_INFINITY;
  };
  const weekOf = (m: PoolMember) => weekNow(m.week, now)?.utilization ?? 0;
  const byName = (x: PoolMember, y: PoolMember) => x.account.name.localeCompare(y.account.name) || x.account.id.localeCompare(y.account.id);
  windowed.sort((x, y) => resetOf(x) - resetOf(y) || weekOf(x) - weekOf(y) || byName(x, y));
  paid.sort((x, y) => spentToday(x) - spentToday(y) || byName(x, y));
  return [...windowed, ...paid];
}

/** The windows a member reports, as the fit reads them: its week or month of credits to its ceiling, and its five hours where they run now. */
export function roomWindows(m: PoolMember, room: RoomAsk, now: number): RoomWindow[] {
  const out: RoomWindow[] = [];
  const week = weekNow(m.week, now);
  if (week) {
    const kind = m.week?.monthly ? "monthly_credits" : "seven_day";
    out.push({ kind, utilization: week.utilization, top: (m.stopAt ?? 100) / 100, usdPerPoint: room.priceOf(m.account.id, kind) });
  }
  if (m.fiveHour && Date.parse(m.fiveHour.resetsAt) > now) {
    out.push({ kind: "five_hour", utilization: m.fiveHour.utilization, top: 1, usdPerPoint: room.priceOf(m.account.id, "five_hour") });
  }
  return out;
}

/** Whether a member fits the work after what is reserved on it (Derived 5): a paid account never does, having no window. */
export function memberFits(m: PoolMember, room: RoomAsk, now: number): boolean {
  if (isPaidProvider(m.account.provider) || room.need === null) return false;
  return fits(roomWindows(m, room, now), room.reserved(m.account.id), room.need);
}

/**
 * Derived 5's fit: the first subscription or seat with room whose windows
 * cover the work after what is reserved there. Where none does, null, or
 * undefined where the fit doesn't apply: no estimate, or no subscription or
 * seat with room, so a paid account takes the work as it would without it.
 */
function fitting(usable: PoolMember[], room: RoomAsk, now: number): PoolMember | null | undefined {
  const windowed = usable.filter((m) => !isPaidProvider(m.account.provider));
  if (room.need === null || windowed.length === 0) return undefined;
  return windowed.find((m) => memberFits(m, room, now)) ?? null;
}

/** Room kept's part of the pick: the member that fits, "waits" where none does and the work waits, else undefined (no room asked, or it doesn't apply). */
function roomPick(usable: PoolMember[], asks: PickAsks): PoolMember | "waits" | undefined {
  if (!asks.room) return undefined;
  const fit = fitting(usable, asks.room, asks.now);
  if (fit !== null) return fit;
  return asks.room.waits ? "waits" : undefined;
}

/** The pick for one spawn, from a pool's members. */
export function pickFrom(members: PoolMember[], asks: PickAsks): AccountPick {
  const { usable, passed } = poolOrder(members, asks);
  const kept = asks.keep ? usable.find((m) => m.account.id === asks.keep) : undefined;
  const fit = kept ? undefined : roomPick(usable, asks);
  if (fit === "waits") return { account: null, passed, backAt: null, roomKept: true };
  const chosen = kept ?? fit ?? usable[0];
  if (chosen) return { account: chosen.account, passed };
  const backs = passed.flatMap((p) => (p.until ? [p.until] : [])).sort();
  return { account: null, passed, backAt: backs[0] ?? null };
}

/**
 * What holds a held account by its window rather than a stop, as the status
 * bar's flag names it (AFK-10677): a ceiling below 100, a Kiro seat's
 * credits used up, or a subscription's full week; null where its stop line
 * says it. `stop` is the line the work waits under.
 */
export function heldLimit(first: PassedOver | undefined, stop: string | undefined): "ceiling" | "credits" | "week" | null {
  if (first?.kind === "ceiling") return "ceiling";
  if (first?.credits && (first.kind === "usage" || first.kind === "week")) return "credits";
  return stop === WINDOW_STOP_LINE ? "week" : null;
}

/**
 * The line a wholly held pool's work waits under. A pool of one says its
 * account's own line, as a level on one account always has; a pool of
 * several names the level and when its first account comes back.
 */
export function poolHeldLine(levelName: string, pick: Extract<AccountPick, { account: null }>, clock: (iso: string) => string): string {
  if (pick.passed.length === 1) {
    const only = pick.passed[0];
    return only.kind === "ceiling" ? `${only.accountName} is at its ceiling · back at ${clock(only.until!)}` : only.why;
  }
  const first = pick.backAt ? pick.passed.find((p) => p.until === pick.backAt) : undefined;
  const back = first ? ` · ${first.accountName} back at ${clock(first.until!)}` : "";
  return `${possessive(levelName)} accounts are all out of room${back}`;
}
