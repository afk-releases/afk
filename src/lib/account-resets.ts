import { addDays, boardFormat, dayOfKey } from "./board-calendar";
import type { Account, AccountResets } from "./domain/clients";

/**
 * A subscription's Claude resets in hand (AFK-10638): the full resets
 * Anthropic has granted it and its holder hasn't used, recorded by an Admin
 * on Settings › Model accounts. afk never presses one: the press is on
 * claude.ai, under the account's own sign-in. This module reads the record:
 * how many the meter guard counts now (`countedResets`), whether today is
 * the last day to use them (`onLastDay`), what the Resets dialog sends
 * (`readResets`), and the line the account's row says (`resetsLine`).
 *
 * A reset counts until its last usable day starts, London time, as the
 * Budgets dialog reads its days; from then afk counts it no more, and asks
 * for it to be used that day.
 */

const WEEK_MS = 7 * 24 * 3_600_000;

/** The record of an account, none where it has none or isn't a subscription. */
function resetsOf(account: Pick<Account, "provider" | "resets">): AccountResets | null {
  const r = account.resets;
  return account.provider === "subscription" && r && r.held > 0 ? r : null;
}

/** When the last usable day starts, or null where the record names no day it can read. */
function lastDayStart(r: AccountResets): Date | null {
  return dayOfKey(r.until);
}

/** How many resets in hand the meter guard counts at `now`: every one held, until the last usable day starts. */
export function countedResets(account: Pick<Account, "provider" | "resets">, now: number): number {
  const r = resetsOf(account);
  const start = r ? lastDayStart(r) : null;
  return r && start && now < start.getTime() ? r.held : 0;
}

/** Whether `now` falls on the resets' last usable day, with any still held. */
export function onLastDay(account: Pick<Account, "provider" | "resets">, now: number): boolean {
  const r = resetsOf(account);
  const start = r ? lastDayStart(r) : null;
  return !!start && now >= start.getTime() && now < addDays(start, 1).getTime();
}

/**
 * The Resets dialog's fields as it sends them: a whole count from 0, and
 * while one or more is held, the last usable day as `YYYY-MM-DD`.
 */
export function readResets(raw: unknown): { held: number; until: string | null } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Send resets as held and until." };
  const given = raw as Record<string, unknown>;
  const v = given.held;
  const held = v === null || v === undefined || v === "" ? 0 : typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
  // The column's own range, and no bound of afk's: the count is the holder's.
  if (!Number.isInteger(held) || held < 0 || held > 2_147_483_647) return { error: "Resets held must be a whole number from 0." };
  if (held === 0) return { held, until: null };
  const until = typeof given.until === "string" ? given.until.trim() : "";
  if (!dayOfKey(until)) return { error: "Give the last day the resets can be used." };
  return { held, until };
}

/** A `YYYY-MM-DD` as the row says it: "Thu 10 Dec". */
function dayWords(key: string): string {
  return boardFormat(dayOfKey(key)!, "EEE d MMM");
}

/**
 * The muted line on a subscription's row, as AFK-10638's Words table gives
 * it, or null for none: "1 reset in hand, usable until Thu 10 Dec", "usable
 * today only" on the last day, led by "Reset used at 09:41, Thu 26 Nov"
 * once afk has read one used, until the subscription's own week next resets
 * (`weekResetsAt`, its newest reading's reset where known). Resets whose
 * last day has ended say nothing.
 */
export function resetsLine(account: Pick<Account, "provider" | "resets">, weekResetsAt: string | null, now: number): string | null {
  if (account.provider !== "subscription" || !account.resets) return null;
  const r = account.resets;
  const used = r.usedAt ? Date.parse(r.usedAt) : NaN;
  // The week running began a week before its reset; a reset used before that is last week's news.
  const weekBegan = weekResetsAt ? Date.parse(weekResetsAt) - WEEK_MS : now - WEEK_MS;
  const usedWords = Number.isFinite(used) && used >= weekBegan ? `Reset used at ${boardFormat(used, "HH:mm, EEE d MMM")}` : null;
  const counted = countedResets(account, now);
  const last = onLastDay(account, now);
  const held = counted > 0 || last ? r.held : 0;
  if (held === 0) return usedWords;
  const until = last ? "usable today only" : `usable until ${dayWords(r.until!)}`;
  if (usedWords) return `${usedWords} · ${held} in hand, ${until}`;
  return `${held} ${held === 1 ? "reset" : "resets"} in hand, ${until}`;
}
