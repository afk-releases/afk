import { listAccounts } from "./store/bound/accounts";
import { listClients } from "./store/bound/clients";
import { listPoolMembers } from "./store/bound/pools";
import type { PoolMemberRow } from "./store/pools";
import { listProductNames } from "./store/bound/products";
import { type AccountBudgetStatus } from "./domain/chrome-status";
import { isPaidProvider, signsThroughRolesAnywhere, type Account, type PoolLevel } from "./domain/clients";
import { budgetStatusesOf } from "./account-budgets";
import { fiveHourNow, pickFrom, poolHeldLine, type AccountPick, type PickAsks, type PoolMember } from "./account-pick";
import { onHub } from "./hub";
import type { Store } from "./store";
import { resetWords } from "./usage-limit";
import { tradeFaultIn } from "./cells/gateway-trades";

/**
 * One read of every pool (AFK-2754, Q3 of its plan): every level's own
 * pool with its members' accounts, newest week readings and budgets, read
 * in statements that don't grow with clients, products or pools, and each
 * level resolved to the pool it runs on in memory. `/api/status`,
 * `/api/cells`, `/api/overview`, admission and the pick all ask it, once
 * per request or sweep tick.
 */

/** A level's pool as it runs: its own, or the one above it that it uses. */
export interface PoolView {
  level: PoolLevel;
  /** The level whose pool this is: the level itself where it has its own. */
  from: PoolLevel;
  /** Whether the level has a pool of its own. */
  own: boolean;
  /**
   * False where the level's own pool is stored but not used: a product's,
   * on a hub, while its cell's gateway holds one slot per client (until its
   * agent routes by account, AFK-2758).
   */
  inEffect: boolean;
  /** Why it isn't, where it isn't. */
  whyNot: string | null;
  members: PoolMember[];
}

export interface PoolWorld {
  now: number;
  /** Every account, by id. */
  accounts: Map<string, Account>;
  /** A level's pool as it runs. */
  poolOf(level: PoolLevel): PoolView;
  /** A product's level, a client's, or All clients' for a scope with neither. */
  levelOf(scope: { productId?: string | null; clientId?: string | null }): PoolLevel;
  /** The client a level is under, or null at All clients. */
  clientOf(level: PoolLevel): string | null;
  /** A level's name, as a line says it. */
  nameOf(level: PoolLevel): string;
  /**
   * Whether AFK-2754's per-client rule holds for a client: on a hub, while
   * its cell's gateway holds one Claude slot for it, so all its sessions
   * take its one pick. Lifted cell by cell once a cell's agent routes model
   * calls by account (AFK-2758).
   */
  perClient(clientId: string): boolean;
  /** The pick at a level. On a hub, under the per-client rule, a client's pick keeps its gateway slot's account while that has room. */
  pickAt(level: PoolLevel, asks?: Omit<PickAsks, "now">): AccountPick;
  /**
   * The pick among these members for work at a level, outside its pool: a
   * todo's pinned account (AFK-7264). The level's cell rule holds (an IAM
   * Roles Anywhere account only in a hosted cell), but no slot is kept.
   */
  pickAmong(members: PoolMember[], level: PoolLevel, asks?: Omit<PickAsks, "now" | "keep">): AccountPick;
  /** On a hub under the per-client rule, the account a client's one gateway slot holds; null where it has none or the rule doesn't hold. */
  slotOf(clientId: string): string | null;
  /**
   * Why a level's work waits on its accounts, or null: only where its whole
   * pool is held, whoever owns the work (the holder rule is admission's
   * own, `account-holder.ts`).
   */
  heldLine(level: PoolLevel): string | null;
  /** When a wholly held level's first account comes back; null where it isn't held or nothing says. */
  backAt(level: PoolLevel): string | null;
  /** The levels whose pool, own or used, holds this account: All clients, clients and products. */
  levelsHolding(accountId: string): PoolLevel[];
  /** The clients whose pool, own or used, holds this account. */
  clientsHolding(accountId: string): { id: string; name: string; slug: string }[];
  /** The products whose own pool holds this account, by name, whether or not it is in effect (AFK-7488). */
  productsPlacing(accountId: string): string[];
}

const ALL: PoolLevel = { kind: "all" };
const keyOf = (l: PoolLevel) => (l.kind === "all" ? "all" : `${l.kind}:${l.id}`);

/** A stored member as the pick reads it at `now`: its five hours only while they run (AFK-12487). */
function memberOf(r: PoolMemberRow, account: Account, budget: AccountBudgetStatus | null, now: number): PoolMember {
  const fiveHour = fiveHourNow(r.fiveHour, now);
  return { account, stopAt: r.stopAt, week: r.week, budget, ...(fiveHour ? { fiveHour } : {}) };
}

/** The store reads the pool read makes: the process's own unless a test hands it a board of its own. */
export type PoolReads = Pick<Store, "listPoolMembers" | "listAccounts" | "listClients" | "listProductNames">;

/**
 * Read every pool once. `slots` names each hub client's gateway slot
 * account, where one is written, and `accountSlotCells` the cells whose
 * gateway routes by account; `store` is the board read, the process's own
 * by default.
 */
export async function readPools(
  now = Date.now(),
  deps: { slots?: () => Promise<Map<string, string>>; accountSlotCells?: () => Promise<Set<string>>; store?: PoolReads } = {},
): Promise<PoolWorld> {
  const store = deps.store ?? { listPoolMembers, listAccounts, listClients, listProductNames };
  const [rows, accountList, clients, products] = await Promise.all([store.listPoolMembers(), store.listAccounts(), store.listClients(), store.listProductNames()]);
  const accounts = new Map(accountList.map((a) => [a.id, a as Account]));
  const paid = [...new Set(rows.map((r) => r.accountId))].flatMap((id) => {
    const a = accounts.get(id);
    return a && isPaidProvider(a.provider) ? [a] : [];
  });
  const budgets = new Map<string, AccountBudgetStatus>(
    (paid.length ? await budgetStatusesOf(paid, new Date(now)) : []).map((b) => [b.accountId, b]),
  );
  const hub = onHub();
  const slots = hub ? await (deps.slots ?? hubSlots)() : new Map<string, string>();
  const byAccount = hub ? await (deps.accountSlotCells ?? hubAccountSlotCells)() : new Set<string>();
  const own = new Map<string, PoolMember[]>();
  for (const r of rows) {
    const account = accounts.get(r.accountId);
    if (!account) continue;
    const k = keyOf(r.level);
    const list = own.get(k) ?? [];
    list.push(memberOf(r, account, budgets.get(account.id) ?? null, now));
    own.set(k, list);
  }
  const clientOfProduct = new Map(products.map((p) => [p.id, p.clientId]));
  const clientName = new Map(clients.map((c) => [c.id, c]));
  const productName = new Map(products.map((p) => [p.id, p.name]));
  const perClient = (clientId: string | null): boolean => {
    if (!hub) return false;
    const cellId = clientId ? clientName.get(clientId)?.cellId : null;
    return !(cellId && byAccount.has(cellId));
  };

  const clientOf = (level: PoolLevel): string | null =>
    level.kind === "all" ? null : level.kind === "client" ? level.id : (clientOfProduct.get(level.id) ?? null);

  const poolOf = (level: PoolLevel): PoolView => {
    if (level.kind === "product") {
      const mine = own.get(keyOf(level));
      const client = clientOf(level);
      const up = client ? poolOf({ kind: "client", id: client }) : poolOf(ALL);
      if (mine?.length && !perClient(client)) return { level, from: level, own: true, inEffect: true, whyNot: null, members: mine };
      if (mine?.length) {
        return { ...up, level, own: true, inEffect: false, whyNot: "the client's cell sends every session through one account until each account has a gateway slot of its own" };
      }
      return { ...up, level, own: false };
    }
    if (level.kind === "client") {
      const mine = own.get(keyOf(level));
      if (mine?.length) return { level, from: level, own: true, inEffect: true, whyNot: null, members: mine };
      return { ...poolOf(ALL), level, own: false };
    }
    return { level, from: ALL, own: true, inEffect: true, whyNot: null, members: own.get("all") ?? [] };
  };

  // A Bedrock account on IAM Roles Anywhere serves only sessions in a cell (AFK-2634), whose gateway holds its certificate.
  // A level's sessions run in one only on a hub, for a client a hosted cell serves: never off a hub, where every session
  // is a Mac process, nor for a client in no cell or in the hub's own `local` one.
  const cellOf = (client: string | null): string | null => {
    const cellId = hub && client ? clientName.get(client)?.cellId : null;
    return cellId && cellId !== "local" ? cellId : null;
  };
  const inHostedCell = (client: string | null): boolean => cellOf(client) !== null;
  const cellsOnly = (a: Account, client: string | null): string | null =>
    signsThroughRolesAnywhere(a) && !inHostedCell(client) ? `${a.name} signs through IAM Roles Anywhere, which serves only sessions in a cell` : null;
  // A hosted cell whose gateway can't trade an account's Roles Anywhere certificate holds that account for the clients it serves (AFK-15210).
  const tradeAt = (client: string | null) => {
    const cellId = cellOf(client);
    return (a: Account) => (cellId ? tradeFaultIn(cellId, a.id) : null);
  };
  const pickAt = (level: PoolLevel, asks: Omit<PickAsks, "now"> = {}): AccountPick => {
    const pool = poolOf(level);
    // On a hub, a client's one pick sticks to its slot's account while that has room (AFK-2754's per-client rule).
    const client = clientOf(level);
    const slot = client && perClient(client) ? (slots.get(client) ?? null) : null;
    const trade = tradeAt(client);
    return pickFrom(pool.members, { ...asks, model: (a) => cellsOnly(a, client) ?? asks.model?.(a) ?? null, trade: (a) => trade(a) ?? asks.trade?.(a) ?? null, now, keep: slot ?? asks.keep ?? null });
  };
  const pickAmong = (members: PoolMember[], level: PoolLevel, asks: Omit<PickAsks, "now" | "keep"> = {}): AccountPick => {
    const client = clientOf(level);
    const trade = tradeAt(client);
    return pickFrom(members, { ...asks, model: (a) => cellsOnly(a, client) ?? asks.model?.(a) ?? null, trade: (a) => trade(a) ?? asks.trade?.(a) ?? null, now, keep: null });
  };

  const held = new Map<string, AccountPick>();
  const bare = (level: PoolLevel): AccountPick => {
    const client = clientOf(level);
    // One pool serves clients in different cells, and a failing trade holds it in one alone (AFK-15210): each cell's pick is its own.
    const cell = cellOf(client);
    const k = keyOf(poolOf(level).from) + (client && perClient(client) ? `@${client}` : "") + (cell ? `#${cell}` : "");
    let p = held.get(k);
    if (!p) held.set(k, (p = pickAt(level)));
    return p;
  };

  const nameOf = (level: PoolLevel): string =>
    level.kind === "all" ? "All clients" : level.kind === "client" ? (clientName.get(level.id)?.name ?? "This client") : (productName.get(level.id) ?? "This product");

  const levels: PoolLevel[] = [ALL, ...clients.map((c): PoolLevel => ({ kind: "client", id: c.id })), ...products.map((p): PoolLevel => ({ kind: "product", id: p.id }))];
  const levelsHolding = (accountId: string) => levels.filter((l) => poolOf(l).members.some((m) => m.account.id === accountId));

  return {
    now,
    accounts,
    poolOf,
    levelOf: (scope) => (scope.productId ? { kind: "product", id: scope.productId } : scope.clientId ? { kind: "client", id: scope.clientId } : ALL),
    clientOf,
    nameOf,
    perClient: (clientId) => perClient(clientId),
    pickAt,
    pickAmong,
    slotOf: (clientId) => (perClient(clientId) ? (slots.get(clientId) ?? null) : null),
    heldLine: (level) => {
      const p = bare(level);
      return p.account ? null : poolHeldLine(nameOf(poolOf(level).from), p, (iso) => resetWords(iso, now));
    },
    backAt: (level) => {
      const p = bare(level);
      return p.account ? null : p.backAt;
    },
    levelsHolding,
    clientsHolding: (accountId) =>
      clients.filter((c) => poolOf({ kind: "client", id: c.id }).members.some((m) => m.account.id === accountId)).map((c) => ({ id: c.id, name: c.name, slug: c.slug })),
    productsPlacing: (accountId) =>
      products.filter((p) => own.get(`product:${p.id}`)?.some((m) => m.account.id === accountId)).map((p) => p.name),
  };
}

/** The cells whose gateway routes by account (AFK-2758), as their agents last said. */
async function hubAccountSlotCells(): Promise<Set<string>> {
  const { accountSlotCells } = await import("./gateway/slots");
  return await accountSlotCells();
}

/** Each hub client's gateway slot account (AFK-1571's `Written.account`), from the one setting the gateway records. */
async function hubSlots(): Promise<Map<string, string>> {
  const { slotAccounts } = await import("./gateway/slots");
  return await slotAccounts();
}
