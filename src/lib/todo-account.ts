import { listAccountShares } from "./store/bound/accounts";
import { latestReading } from "./store/bound/limit-readings";
import { getProduct, getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import type { AccountShare } from "./domain/chrome-status";
import { isPaidProvider, type Account, type PoolLevel } from "./domain/clients";
import { clientMayUse } from "./pool-reach";
import { accountBudgetStatus } from "./account-budgets";
import { poolHeldLine, type AccountPick, type PickAsks, type PoolMember } from "./account-pick";
import type { PoolWorld } from "./pool-read";
import { WINDOW_STOP_LINE } from "./account-stop";
import { limitRestLine, resetWords } from "./usage-limit";

/*
 * A todo pinned to an account (AFK-7264): its Do, and each revive of that
 * Do, runs on that account outside every pool, or waits for it. It never
 * falls back to a pool. Its Verify keeps its own pool, since a Verify's
 * session is the product's, not the todo's.
 *
 * Every start and revive asks again what a pool member is asked (its
 * credential, provider stop, budgets, usage window, holder and model), and
 * these too, AFK-5315's answers of 15 Nov 2026:
 *  - the grant: the todo's client may run on the account, as `clientMayUse`
 *    says (All clients' pool, or shared to the client), or an Admin at All
 *    clients has put it in a pool at the client or one of its products;
 *  - on a hub whose cell keeps one gateway slot for the client, only the
 *    slot's account, since dispatching another would move every session of
 *    the client onto it.
 */

/** The product a pin is judged at. */
export interface PinProduct {
  id: string;
  clientId: string | null;
}

/**
 * Why a todo on this product may not be pinned to this account, or null:
 * the grant, which the route asks too. A Kiro seat is judged as any other
 * account (AFK-10261): its holder, asked at the pin and at every start,
 * decides whose work it runs.
 */
export function grantRefusal(account: Account, product: PinProduct, world: PoolWorld, shares: AccountShare[]): string | null {
  if (!mayRunOn(account.id, product.clientId, world, shares)) {
    return `${account.name} is not an account this todo's client may run on`;
  }
  return null;
}

/** Why this todo may not run on this account now, or null: the grant and the client's cell. */
export function pinRefusal(account: Account, product: PinProduct, world: PoolWorld, shares: AccountShare[]): string | null {
  const refused = grantRefusal(account, product, world, shares);
  if (refused) return refused;
  const slot = product.clientId ? world.slotOf(product.clientId) : null;
  if (slot && slot !== account.id) {
    return `its client's cell sends every session through one account, so it can't run on ${account.name} until the cell routes by account`;
  }
  return null;
}

/** Whether a client may run on the account: shared or in All clients' pool, or placed in a pool at the client or one of its products. */
export function mayRunOn(accountId: string, clientId: string | null, world: PoolWorld, shares: AccountShare[]): boolean {
  const allPool = world.poolOf({ kind: "all" }).members.map((m) => m.account.id);
  if (clientMayUse({ clientId, allPool, shares }, accountId)) return true;
  return world.levelsHolding(accountId).some((l) => l.kind !== "all" && world.clientOf(l) === clientId);
}

/** The accounts a todo on this product may be pinned to, by name: what the Runs on menu offers. */
export function pinnableAccounts(product: PinProduct, world: PoolWorld, shares: AccountShare[]): Account[] {
  return [...world.accounts.values()]
    .filter((a) => grantRefusal(a, product, world, shares) === null)
    .sort((x, y) => x.name.localeCompare(y.name));
}

/** What a pinned pick reads beyond the pools: the store's, unless a test hands its own. */
export interface PinReads {
  product: (id: string) => Promise<PinProduct | null>;
  shares: () => Promise<AccountShare[]>;
  member: (account: Account, now: number) => Promise<PoolMember>;
}

/** The pinned account as a member of a pool of one: its newest week or month of credits, and a paid account's budgets. */
async function memberOf(account: Account, now: number): Promise<PoolMember> {
  const reading = account.provider === "kiro" ? await latestReading("monthly_credits", account.id) : await latestReading("seven_day", account.id);
  const week = reading
    ? { utilization: reading.utilization, resetsAt: reading.resetsAt, ...(reading.window === "monthly_credits" ? { monthly: true as const } : {}) }
    : null;
  const budget = isPaidProvider(account.provider) ? await accountBudgetStatus(account, new Date(now)) : null;
  // A pin is no pool member, so no pool's ceiling holds it: only the account's own limits.
  return { account, stopAt: null, week, budget };
}

const STORE_READS: PinReads = {
  product: async (id) => await getProduct(id),
  shares: listAccountShares,
  member: memberOf,
};

/**
 * The pick for a Do on a pinned todo: that account where it serves, else
 * none, with its own stop, as a pool of one says it. A pin whose account has
 * gone, or whose grant has lapsed, holds the Do the same way.
 */
export async function pinnedPick(
  todo: { productId: string; accountId: string },
  world: PoolWorld,
  asks: Omit<PickAsks, "now" | "keep"> = {},
  reads: PinReads = STORE_READS,
): Promise<AccountPick> {
  const held = (accountName: string, why: string): AccountPick => ({
    account: null,
    passed: [{ accountId: todo.accountId, accountName, kind: "pin", why, until: null }],
    backAt: null,
    pinned: true,
  });
  const account = world.accounts.get(todo.accountId);
  if (!account) return held("its pinned account", "the account this todo is pinned to is gone");
  const product = await reads.product(todo.productId);
  if (!product) return held(account.name, `${account.name} can't be checked against this todo's product`);
  const refused = pinRefusal(account, product, world, await reads.shares());
  if (refused) return held(account.name, refused);
  const level: PoolLevel = { kind: "product", id: todo.productId };
  return { ...world.pickAmong([await reads.member(account, world.now)], level, asks), pinned: true };
}

/**
 * The line a pinned Do waits under: its account's own stop, in the words a
 * pool of one gives it, except a full window, which a pool says without a
 * name: that reads as the usage-limit rest does, naming the account.
 */
export function pinnedHeldLine(pick: Extract<AccountPick, { account: null }>, now: number): string {
  const only = pick.passed.length === 1 ? pick.passed[0] : null;
  if (only?.until && (only.why === WINDOW_STOP_LINE || only.kind === "ceiling")) return limitRestLine(only.accountName, only.until, now);
  return poolHeldLine("This todo's account", pick, (iso) => resetWords(iso, now));
}

/** A todo's pin as a spawn reads it: the account, and the Kiro model named beside it, or null (AFK-8575). */
export interface TodoPin {
  id: string;
  productId: string;
  accountId: string;
  model: string | null;
}

/** The pinned todo a session is the Do of, or null: a Verify, a role or an exploration never is. */
export async function pinOfSession(sessionId: string): Promise<TodoPin | null> {
  const session = await getSession(sessionId).catch(() => null);
  if (!session || session.altitude !== "todo" || !session.attachId || (session.mode && session.mode !== "do")) return null;
  const todo = await getTodo(session.attachId).catch(() => null);
  if (!todo?.accountId) return null;
  return { id: todo.id, productId: todo.productId, accountId: todo.accountId, model: todo.accountModel ?? null };
}

/**
 * The Kiro model a pinned Do runs on as it is, past the dials and the map
 * (AFK-8575), or null: only where the pin names one and its account is a
 * Kiro seat, so a pin moved to another engine never carries it.
 */
export function pinnedKiroModel(pin: Pick<TodoPin, "accountId" | "model"> | null | undefined, world: Pick<PoolWorld, "accounts">): string | null {
  if (!pin?.model) return null;
  return world.accounts.get(pin.accountId)?.provider === "kiro" ? pin.model : null;
}
