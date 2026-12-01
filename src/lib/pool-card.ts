import { listAccountShares } from "./store/bound/accounts";
import { listPoolMembers } from "./store/bound/pools";
import { may, type Sight } from "./sight";
import type { PoolReach } from "./pool-reach";
import type { RoleScope } from "./domain/jobs";
import type { PoolWorld } from "./pool-read";
import type { PoolMember } from "./account-pick";

/**
 * What the Claude accounts card shows a reader at a level, read once for
 * `/api/pools` and for `/api/accounts/holds`, whose warnings are for the
 * accounts the card lists (AFK-2032): the members, and the accounts its Add
 * menu offers.
 */

/** What decides which accounts this person may put in the scope's pool (AFK-3018). */
export async function poolReachOf(sight: Sight, scope: RoleScope, clientOf: (scope: RoleScope) => string | null): Promise<PoolReach> {
  const [rows, shares] = await Promise.all([listPoolMembers(), listAccountShares()]);
  return {
    adminAll: may(sight, "adminAll", { kind: "all" }),
    clientId: clientOf(scope),
    allPool: rows.filter((r) => r.level.kind === "all").map((r) => r.accountId),
    shares,
  };
}

/**
 * The members the card lists at a level: the pool it runs on, or, where a
 * level's own pool is stored but not in effect (a product's, on a hub), its
 * own stored members, so the editor edits what is stored.
 */
export async function cardMembers(pools: PoolWorld, scope: RoleScope): Promise<PoolMember[]> {
  const pool = pools.poolOf(scope);
  if (!pool.own || pool.inEffect) return pool.members;
  const key = scope.kind === "all" ? null : scope.id;
  return (await listPoolMembers()).flatMap((r) => {
    const account = pools.accounts.get(r.accountId);
    const mine = r.level.kind === scope.kind && (r.level.kind === "all" ? key === null : r.level.id === key);
    if (!mine || !account) return [];
    const budget = pool.members.find((m) => m.account.id === account.id)?.budget ?? null;
    return [{ account, stopAt: r.stopAt, week: r.week, budget }];
  });
}
