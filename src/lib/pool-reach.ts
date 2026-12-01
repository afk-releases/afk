import type { AccountShare } from "./domain/chrome-status";
import type { PoolWrite } from "./store/pools";

/**
 * Which Claude accounts a client may put in its own pool, or its products'
 * (AFK-3018). Accounts are an Admin at All clients' to manage, so who may
 * *use* one is no wider: an account in All clients' own pool, or one shared
 * to the client (an `account_shares` row weighing 1 or more). An Admin at
 * All clients may put any account anywhere. Pure, so the pool route's check
 * and the picker it feeds read one spelling.
 */
export interface PoolReach {
  /** Whether the writer is Admin at All clients. */
  adminAll: boolean;
  /** The client the level belongs to; null for All clients' own pool. */
  clientId: string | null;
  /** The accounts in All clients' own pool. */
  allPool: Iterable<string>;
  shares: AccountShare[];
}

/** Whether the level's client may use the account, whoever writes. */
export function clientMayUse(reach: Omit<PoolReach, "adminAll">, accountId: string): boolean {
  if (reach.clientId === null) return true;
  if ([...reach.allPool].includes(accountId)) return true;
  return reach.shares.some((s) => s.accountId === accountId && s.clientId === reach.clientId && s.weight >= 1);
}

/** The accounts this writer may add to the level's pool, of those named. */
export function usableAccounts<T extends { id: string }>(reach: PoolReach, accounts: T[]): T[] {
  return reach.adminAll ? accounts : accounts.filter((a) => clientMayUse(reach, a.id));
}

/** A ceiling as a number, 100 for none. */
const ceiling = (stopAt: number | null | undefined) => (stopAt == null ? 100 : stopAt);

/**
 * Why this write of a level's own pool is refused, or null. An account the
 * client may not use is refused unless an Admin at All clients already put
 * it in this pool: that placement is the grant, so it may stay, keep its
 * ceiling or lower it, or go, but only an Admin at All clients raises its
 * ceiling, which would draw more on an account never shared to the client.
 */
export function poolWriteRefusal(
  reach: PoolReach,
  existing: { accountId: string; stopAt: number | null }[],
  write: PoolWrite[] | null,
): string | null {
  if (reach.adminAll || reach.clientId === null || !write) return null;
  const before = new Map(existing.map((m) => [m.accountId, ceiling(m.stopAt)]));
  for (const m of write) {
    if (clientMayUse(reach, m.accountId)) continue;
    const had = before.get(m.accountId);
    if (had === undefined) return `only an Admin at All clients may put account ${m.accountId} in this pool: it is neither in All clients' pool nor shared to this client`;
    if (ceiling(m.stopAt) > had) return `only an Admin at All clients may raise the ceiling of account ${m.accountId}: it is neither in All clients' pool nor shared to this client`;
  }
  return null;
}
