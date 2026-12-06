import { getAccount } from "./store/bound/accounts";
import { lastModelCallAt, ownerOfSessionWork, sessionSpawnAccount } from "./store/bound/sessions";
import { providerHasHolder, type Account, type PoolLevel } from "./domain/clients";
import { type Actor } from "./domain/jobs";
import { WARM_MS, type AccountPick, type PoolMember, type RoomAsk } from "./account-pick";
import { readPools, type PoolWorld } from "./pool-read";
import { roomAsk, workOfSession, type RoomWork } from "./room-reading";
import { accountRefusal, holdMacSubscriptions, peopleWithRoleAt } from "./account-holder";
import type { RoleWorld } from "./roles";
import { pinnedHeldLine, pinnedKiroModel, pinnedPick, pinOfSession, type TodoPin } from "./todo-account";

/**
 * The pick for one session's next spawn (AFK-2754): its level's pool, with
 * its work's owner (AFK-1053), its model where the spawn names one, and
 * the warm rule. This is what `accountForSession` became, and it runs only
 * for a spawn or a revive, or for a caller asking where that would go (a
 * usage-window mark, a move off an old account): a live session runs on
 * the account it was spawned on (`sessions.spawn_account_id`), and nothing
 * picks for it while it lives.
 */

/**
 * A session's level: its todo's product, its product, its client, or All
 * clients where no session is named. A session whose scope can't be read
 * (a store error, its row gone, or a todo that isn't there) throws
 * `ScopeUnread`, so its pick refuses rather than run its client's work on
 * All clients' pool (AFK-13269).
 */
export async function sessionLevel(sessionId: string | null | undefined): Promise<PoolLevel> {
  if (!sessionId) return { kind: "all" };
  const { scopeOfSession } = await import("./scope-of");
  const scope = await scopeOfSession(sessionId).catch((e: unknown) => {
    throw new ScopeUnread(sessionId, e instanceof Error ? e.message : String(e));
  });
  if (!scope) throw new ScopeUnread(sessionId, "its session or its todo isn't there");
  return scope;
}

/** A session whose scope couldn't be read, so no pool is picked for it (AFK-13269). */
export class ScopeUnread extends Error {
  readonly scopeUnread = true;
  constructor(sessionId: string, why: string) {
    super(`session ${sessionId}'s scope couldn't be read, so no pool picks for it: ${why}`);
  }
}

/** Whether this is `ScopeUnread`, by its field, since a sweep and a route each bundle their own copy of the class (Verification standard 2.15). */
export function isScopeUnread(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { scopeUnread?: unknown }).scopeUnread === true;
}

/** What a read gives, or null where it met a scope that can't be read: for a sweep that skips that session and goes on (AFK-13269). */
export async function unlessScopeUnread<T>(read: Promise<T>): Promise<T | null> {
  return await read.catch((e: unknown) => {
    if (isScopeUnread(e)) return null;
    throw e;
  });
}

/** The role world, read at its first call and kept for the rest. */
export function rolesOnce(): () => Promise<RoleWorld> {
  let world: Promise<RoleWorld> | null = null;
  return () =>
    (world ??= import("./roles").then(({ loadRoleWorld }) => loadRoleWorld()).catch((e: unknown) => {
      world = null;
      throw e;
    }));
}

/**
 * Why an account won't serve the work, or null: AFK-1053's rule, by its
 * owner, or for unowned work by the people at its scope, whose role world
 * is read only where unowned work meets a held subscription.
 */
export async function holderAsk(
  owner: Actor | null,
  level: PoolLevel,
  accounts: Account[],
  roles: () => Promise<RoleWorld> = rolesOnce(),
): Promise<(account: Account) => string | null> {
  let people: string[] = [];
  if (!owner && accounts.some((a) => providerHasHolder(a.provider) && a.holder)) {
    people = peopleWithRoleAt(await roles(), level);
  }
  return (account) => accountRefusal(account, owner, () => people);
}

/**
 * What a spawn reads before it starts (AFK-3417): its level, the pools with
 * the dev server's unheld subscriptions given their holder, its work's owner, and
 * the role world at its first ask. Read once, it serves both the holder's
 * hold (`sessionAccountHold`) and the pick (`accountForSession`), which
 * each read all of it again where given none.
 */
export interface SpawnWorld {
  level: PoolLevel;
  pools: PoolWorld;
  owner: Actor | null;
  roles: () => Promise<RoleWorld>;
  /**
   * The todo this session is the Do of, where it is pinned to an account
   * (AFK-7264): its pick is that account's alone, and a Kiro model named
   * beside it is the one its spawn runs (AFK-8575).
   */
  pin?: Pick<TodoPin, "productId" | "accountId" | "model"> | null;
}

export async function readSpawnWorld(sessionId: string, now = Date.now()): Promise<SpawnWorld> {
  const level = await sessionLevel(sessionId);
  const pools = await macHeld(await readPools(now), level);
  const owner = await ownerOfSessionWork(sessionId).catch(() => null);
  const pin = await pinOfSession(sessionId);
  return { level, pools, owner, roles: rolesOnce(), pin };
}

/**
 * The dev server's one person holds every subscription (AFK-1053): one added since boot is given them before it's judged.
 * The pools are read again whoever gave it: a pick running beside this one may have given it first, and this
 * one's `holdMacSubscriptions` then holds none, though these pools still show it unheld (AFK-5584).
 */
export async function macHeld(pools: PoolWorld, level: PoolLevel): Promise<PoolWorld> {
  const { onHub } = await import("./hub");
  if (onHub() || !pools.poolOf(level).members.some((m) => providerHasHolder(m.account.provider) && !m.account.holder)) return pools;
  await holdMacSubscriptions();
  return await readPools(pools.now);
}

export interface SessionPickOptions {
  /** The pools as this request or tick read them; read afresh where absent. */
  pools?: PoolWorld;
  /** What this spawn already read (AFK-3417): its level, pools and owner, taken as they are rather than read again. */
  world?: SpawnWorld;
  /** The model the spawn runs, where it names one: an account that doesn't map it is passed over. */
  model?: string | null;
  /** Whether the warm rule applies: a revive, never a first start. Defaults to yes; a first start has no last account anyway. */
  warm?: boolean;
  /**
   * Whether the holder rule (AFK-1053) is asked: yes for a spawn. A usage
   * window's mark asks without it, as it always did, since a revive meets
   * the rule at its spawn and waits there under its own line.
   */
  holder?: boolean;
  /** The level, for a spawn whose session isn't minted yet: a role's wake asks where its session would go. */
  level?: PoolLevel;
  /**
   * The fit (AFK-12491, its plan's Derived 7): the first subscription or
   * seat whose room covers the work after what the sessions running there
   * reserve. Only the spawn and revive, a usage window's mark and the move
   * off an old account ask for it, and a role's wake where room is kept
   * (`wakeHeld`). `work` names the job where no session does; `waits`
   * gives no account where none fits (`roomKept`), rather than the first
   * with room, which only a wake asks.
   */
  room?: { work?: RoomWork; waits?: boolean };
  now?: number;
}

/** The pick for this session's next spawn, or none, with the earliest time one comes back. */
export async function pickForSession(sessionId: string | null | undefined, opts: SessionPickOptions = {}): Promise<AccountPick> {
  const now = opts.now ?? Date.now();
  const world = opts.world;
  const level = world?.level ?? opts.level ?? (await sessionLevel(sessionId));
  const pools = world?.pools ?? (await macHeld(opts.pools ?? (await readPools(now)), level));
  const owner = world ? world.owner : sessionId ? await ownerOfSessionWork(sessionId).catch(() => null) : null;
  const pin = world ? (world.pin ?? null) : sessionId ? await pinOfSession(sessionId) : null;
  // A Do on a pinned todo runs on that account or waits for it, and never on its pool (AFK-7264).
  if (pin) {
    const account = pools.accounts.get(pin.accountId);
    const holder = opts.holder === false || !account ? undefined : await holderAsk(owner, level, [account], world?.roles);
    // A Kiro model named on the pin runs as it is, so the dials' model asks nothing of the account (AFK-8575).
    const model = opts.model && !pinnedKiroModel(pin, pools) ? await modelAsk(opts.model) : undefined;
    return await pinnedPick(pin, pools, { holder, model });
  }
  const holder =
    opts.holder === false ? undefined : await holderAsk(owner, level, pools.poolOf(level).members.map((m) => m.account), world?.roles);
  const model = opts.model ? await modelAsk(opts.model) : undefined;
  const keep = opts.warm === false || !sessionId ? null : await warmAccount(sessionId, now);
  const room = opts.room ? await roomOf(sessionId, opts.room, pools.poolOf(level).members, now) : undefined;
  return pools.pickAt(level, { holder, model, keep, room });
}

/** The fit's ask for a session's next spawn, or for the work a wake names (AFK-12491); undefined where neither can be read. */
async function roomOf(sessionId: string | null | undefined, room: NonNullable<SessionPickOptions["room"]>, members: PoolMember[], now: number): Promise<RoomAsk | undefined> {
  const work = room.work ?? (sessionId ? await workOfSession(sessionId) : null);
  return work ? await roomAsk(work, members, now, room.waits ?? false) : undefined;
}

/** The account the pick gives this session's next spawn: for a caller that must have one, as a spawn must. Throws where the pool is wholly held. */
export async function accountForSession(sessionId: string | null | undefined, opts: SessionPickOptions = {}): Promise<Account> {
  const pick = await pickForSession(sessionId, opts);
  if (pick.account) return pick.account;
  throw new PoolHeld(pick);
}

/** A spawn whose whole pool is held: nothing starts, and it comes back at `backAt`. */
export class PoolHeld extends Error {
  readonly poolHeld = true;
  constructor(readonly pick: Extract<AccountPick, { account: null }>) {
    // A pinned todo's Do waits on its one account, in that account's own words (AFK-7264).
    super(
      pick.pinned
        ? pinnedHeldLine(pick, Date.now())
        : `every model account in its pool is held${pick.backAt ? ` until ${pick.backAt}` : ""}: ${pick.passed.map((p) => p.why).join("; ") || "its pool is empty"}`,
    );
  }
}

/** The account a warm session last ran on: spawned on it, with its last model call within the hour (AFK-12431). */
async function warmAccount(sessionId: string, now: number): Promise<string | null> {
  const spawned = await sessionSpawnAccount(sessionId).catch(() => null);
  if (!spawned) return null;
  const last = await lastModelCallAt(sessionId).catch(() => null);
  return last && now - Date.parse(last) <= WARM_MS ? spawned : null;
}

async function modelAsk(model: string): Promise<(account: Account) => string | null> {
  const { mapModel } = await import("./account-token");
  return (account) => {
    try {
      mapModel(account, model);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
}

/** The account a live process runs on now: the one it was spawned on, never a pick (AFK-1133). */
export async function spawnedAccountOf(sessionId: string): Promise<Account | null> {
  const id = await sessionSpawnAccount(sessionId);
  return id ? await getAccount(id) : null;
}

/**
 * The pick at a level for a spawn no session owns (AFK-2754): a classifier
 * call for a product, an eval, the model catalogue at All clients. Nobody's
 * work, so no holder is asked; a subscription serves its holder's board's own
 * calls as it always did. Whatever the account's engine: afk's own one-turn
 * calls run on a Kiro account too (AFK-7009).
 */
export async function pickAtLevel(level: PoolLevel, opts: { model?: string | null; pools?: PoolWorld; now?: number } = {}): Promise<AccountPick> {
  const pools = opts.pools ?? (await readPools(opts.now ?? Date.now()));
  return pools.pickAt(level, { model: opts.model ? await modelAsk(opts.model) : undefined });
}

/**
 * The account one of afk's own calls for a session runs on (AFK-7009): the
 * one the session runs on, whatever its engine, else the pick for its next
 * spawn. Null where it has neither, and the call is refused or skipped.
 */
export async function ownCallAccount(sessionId: string): Promise<Account | null> {
  const spawned = await spawnedAccountOf(sessionId).catch(() => null);
  // A sign-in's account included: its calls run behind the fence's sign-in route (AFK-8031).
  if (spawned) return spawned;
  return await accountForSession(sessionId).catch(() => null);
}

/** The account the pick gives at a level, or null where its whole pool is held. */
export async function accountAtLevel(level: PoolLevel, opts: { model?: string | null; pools?: PoolWorld } = {}): Promise<Account | null> {
  return (await pickAtLevel(level, opts)).account;
}

/**
 * The account a level's new work goes to now, or its pool's first where
 * every one is held: for a reader that shows one account for a level (the
 * Models card, the account card), never for a spawn.
 */
export async function leadAccountAt(level: PoolLevel, pools?: PoolWorld): Promise<Account | null> {
  const world = pools ?? (await readPools());
  return world.pickAt(level).account ?? world.poolOf(level).members[0]?.account ?? null;
}
