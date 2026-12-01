import type { PgDb } from "./connection";
import { isPaidProvider, type PoolLevel } from "../domain/clients";

/**
 * Claude account pools (AFK-2754, ADR 0100): each level's own accounts,
 * each with its ceiling. All clients' pool is the row with neither id, a
 * client's names the client, a product's names the product. A level with no
 * rows of its own uses the level above it, which `pool-read.ts` resolves:
 * rows only live here.
 */

/** One member as the store keeps it. */
export interface PoolMemberRow {
  level: PoolLevel;
  accountId: string;
  /** A subscription's ceiling, 1–100; null for none. */
  stopAt: number | null;
  addedAt: string;
  /**
   * The account's newest seven-day reading, raw, and the reset it named, or
   * a Kiro seat's month of credits (`monthly`, AFK-6742), which the pick
   * reads as a week, with its allowance in credits (`limit`, null for a seat
   * with no cap, AFK-7193); null where it never reported one.
   */
  week: { utilization: number; resetsAt: string; monthly?: true; limit?: number | null } | null;
  /**
   * The account's newest five-hour reading, raw, the reset it named and when
   * it was read (AFK-12487); null where it never reported one. Whether it
   * still describes a window running is the reader's to judge at its own
   * time (`fiveHourNow`), since this read is kept until a reading is written.
   */
  fiveHour?: { utilization: number; resetsAt: string; at: string } | null;
}

/** A pool as a write sets it: its accounts, each with its ceiling. */
export interface PoolWrite {
  accountId: string;
  stopAt?: number | null;
}

interface Row {
  client_id: string | null;
  product_id: string | null;
  account_id: string;
  stop_at: number | null;
  added_at: string | Date;
  utilization: number | string | null;
  resets_at: string | Date | null;
  win: string | null;
  credits_limit: number | string | null;
  fh_utilization: number | string | null;
  fh_resets_at: string | Date | null;
  fh_at: string | Date | null;
}

const levelOf = (r: Pick<Row, "client_id" | "product_id">): PoolLevel =>
  r.product_id ? { kind: "product", id: r.product_id } : r.client_id ? { kind: "client", id: r.client_id } : { kind: "all" };

const levelKeys = (level: PoolLevel): [string | null, string | null] =>
  level.kind === "all" ? [null, null] : level.kind === "client" ? [level.id, null] : [null, level.id];

/** A row's five-hour reading (AFK-12487): a reading's columns are all set, so its `at` alone says whether there is one. */
const fiveHourOf = (r: Row): PoolMemberRow["fiveHour"] =>
  r.fh_at === null ? null : { utilization: Number(r.fh_utilization), resetsAt: new Date(r.fh_resets_at!).toISOString(), at: new Date(r.fh_at).toISOString() };

export function makePools(db: PgDb) {
  // Every level's members with each account's newest week and newest five
  // hours, in one statement on the readings' (account, window, at) index,
  // whatever the number of levels, members or clients (AFK-2128's fix).
  const everyMember = db.prepare(`
    SELECT m.client_id, m.product_id, m.account_id, m.stop_at, m.added_at, r.utilization, r.resets_at, r."window" AS win, r.credits_limit,
           f.utilization AS fh_utilization, f.resets_at AS fh_resets_at, f.at AS fh_at
      FROM account_pool_members m
      LEFT JOIN LATERAL (
        -- An account reports a week or a month of credits (AFK-6742), never both: one backward seek
        -- on the index for each window, so the read never grows with the account's history.
        SELECT w.utilization, w.resets_at, w."window", w.credits_limit FROM (VALUES ('seven_day'), ('monthly_credits')) AS k(win)
         CROSS JOIN LATERAL (
           SELECT utilization, resets_at, "window", credits_limit, at FROM limit_readings
            WHERE account_id = m.account_id AND "window" = k.win ORDER BY at DESC LIMIT 1
         ) w
         ORDER BY w.at DESC LIMIT 1
      ) r ON true
      -- The five-hour window (AFK-12487): one more backward seek on the same index.
      LEFT JOIN LATERAL (
        SELECT utilization, resets_at, at FROM limit_readings
         WHERE account_id = m.account_id AND "window" = 'five_hour' ORDER BY at DESC LIMIT 1
      ) f ON true
     ORDER BY m.seq
  `);

  /** Every level's own pool, members in the order they were added. Cached until any of the tables it reads is written. */
  async function listPoolMembers(): Promise<PoolMemberRow[]> {
    return db.cached(["account_pool_members", "limit_readings"], "pools:all", async () =>
      ((await everyMember.all({})) as Row[]).map((r) => ({
        level: levelOf(r),
        accountId: r.account_id,
        stopAt: r.stop_at === null ? null : Number(r.stop_at),
        addedAt: new Date(r.added_at).toISOString(),
        week:
          r.utilization === null || r.resets_at === null
            ? null
            : {
                utilization: Number(r.utilization),
                resetsAt: new Date(r.resets_at).toISOString(),
                ...(r.win === "monthly_credits" ? { monthly: true as const, limit: r.credits_limit === null ? null : Number(r.credits_limit) } : {}),
              },
        fiveHour: fiveHourOf(r),
      })),
    );
  }

  // Every pooled account's readings since a moment, and the one before it (AFK-8265): two seeks on the
  // readings' (account, window, at) index for each account and window, whatever its history. An account
  // in a pool that holds a Kiro seat reaches back 7 days, less the 3 hours `since` already reaches,
  // for the tail the guard reads from the pool's own peak (AFK-10678).
  const weekRowsSince = db.prepare(`
    SELECT m.account_id, r.at, r.resets_at, r.utilization, r."window" AS win, r.credits_used
      FROM (SELECT p.account_id,
                   bool_or(EXISTS (SELECT 1 FROM account_pool_members s JOIN accounts a ON a.id = s.account_id
                                    WHERE a.provider = 'kiro' AND s.client_id IS NOT DISTINCT FROM p.client_id
                                      AND s.product_id IS NOT DISTINCT FROM p.product_id)) AS seated
              FROM account_pool_members p GROUP BY p.account_id) m
      CROSS JOIN LATERAL (SELECT CASE WHEN m.seated THEN ?::timestamptz - interval '165 hours' ELSE ?::timestamptz END AS since) f
      CROSS JOIN (VALUES ('seven_day'), ('monthly_credits')) AS k(win)
      CROSS JOIN LATERAL (
        (SELECT at, resets_at, utilization, "window", credits_used FROM limit_readings
          WHERE account_id = m.account_id AND "window" = k.win AND at <= f.since ORDER BY at DESC LIMIT 1)
        UNION ALL
        (SELECT at, resets_at, utilization, "window", credits_used FROM limit_readings
          WHERE account_id = m.account_id AND "window" = k.win AND at > f.since ORDER BY at)
      ) r
  `);

  /**
   * Each pooled account's readings after `since`, with the latest at or
   * before it, which is the account's level there since a reading is stored
   * only when it changes: what the meter guard reads its rate from
   * (`poolRate`). A subscription's are its weeks, and a Kiro seat's its
   * months of credits (`monthly`, AFK-10678), with its credits used where
   * the reading stored them (`credits`). Where a pool holds a seat, its
   * members' rows reach back 7 days, from which the guard reads its tail
   * (`poolTail`).
   */
  async function listPoolWeekRows(since: string): Promise<{ accountId: string; at: string; resetsAt: string; utilization: number; monthly?: true; credits?: number }[]> {
    return db.cached(["account_pool_members", "limit_readings"], `pools:weeks:${since}`, async () =>
      (
        (await weekRowsSince.all(since, since)) as {
          account_id: string;
          at: string | Date;
          resets_at: string | Date;
          utilization: number | string;
          win: string;
          credits_used: number | string | null;
        }[]
      ).map((r) => ({
        accountId: r.account_id,
        at: new Date(r.at).toISOString(),
        resetsAt: new Date(r.resets_at).toISOString(),
        utilization: Number(r.utilization),
        ...(r.win === "monthly_credits" ? { monthly: true as const, ...(r.credits_used === null ? {} : { credits: Number(r.credits_used) }) } : {}),
      })),
    );
  }

  /**
   * Set a level's own pool, replacing it whole, or give it up (null): the
   * level then uses the one above it. All clients' pool can't be given up or
   * emptied, since whatever belongs to no client runs on it. A ceiling is a
   * whole percentage, 1–100, and only a subscription's; 100 is none. Members
   * already in the pool keep when they were added.
   */
  async function setPool(level: PoolLevel, members: PoolWrite[] | null): Promise<void> {
    if (level.kind === "all" && (!members || members.length === 0)) throw new Error("All clients' pool always holds at least one account");
    if (members && members.length === 0) throw new Error("a pool of its own holds at least one account: choose Same as … to give it up");
    const ids = new Set<string>();
    for (const m of members ?? []) {
      if (ids.has(m.accountId)) throw new Error(`${m.accountId} is in the pool twice`);
      ids.add(m.accountId);
      if (m.stopAt != null && (!Number.isInteger(m.stopAt) || m.stopAt < 1 || m.stopAt > 100)) {
        throw new Error("Stop at is a whole percentage from 1 to 100");
      }
    }
    await db.transaction(async () => {
      for (const m of members ?? []) {
        const row = (await db.prepare("SELECT provider FROM accounts WHERE id = ? AND removed_at IS NULL").get(m.accountId)) as { provider: string } | undefined;
        if (!row) throw new Error(`no account ${m.accountId}`);
        if (m.stopAt != null && m.stopAt < 100 && isPaidProvider(row.provider as never)) {
          throw new Error("a paid account has no ceiling: its budgets stop it");
        }
      }
      const [clientId, productId] = levelKeys(level);
      const where = "COALESCE(client_id, '') = COALESCE(?, '') AND COALESCE(product_id, '') = COALESCE(?, '')";
      const keep = [...ids];
      await db
        .prepare(`DELETE FROM account_pool_members WHERE ${where}${keep.length ? ` AND account_id NOT IN (${keep.map(() => "?").join(", ")})` : ""}`)
        .run(clientId, productId, ...keep);
      for (const m of members ?? []) {
        const stopAt = m.stopAt == null || m.stopAt === 100 ? null : m.stopAt;
        const changed = await db
          .prepare(`UPDATE account_pool_members SET stop_at = ? WHERE ${where} AND account_id = ?`)
          .run(stopAt, clientId, productId, m.accountId);
        if (changed.changes === 0) {
          await db
            .prepare("INSERT INTO account_pool_members (client_id, product_id, account_id, stop_at) VALUES (?, ?, ?, ?)")
            .run(clientId, productId, m.accountId, stopAt);
        }
      }
    })();
  }

  return { listPoolMembers, listPoolWeekRows, setPool };
}

export type Pools = ReturnType<typeof makePools>;
