import { isScriptedProvider, providerHasHolder, type Account } from "./domain/clients";
import { type Actor, type RoleScope } from "./domain/jobs";
import { accountRefusal, peopleWithRoleAt } from "./account-holder";
import { readPools, type PoolWorld } from "./pool-read";
import { loadRoleWorld, type RoleWorld } from "./roles";
import { NEEDS_A_CELL } from "./domain/sessions";
import { onHub } from "./hub";
import { holderAsk, macHeld, readSpawnWorld, type SpawnWorld } from "./session-pick";
import { pinnedHeldLine, pinnedPick } from "./todo-account";
import type { AccountPick } from "./account-pick";

/*
 * Whether a todo's or a session's pool holds its work for its account's
 * holder (AFK-1053, AFK-2754): the rule in `account-holder.ts` read against
 * the pools and the spawn's world, which `session-pick.ts` reads with that
 * rule, so the reading sits above both (AFK-5214).
 */

/**
 * Why a pool won't serve this work (AFK-2754): only where some member has
 * room but every one with room is a subscription its owner may not use.
 * Null where a member serves it, or where the pool is held for another
 * reason, which is the account stop's to say.
 */
function poolRefusal(pools: PoolWorld, level: RoleScope, refuse: (account: Account) => string | null): string | null {
  const bare = pools.pickAt(level);
  if (!bare.account) return null;
  const owned = pools.pickAt(level, { holder: refuse });
  if (owned.account) return null;
  return owned.passed.find((p) => p.kind === "holder")?.why ?? null;
}

/**
 * Why a Do on this todo would be held, or null: no account in its
 * product's pool serves its owner. Reads the role world only for unowned
 * work on a subscription; `roles` lets a caller judging many read it once,
 * and `pools` the pools.
 */
export async function todoAccountHold(
  todo: { productId: string; owner: Actor | null; accountId?: string | null },
  roles?: () => Promise<RoleWorld>,
  given?: PoolWorld,
): Promise<string | null> {
  if (todo.accountId) return await todoPinHold({ ...todo, accountId: todo.accountId }, roles, given);
  const level: RoleScope = { kind: "product", id: todo.productId };
  const pools = await macHeld(given ?? (await readPools()), level);
  const members = pools.poolOf(level).members.map((m) => m.account);
  if (!members.some((a) => providerHasHolder(a.provider))) return null;
  const people = todo.owner || !members.some((a) => a.holder) ? [] : peopleWithRoleAt(await (roles ?? loadRoleWorld)(), level);
  return poolRefusal(pools, level, (a) => accountRefusal(a, todo.owner, () => people));
}

/**
 * Why a Do on a todo pinned to an account would be held, or null (AFK-7264):
 * every stop of that one account, its owner's among them, in the account's
 * own words. Its product's pool has no say.
 */
export async function todoPinHold(
  todo: { productId: string; owner: Actor | null; accountId: string },
  roles?: () => Promise<RoleWorld>,
  given?: PoolWorld,
): Promise<string | null> {
  const pools = given ?? (await readPools());
  const pick = await todoPinPick(todo, roles, pools);
  return pick.account ? null : pinnedHeldLine(pick, pools.now);
}

/** The pick a Do on a pinned todo would get now (AFK-7264), its owner asked of the account as a pool member's is. */
export async function todoPinPick(
  todo: { productId: string; owner: Actor | null; accountId: string },
  roles: (() => Promise<RoleWorld>) | undefined,
  pools: PoolWorld,
): Promise<AccountPick> {
  const account = pools.accounts.get(todo.accountId);
  const holder = account ? await holderAsk(todo.owner, { kind: "product", id: todo.productId }, [account], roles) : undefined;
  return await pinnedPick({ productId: todo.productId, accountId: todo.accountId }, pools, { holder });
}

/**
 * Why this session may not spawn on its pool now, or null: its work's
 * owner, and its scope's people where it's unowned. `given` is what its
 * spawn already read (AFK-3417), which the pick then takes too.
 */
export async function sessionAccountHold(sessionId: string, given?: SpawnWorld): Promise<string | null> {
  const { level, pools, owner, roles, pin } = given ?? (await readSpawnWorld(sessionId));
  // A pinned Do's holder is asked by its pick, which holds it in its account's own words (AFK-7264).
  if (pin) return null;
  const members = pools.poolOf(level).members.map((m) => m.account);
  if (!members.some((a) => providerHasHolder(a.provider))) return null;
  const people = owner || !members.some((a) => a.holder) ? [] : peopleWithRoleAt(await roles(), level);
  return poolRefusal(pools, level, (a) => accountRefusal(a, owner, () => people));
}

/**
 * Why the dev server holds a Do on this todo, or null (AFK-2282): off a hub
 * only a scripted account starts a session, so a Do whose product pool
 * picks one that calls a model waits here, rather than failing a start on
 * every tick of the ready sweep. On a hub, never.
 */
export async function devServerAccountHold(todo: { productId: string; accountId?: string | null }, given?: PoolWorld): Promise<string | null> {
  if (onHub()) return null;
  const pools = given ?? (await readPools());
  // A pinned todo runs on its own account, whatever its pool would pick (AFK-7264).
  const account = todo.accountId ? (pools.accounts.get(todo.accountId) ?? null) : pools.pickAt({ kind: "product", id: todo.productId }).account;
  return account && !isScriptedProvider(account.provider) ? `${NEEDS_A_CELL}, and ${account.name} calls a model` : null;
}
