import type { Account } from "./domain/clients";
import { latestReading } from "./store/bound/limit-readings";

/**
 * Each Kiro seat's month's reset as its last read answered it, by account
 * (AFK-8169): what lets the sweep read a seat every 2 minutes through the
 * 15 before it (`reading-refresh.ts`). Null where the store held none when
 * asked. Kept on `globalThis`, so every copy of this module a bundle makes
 * reads one map; a restart asks the store again.
 */
const KEY = Symbol.for("afk.kiro-resets");
type Global = typeof globalThis & { [KEY]?: Map<string, string | null> };
function seatResets(): Map<string, string | null> {
  const g = globalThis as Global;
  return (g[KEY] ??= new Map());
}

/** Note the reset a read of a Kiro seat answered. */
export function noteSeatReset(accountId: string, resetsAt: string): void {
  seatResets().set(accountId, resetsAt);
}

/** Each of these seats' resets, asking the store once a process for a seat no read has noted. */
export async function knownResets(accounts: Iterable<Account>): Promise<Map<string, string | null>> {
  const resets = seatResets();
  for (const account of accounts) {
    if (account.provider !== "kiro" || resets.has(account.id)) continue;
    const newest = await latestReading("monthly_credits", account.id);
    // A read that noted one meanwhile is newer than the store's.
    if (!resets.has(account.id)) resets.set(account.id, newest ? new Date(newest.resetsAt).toISOString() : null);
  }
  return resets;
}

/** For tests: forget every seat's reset. */
export function forgetSeatResetsForTests(): void {
  seatResets().clear();
}
