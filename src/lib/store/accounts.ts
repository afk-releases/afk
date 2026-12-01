import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { type AccountShare } from "../domain/chrome-status";
import { ACCOUNT_PROVIDERS, isPaidProvider, providerHasHolder, type Account, type AccountBudgets, type AccountUses, type AccountProvider, type AccountWithClients, type ProviderSettings } from "../domain/clients";
import { type Actor } from "../domain/jobs";

interface AccountRow {
  id: string;
  name: string;
  provider: AccountProvider;
  token_path: string;
  provider_settings: string;
  model_map: string;
  /** In All clients' pool (AFK-2754), as `ACCOUNT_COLUMNS` reads it. */
  in_all: boolean | number;
  token_refused_at: string | null;
  holder_person_id: string | null;
  holder_person_name: string | null;
  budget_daily_usd: number | null;
  budget_weekly_usd: number | null;
  budget_monthly_usd: number | null;
  provider_stop_at: string | null;
  provider_stop_reason: string | null;
  usage_limit_at: string | null;
  usage_limit_until: string | null;
  usage_limit_reason?: string | null;
  credential_unreadable_at: string | null;
  credential_unreadable_why: string | null;
  tools_by_command?: boolean | null;
  resets_held?: number | null;
  resets_until?: string | null;
  resets_recorded_at?: string | null;
  reset_used_at?: string | null;
  removed_at?: string | null;
  created_at: string;
}

/** A JSON object column, or `{}` for anything else: a row is never unreadable for its settings. */
function readObject(raw: string | null | undefined): Record<string, string> {
  try {
    const v = JSON.parse(raw ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function toAccount(r: AccountRow): Account {
  return {
    id: r.id,
    name: r.name,
    provider: r.provider,
    tokenPath: r.token_path,
    providerSettings: readObject(r.provider_settings) as ProviderSettings,
    modelMap: readObject(r.model_map),
    isDefault: !!r.in_all,
    tokenRefusedAt: r.token_refused_at,
    holder: r.holder_person_id ? { id: r.holder_person_id, name: r.holder_person_name ?? "" } : null,
    budgets: {
      daily: r.budget_daily_usd ?? null,
      weekly: r.budget_weekly_usd ?? null,
      monthly: r.budget_monthly_usd ?? null,
    },
    providerStop: r.provider_stop_at ? { at: r.provider_stop_at, reason: r.provider_stop_reason ?? "" } : null,
    usageLimit: r.usage_limit_until
      ? { at: r.usage_limit_at ?? r.usage_limit_until, until: r.usage_limit_until, ...(r.usage_limit_reason ? { reason: r.usage_limit_reason } : {}) }
      : null,
    credentialUnreadable: r.credential_unreadable_at
      ? { at: r.credential_unreadable_at, why: r.credential_unreadable_why ?? "" }
      : null,
    toolsByCommand: r.tools_by_command === true,
    // Only where an Admin recorded some (AFK-10638): every other account's answer stays as it was.
    ...(r.resets_recorded_at || r.reset_used_at
      ? { resets: { held: r.resets_held ?? 0, until: r.resets_until ?? null, recordedAt: r.resets_recorded_at ?? null, usedAt: r.reset_used_at ?? null } }
      : {}),
    ...(r.removed_at ? { removedAt: r.removed_at } : {}),
    createdAt: r.created_at,
  };
}

/**
 * A `json_agg` of names or ids, null where it gathered none. On Postgres the
 * driver hands an array back as its literal, `{a,b}` (`fetch_types: false`),
 * where PGlite parses it, so a list is gathered as json, which either may
 * hand back as text, and read here (AFK-8933).
 */
type Listed = string[] | string | null;
function listOf(raw: Listed): string[] {
  return typeof raw === "string" ? (JSON.parse(raw) as string[]) : (raw ?? []);
}

/** An account row, with whether it is in All clients' pool (AFK-2754). */
const ACCOUNT_COLUMNS = `a.*, EXISTS (SELECT 1 FROM account_pool_members m
                                        WHERE m.account_id = a.id AND m.client_id IS NULL AND m.product_id IS NULL) AS in_all`;

/**
 * The first account of a session's pool, as the store alone can say it: its
 * product's own pool, else its client's, else All clients'. For a reader
 * with no spawn to ask the pick for (a backfill of rows written before the
 * spawn's account was kept), never for a spawn.
 */
const FIRST_OF_POOL = `COALESCE(
  (SELECT account_id FROM account_pool_members WHERE product_id = w.product_id ORDER BY seq LIMIT 1),
  (SELECT account_id FROM account_pool_members WHERE client_id = w.client_id ORDER BY seq LIMIT 1),
  (SELECT account_id FROM account_pool_members WHERE client_id IS NULL AND product_id IS NULL ORDER BY seq LIMIT 1))`;

/**
 * Claude accounts (AFK-428): each payer for Claude, with its stamps. Which
 * account a spawn runs on is the pick's (`pool-read.ts`, AFK-2754), from the
 * level's pool (`pools.ts`): no client or product names one here.
 *
 * Only rows live here. The token files are written by `lib/accounts.ts`,
 * which is the one module that touches them.
 */
export function makeAccounts(db: PgDb) {
  /**
   * Every account, with the clients and products whose own pool holds it
   * (`clients`, `products`) and,
   * for one in All clients' pool, the clients with no pool of their own,
   * which use it (`inheriting`, AFK-980). A removed account (AFK-8556) is
   * left out unless `removed` asks for it, as Spend does to keep naming it.
   */
  async function listAccounts(opts: { removed?: boolean } = {}): Promise<AccountWithClients[]> {
    // The accounts and, beside them, since neither needs the other (AFK-3558),
    // each client with the accounts of its own pool and each product with a
    // pool of its own (AFK-2757's In the pools of), in one statement.
    const [rows, levels] = (await Promise.all([
      db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts a${opts.removed ? "" : " WHERE a.removed_at IS NULL"} ORDER BY in_all DESC, lower(a.name)`).all(),
      db
        .prepare(
          `SELECT * FROM (
             SELECT 'client' AS kind, c.id, c.name, COALESCE(c.slug, c.id) AS slug,
                    (SELECT json_agg(m.account_id) FROM account_pool_members m WHERE m.client_id = c.id) AS own
               FROM clients c
             UNION ALL
             SELECT 'product', p.id, p.name, p.slug,
                    (SELECT json_agg(m.account_id) FROM account_pool_members m WHERE m.product_id = p.id)
               FROM products p WHERE EXISTS (SELECT 1 FROM account_pool_members m WHERE m.product_id = p.id)
           ) l ORDER BY lower(l.name)`,
        )
        .all(),
    ])) as [AccountRow[], { kind: "client" | "product"; id: string; name: string; slug: string; own: string[] | string | null }[]];
    const clients = levels.filter((l) => l.kind === "client");
    const products = levels.filter((l) => l.kind === "product");
    const own = (c: { own: string[] | string | null }) => listOf(c.own);
    return rows.map((r) => ({
      ...toAccount(r),
      clients: clients.filter((c) => own(c).includes(r.id)).map((c) => ({ id: c.id, name: c.name, slug: c.slug })),
      products: products.filter((p) => own(p).includes(r.id)).map((p) => ({ id: p.id, name: p.name, slug: p.slug })),
      inheriting: r.in_all
        ? clients.filter((c) => own(c).length === 0).map((c) => ({ id: c.id, name: c.name, slug: c.slug }))
        : [],
    }));
  }

  async function getAccount(id: string): Promise<Account | null> {
    const row = (await db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts a WHERE a.id = ?`).get(id)) as
      | AccountRow
      | undefined;
    return row ? toAccount(row) : null;
  }

  /**
   * The first account of All clients' pool, by when it joined: what a
   * reader with no spawn falls back to (a gauge asked for no account). A
   * spawn asks the pick. Migration 1 seeds the default and the pools'
   * migration puts it in the pool, and nothing empties that pool, so a
   * store without one is a store something broke.
   */
  async function defaultAccount(): Promise<Account> {
    const row = (await db
      .prepare(
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts a
           JOIN account_pool_members m ON m.account_id = a.id AND m.client_id IS NULL AND m.product_id IS NULL
          ORDER BY m.seq LIMIT 1`,
      )
      .get()) as AccountRow | undefined;
    if (!row) throw new Error("All clients' model account pool is empty — Settings › Model accounts should name one");
    return toAccount(row);
  }

  /**
   * The account a session was spawned on, else the first of its pool
   * (`FIRST_OF_POOL`). Only for rows a backfill stamps; a spawn asks the
   * pick (AFK-2754).
   */
  async function accountOfSessionRecord(sessionId: string | null | undefined): Promise<Account> {
    if (!sessionId) return defaultAccount();
    const row = (await db
      .prepare(
        `WITH w AS (
           SELECT s.spawn_account_id,
                  CASE s.altitude WHEN 'product' THEN s.attach_id
                                  WHEN 'todo' THEN (SELECT product_id FROM todos WHERE id = s.attach_id) END AS product_id,
                  CASE s.altitude
                    WHEN 'client' THEN s.attach_id
                    WHEN 'product' THEN (SELECT client_id FROM products WHERE id = s.attach_id)
                    WHEN 'todo' THEN (SELECT p.client_id FROM todos t JOIN products p ON p.id = t.product_id WHERE t.id = s.attach_id)
                  END AS client_id
             FROM sessions s WHERE s.id = ?
         )
         SELECT COALESCE((SELECT id FROM accounts WHERE id = w.spawn_account_id), ${FIRST_OF_POOL}) AS account_id FROM w`,
      )
      .get(sessionId)) as { account_id: string | null } | undefined;
    return (row?.account_id ? await getAccount(row.account_id) : null) ?? (await defaultAccount());
  }

  async function createAccount(
    name: string,
    tokenPath: string,
    shape: {
      provider?: AccountProvider;
      providerSettings?: ProviderSettings;
      modelMap?: Record<string, string>;
      /** A subscription's holder (AFK-1053): whoever added it. A paid account has none. */
      holder?: Actor | null;
      /**
       * The account's id, where its maker fixes one (AFK-2146): a hub's seed
       * makes its keyless Bedrock account at the id a cloud's trust pins, as
       * its token's subject `account:<id>`. Otherwise a new one.
       */
      id?: string;
    } = {},
  ): Promise<Account> {
    const id = shape.id ?? randomUUID();
    await db.prepare(
      "INSERT INTO accounts (id, name, token_path, provider, provider_settings, model_map, holder_person_id, holder_person_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      name,
      tokenPath,
      shape.provider ?? "subscription",
      JSON.stringify(shape.providerSettings ?? {}),
      JSON.stringify(shape.modelMap ?? {}),
      holderOf(shape.provider ?? "subscription", shape.holder)?.id ?? null,
      holderOf(shape.provider ?? "subscription", shape.holder)?.name ?? null,
    );
    return (await getAccount(id))!;
  }

  /** An account's provider settings and model map, replaced whole: Settings sends both as the dialog shows them. */
  async function setAccountShape(
    id: string,
    shape: { providerSettings: ProviderSettings; modelMap: Record<string, string> },
  ): Promise<Account | null> {
    await db.prepare("UPDATE accounts SET provider_settings = ?, model_map = ? WHERE id = ?").run(
      JSON.stringify(shape.providerSettings),
      JSON.stringify(shape.modelMap),
      id,
    );
    return await getAccount(id);
  }

  /**
   * Change an account's shape from what it holds now (AFK-7346): `decide`
   * reads the account as stored and gives the shape to write, or null to
   * write none. The write lands only while the row still holds the map and
   * settings `decide` read, so a person's save in between is never written
   * over; on a miss it reads and decides again, at most three times. The
   * account as stored afterwards, null where there is none.
   */
  async function reshapeAccount(
    id: string,
    decide: (account: Account) => { providerSettings: ProviderSettings; modelMap: Record<string, string> } | null,
  ): Promise<Account | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = (await db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts a WHERE a.id = ?`).get(id)) as AccountRow | undefined;
      if (!row) return null;
      const shape = decide(toAccount(row));
      if (!shape) return toAccount(row);
      const { changes } = await db
        .prepare("UPDATE accounts SET provider_settings = ?, model_map = ? WHERE id = ? AND provider_settings = ? AND model_map = ?")
        .run(JSON.stringify(shape.providerSettings), JSON.stringify(shape.modelMap), id, row.provider_settings, row.model_map);
      if (changes > 0) return await getAccount(id);
    }
    return await getAccount(id);
  }

  async function renameAccount(id: string, name: string): Promise<Account | null> {
    await db.prepare("UPDATE accounts SET name = ? WHERE id = ?").run(name, id);
    return getAccount(id);
  }

  /**
   * Stamp an account's token as refused. True only when it was not already
   * stamped, which is what makes the push fire once per refusal rather than
   * once for every session on the account.
   */
  async function markTokenRefused(id: string): Promise<boolean> {
    return (
      (
        await db
          .prepare(
            `UPDATE accounts SET token_refused_at = statement_timestamp()
              WHERE id = ? AND token_refused_at IS NULL`,
          )
          .run(id)
      ).changes > 0
    );
  }

  /** Clear the refusal: a token was replaced, or a turn on it succeeded. A no-op, and no write, when nothing was stamped. */
  async function clearTokenRefused(id: string): Promise<void> {
    await db.prepare(
      "UPDATE accounts SET token_refused_at = NULL WHERE id = ? AND token_refused_at IS NOT NULL",
    ).run(id);
  }

  /**
   * Stamp an account whose own credential could not be read at a spawn
   * (AFK-1983). True only when it was not already stamped, so the push goes
   * once per fault rather than once for every start that meets it.
   */
  async function markCredentialUnreadable(id: string, why: string): Promise<boolean> {
    return (
      (await db
        .prepare(
          `UPDATE accounts SET credential_unreadable_at = statement_timestamp(), credential_unreadable_why = ?
            WHERE id = ? AND credential_unreadable_at IS NULL`,
        )
        .run(why, id)).changes > 0
    );
  }

  /** Lift it: a credential was saved or read, a Check signed in, or a turn ran. No write when nothing was stamped. */
  async function clearCredentialUnreadable(id: string): Promise<boolean> {
    return (
      (await db
        .prepare(
          "UPDATE accounts SET credential_unreadable_at = NULL, credential_unreadable_why = NULL WHERE id = ? AND credential_unreadable_at IS NOT NULL",
        )
        .run(id)).changes > 0
    );
  }

  /** Repoint an account at where its token now lives: a moved file, or OpenBao (AFK-643). */
  async function setAccountTokenPath(id: string, tokenPath: string): Promise<void> {
    await db.prepare("UPDATE accounts SET token_path = ? WHERE id = ?").run(tokenPath, id);
  }

  /**
   * Name a subscription's holder (AFK-1053), or nobody. Only a subscription
   * has one: a paid account's row is left as it is and comes back unchanged.
   */
  async function setAccountHolder(id: string, holder: Actor | null): Promise<Account | null> {
    const held = ACCOUNT_PROVIDERS.filter(providerHasHolder);
    await db.prepare(
      `UPDATE accounts SET holder_person_id = ?, holder_person_name = ? WHERE id = ? AND provider IN (${held.map(() => "?").join(", ")})`,
    ).run(holder?.id ?? null, holder?.name ?? null, id, ...held);
    return await getAccount(id);
  }

  /**
   * Give every subscription with no holder this person (AFK-1053): a Mac's
   * one person added them all. How many it named.
   */
  async function holdUnheldSubscriptions(holder: Actor): Promise<number> {
    const held = ACCOUNT_PROVIDERS.filter(providerHasHolder);
    return (
      (await db
        .prepare(
          `UPDATE accounts SET holder_person_id = ?, holder_person_name = ? WHERE provider IN (${held.map(() => "?").join(", ")}) AND holder_person_id IS NULL`,
        )
        .run(holder.id, holder.name, ...held)).changes
    );
  }

  /**
   * A paid account's budgets (AFK-840), replaced whole as the Budgets dialog
   * sends them. A subscription or a scripted account has none, so its row is
   * left as it is.
   */
  async function setAccountBudgets(id: string, budgets: AccountBudgets): Promise<Account | null> {
    const paid = ACCOUNT_PROVIDERS.filter(isPaidProvider);
    await db.prepare(
      `UPDATE accounts SET budget_daily_usd = ?, budget_weekly_usd = ?, budget_monthly_usd = ? WHERE id = ? AND provider IN (${paid.map(() => "?").join(", ")})`,
    ).run(budgets.daily, budgets.weekly, budgets.monthly, id, ...paid);
    return await getAccount(id);
  }

  /**
   * A subscription's Claude resets in hand (AFK-10638), replaced whole as the
   * Resets dialog sends them, and stamped as recorded now: a reading taken
   * before that never reads one used (`reset-seen.ts`). Any other provider's
   * row is left as it is.
   */
  async function setAccountResets(id: string, held: number, until: string | null): Promise<Account | null> {
    await db
      .prepare(
        `UPDATE accounts SET resets_held = ?, resets_until = ?, resets_recorded_at = statement_timestamp()
          WHERE id = ? AND provider = 'subscription'`,
      )
      .run(held, held > 0 ? until : null, id);
    return await getAccount(id);
  }

  /**
   * Take one reset from a subscription's count (AFK-10638): afk read one used
   * at `at`. Only where one is held and none was read used at or after `at`,
   * so two passes reading the same fall take one between them. True where it
   * took one.
   */
  async function takeReset(id: string, at: string): Promise<boolean> {
    return (
      (await db
        .prepare(
          `UPDATE accounts SET resets_held = resets_held - 1, reset_used_at = ?,
                  resets_until = CASE WHEN resets_held > 1 THEN resets_until END
            WHERE id = ? AND resets_held > 0 AND (reset_used_at IS NULL OR reset_used_at < ?)`,
        )
        .run(at, id, at)).changes > 0
    );
  }

  /**
   * Whether sessions on this account reach afk's tools as a shell command
   * (AFK-7507). A session already started keeps the way it started.
   */
  async function setAccountToolsByCommand(id: string, byCommand: boolean): Promise<Account | null> {
    await db.prepare("UPDATE accounts SET tools_by_command = ? WHERE id = ?").run(byCommand, id);
    return await getAccount(id);
  }

  /**
   * Stamp the account stopped by its provider on money (AFK-840). True only
   * when it was not already stamped, so the push goes once per stop rather
   * than once for every session that meets it. `lapsed` is the `at` of a
   * stamp that stopped standing when the time its words named passed
   * (AFK-11829): that one is stamped over, compare-and-set on its `at`, so
   * two refusals at once still write and push once.
   */
  async function markProviderStop(id: string, reason: string, lapsed: string | null = null): Promise<boolean> {
    return (
      (await db
        .prepare(
          `UPDATE accounts SET provider_stop_at = statement_timestamp(), provider_stop_reason = ?
            WHERE id = ? AND (provider_stop_at IS NULL OR provider_stop_at = ?::timestamptz)`,
        )
        .run(reason, id, lapsed)).changes > 0
    );
  }

  /** Lift the provider's stop: a Check passed, or a turn on it succeeded. No write when nothing was stamped. */
  async function clearProviderStop(id: string): Promise<void> {
    await db.prepare(
      "UPDATE accounts SET provider_stop_at = NULL, provider_stop_reason = NULL WHERE id = ? AND provider_stop_at IS NOT NULL",
    ).run(id);
  }

  /**
   * Stamp a subscription out of usage until its window resets (AFK-1230).
   * `at` is when it reached the limit: kept while a stamp still stands, so
   * a second session meeting the same window moves neither the Inbox line's
   * place nor its push, and new once an old stamp has passed. `reason` is
   * the line it holds with where it isn't a window or credits (AFK-7095): a
   * Kiro seat whose organization locks afk's briefing.
   */
  async function markUsageLimit(id: string, until: string, reason: string | null = null): Promise<void> {
    await db.prepare(
      `UPDATE accounts SET
         usage_limit_at = CASE WHEN usage_limit_until IS NULL OR usage_limit_until <= statement_timestamp()
                               THEN statement_timestamp() ELSE usage_limit_at END,
         usage_limit_until = ?,
         usage_limit_reason = ?
        WHERE id = ?`,
    ).run(until, reason, id);
  }

  /** Lift the stamp: a turn on the account succeeded, or its reset has passed. No write when nothing was stamped. */
  async function clearUsageLimit(id: string): Promise<boolean> {
    return (
      (await db
        .prepare("UPDATE accounts SET usage_limit_at = NULL, usage_limit_until = NULL, usage_limit_reason = NULL WHERE id = ? AND usage_limit_until IS NOT NULL")
        .run(id)).changes > 0
    );
  }

  /**
   * Note that this account's budget for one period was reached in the period
   * starting `periodStart` (AFK-840). True only the first time, which is what
   * makes its push go once per crossing.
   */
  async function markBudgetPushed(accountId: string, period: string, periodStart: string): Promise<boolean> {
    return (
      (await db
        .prepare(
          `INSERT INTO account_budget_pushes (account_id, period, period_start, pushed_at)
           VALUES (?, ?, ?, statement_timestamp())
           ON CONFLICT DO NOTHING`,
        )
        .run(accountId, period, periodStart)).changes > 0
    );
  }

  /**
   * Every client's weight over a Claude account that someone set (AFK-1187,
   * item 25 of AFK-1179's plan). A client with no row weighs 1.
   */
  async function listAccountShares(): Promise<AccountShare[]> {
    const rows = (await db
      .prepare("SELECT account_id, client_id, weight FROM account_shares ORDER BY account_id, client_id")
      .all()) as { account_id: string; client_id: string; weight: number }[];
    return rows.map((r) => ({ accountId: r.account_id, clientId: r.client_id, weight: Number(r.weight) }));
  }

  /** Set a client's weight over an account, a whole number from 0 to 10. */
  async function setAccountShare(accountId: string, clientId: string, weight: number): Promise<void> {
    if (!Number.isInteger(weight) || weight < 0 || weight > 10) throw new Error("a share is a whole number from 0 to 10");
    await db
      .prepare(
        `INSERT INTO account_shares (account_id, client_id, weight) VALUES (?, ?, ?)
         ON CONFLICT (account_id, client_id) DO UPDATE SET weight = excluded.weight`,
      )
      .run(accountId, clientId, weight);
  }

  /**
   * What keeps each account not yet removed in use (AFK-8556), by id: the
   * levels whose pool holds it, by name, All clients first; the open todos
   * pinned to it (AFK-7264), by ref; the clients a share of 1 or more grants
   * it to (AFK-7488); and the sessions spawned on it that have not ended, as
   * the gateway's orders count them (`liveSpawnAccountsByClient`). Only an
   * account something uses has an entry. One statement, whatever the count.
   */
  async function accountUses(): Promise<Map<string, AccountUses>> {
    const rows = (await db
      .prepare(
        `SELECT a.id,
                (SELECT json_agg(CASE WHEN m.product_id IS NOT NULL THEN (SELECT p.name FROM products p WHERE p.id = m.product_id)
                                      WHEN m.client_id IS NOT NULL THEN (SELECT c.name FROM clients c WHERE c.id = m.client_id)
                                      ELSE 'All clients' END
                                 ORDER BY (m.client_id IS NULL AND m.product_id IS NULL) DESC, m.seq)
                   FROM account_pool_members m WHERE m.account_id = a.id) AS pools,
                (SELECT json_agg(t.ref ORDER BY t.created_at) FROM todos t WHERE t.account_id = a.id AND t.state = 'open') AS todos,
                (SELECT json_agg(c.name ORDER BY lower(c.name)) FROM account_shares s JOIN clients c ON c.id = s.client_id
                  WHERE s.account_id = a.id AND s.weight >= 1) AS shares,
                COALESCE(l.n, 0)::int AS sessions
           FROM accounts a
           LEFT JOIN (SELECT spawn_account_id, count(*) AS n FROM sessions
                       WHERE spawn_account_id IS NOT NULL AND status NOT IN ('ended', 'error') GROUP BY spawn_account_id) l
             ON l.spawn_account_id = a.id
          WHERE a.removed_at IS NULL`,
      )
      .all()) as { id: string; pools: Listed; todos: Listed; shares: Listed; sessions: number }[];
    const out = new Map<string, AccountUses>();
    for (const r of rows) {
      const [pools, todos, shares] = [listOf(r.pools), listOf(r.todos), listOf(r.shares)];
      const uses: AccountUses = {
        ...(pools.length ? { pools } : {}),
        ...(todos.length ? { todos } : {}),
        ...(shares.length ? { shares } : {}),
        ...(Number(r.sessions) > 0 ? { sessions: Number(r.sessions) } : {}),
      };
      if (Object.keys(uses).length > 0) out.set(r.id, uses);
    }
    return out;
  }

  /**
   * Stamp an account removed (AFK-8556), only while nothing uses it as
   * `accountUses` reads it, in the same statement, so a pool, pin, share or
   * spawn written since the caller looked keeps it. Its shares at a weight of
   * 0, which grant nothing, go with it. True where this call removed it.
   *
   * A pool's write is a transaction too, so the two run one after the other
   * and a pool never takes a removed account (`setPool` refuses one). A pin,
   * a share or a spawn decided from a read made before the stamp can still
   * land after it; each then names an account every list leaves out and
   * whose credential is gone, so it fails closed: a pinned Do is held as on
   * a pin whose account has gone, and a spawn finds no credential.
   */
  async function markAccountRemoved(id: string, at: string): Promise<boolean> {
    return await db.transaction(async () => {
      const { changes } = await db
        .prepare(
          `UPDATE accounts a SET removed_at = ?
            WHERE a.id = ? AND a.removed_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM account_pool_members m WHERE m.account_id = a.id)
              AND NOT EXISTS (SELECT 1 FROM todos t WHERE t.account_id = a.id AND t.state = 'open')
              AND NOT EXISTS (SELECT 1 FROM account_shares s WHERE s.account_id = a.id AND s.weight >= 1)
              AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.spawn_account_id = a.id AND s.status NOT IN ('ended', 'error'))`,
        )
        .run(at, id);
      if (changes === 0) return false;
      await db.prepare("DELETE FROM account_shares WHERE account_id = ?").run(id);
      return true;
    })();
  }

  return {
    accountUses,
    markAccountRemoved,
    listAccountShares,
    setAccountShare,
    setAccountBudgets,
    setAccountToolsByCommand,
    setAccountResets,
    takeReset,
    markProviderStop,
    clearProviderStop,
    markUsageLimit,
    clearUsageLimit,
    markBudgetPushed,
    setAccountHolder,
    holdUnheldSubscriptions,
    setAccountTokenPath,
    listAccounts,
    getAccount,
    defaultAccount,
    accountOfSessionRecord,
    createAccount,
    setAccountShape,
    reshapeAccount,
    renameAccount,
    markTokenRefused,
    clearTokenRefused,
    markCredentialUnreadable,
    clearCredentialUnreadable,
  };
}

/** A new account's holder: a subscription's is whoever added it, a paid account has none. */
function holderOf(provider: AccountProvider, holder: Actor | null | undefined): Actor | null {
  return providerHasHolder(provider) ? (holder ?? null) : null;
}

export type Accounts = ReturnType<typeof makeAccounts>;
