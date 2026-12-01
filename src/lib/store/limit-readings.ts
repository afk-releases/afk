import { prepareQuietly, type PgDb, prepareScanning } from "./connection";
import {
  accountWindows,
  currentStrideWindow,
  ownWindowRate,
  pointsFor,
  FIVE_HOUR_MS,
  WEEK_MS,
  creditsCapped,
  monthNow,
  monthStart,
  type RateReading,
  type RatedWindow,
  type WindowBounds,
} from "../limit-share";
import {
  BOOK_STRIDE_MS,
  boundsOf,
  ClosedRates,
  priceLines,
  priceWindow,
  rateBook,
  shareRollup,
  windowAt,
  type BookKind,
  type BookWindow,
  type KnownWindow,
  type PricedLine,
  type RateBook,
} from "../spend-pricing";
import type { Accounts } from "./accounts";
import type { AccountProvider } from "../domain/clients";
import type { KiroSeatFacts } from "../domain/kiro-seat";
import { accountResolver, BACKFILL_CHUNK, chunksOf, type Spend, type SpendQuery } from "./spend";
import type { SpendRollup } from "../domain/spend";
import { dayStart } from "../board-calendar";
import { timePart } from "../request-note";

/**
 * The account's own utilisation, and the share rule that turns a ledger
 * dollar into a slice of it (AFK-316, part 2 of AFK-314's plan).
 *
 * `limit_readings` holds what `rate_limit_event` messages already say on
 * every turn — `rate_limit_info.unifiedWindows.{five_hour,seven_day}` — and
 * this module is the only place that reads it. `limit-share.ts` carries the
 * window and rate arithmetic as pure functions over plain data; this module
 * is the DB-touching half: the table, the write, the backfill, and the two
 * reads AFK-317 and AFK-318 call — `limitWindows` and `spendShare` — built
 * by feeding what it reads here to `rollupSpend` (AFK-315) and the pure
 * rule.
 *
 * **Every read is per account** (AFK-429). Each Claude account has its own
 * windows, with their own reset times, and its own $/point rate, priced from
 * its own readings and its own Claude rows. A read that names no account is
 * the default account's, except `spendShare`, which prices each account's
 * rows on that account's rate and adds them together.
 */

/**
 * A subscription's two windows, and a Kiro seat's month of credits
 * (AFK-6742), which afk's server reads from Kiro's GetUsageLimits. An account
 * reports either the first two or the third, never both, so a read that
 * wants an account's long window takes whichever of `seven_day` and
 * `monthly_credits` it has.
 */
export type LimitWindowKind = "five_hour" | "seven_day" | "monthly_credits";

/** A stored reading. */
export interface LimitReading {
  id: number;
  accountId: string;
  at: string;
  window: LimitWindowKind;
  resetsAt: string;
  utilization: number;
  /** A credits window's own figures (AFK-6742), as `LimitReadingEntry` stored them; absent on any other window. */
  credits?: { used: number; limit: number | null; seat?: KiroSeatFacts };
  /**
   * When the window was last read (AFK-2692): the later of this row's `at`
   * and the window's `limit_last_reads` stamp. A repeat of the same reading
   * stores no row, so `at` is when the figure last changed, not when it was
   * last seen.
   */
  readAt: string;
}

/** A window's last-read stamp is written at most this often (AFK-2692). */
export const LAST_READ_EVERY_MS = 60_000;

/**
 * How long the cell gateway's reading of a window speaks for it alone
 * (AFK-6151): a pod's reading of a window the gateway read this recently is
 * dropped.
 */
export const GATEWAY_HOLDS_MS = 3_600_000;

/** What `recordLimitReading` needs. */
export interface LimitReadingEntry {
  /** The account whose session reported it (AFK-429). */
  accountId: string;
  /** When it was read. Defaults to now. */
  at?: string;
  window: LimitWindowKind;
  /** ISO instant — the caller converts the SDK's epoch seconds. */
  resetsAt: string;
  /** A fraction, 0–1, exactly as the SDK reports it — not a percentage. */
  utilization: number;
  /**
   * A credits window's own figures, as Kiro said them (AFK-6742): what the
   * reconciliation sets against the ledger. `limit` is null for a seat with
   * no cap (AFK-7193), whose `utilization` is 0. `seat` is what else Kiro
   * said of the seat (AFK-10905), absent where it said none of it.
   */
  credits?: { used: number; limit: number | null; seat?: KiroSeatFacts };
}

/** A reading a cell gateway took off a model response, at its log line's time (AFK-6151). */
export type GatewayReading = LimitReadingEntry & { at: string };

/** One window, priced. What `limitWindows` answers. */
export interface LimitWindowSummary extends RatedWindow {
  /** The newest reading inside the window, 0–1 — null if none ever arrived. */
  utilization: number | null;
  /** The whole window's ledger total, at API list price. */
  costUsd: number;
}

/** A rollup bucket (AFK-315's `rollupSpend`) plus its slice of the limit. */
export interface SharedRollup extends SpendRollup {
  /**
   * This bucket's points on the limit — the sum, across every window its
   * rows fall in, of `costUsd ÷ that window's rate`. `null` only when not
   * one window touching this bucket's rows has a rate to divide by, which
   * cannot happen once any window on the board ever has (`fillRates`
   * borrows one from wherever it is nearest).
   */
  points: number | null;
  /**
   * True where any of this bucket's rows were priced on a borrowed or
   * missing rate — the plan's `≈`.
   */
  approx: boolean;
}

/**
 * True where the newest stored row of `r`'s account and window says what `r`
 * says — the same `resets_at`, utilisation, credits used and credits limit
 * — so `r` would change nothing (AFK-852). The credits count too (AFK-8161):
 * a Kiro seat with no cap reads utilisation 0 however far its credits move,
 * and a Claude window leaves both null. So does what Kiro said of the seat
 * (AFK-10905), so a change of plan, overage or grant is stored. Only the newest: a reading that comes back to a value
 * the window passed earlier, as every reading after a provider-side reset
 * does, is a change, and is stored.
 */
const SAME_AS_NEWEST = `
  SELECT 1 FROM (
    SELECT l.resets_at, l.utilization, l.credits_used, l.credits_limit, l.kiro_seat FROM limit_readings l
     WHERE l.account_id = r.account_id AND l."window" = r."window"
     ORDER BY l.at DESC LIMIT 1
  ) newest
   WHERE newest.resets_at = r.resets_at AND newest.utilization = r.utilization
     AND newest.credits_used IS NOT DISTINCT FROM r.credits_used
     AND newest.credits_limit IS NOT DISTINCT FROM r.credits_limit
     AND newest.kiro_seat IS NOT DISTINCT FROM r.kiro_seat`;

const stmtsFor = (db: PgDb) => ({
  /**
   * One rate_limit_event's readings, every window it carries, in one
   * statement (AFK-726): it was a round trip per window on every turn.
   *
   * Quiet, but evicting: the read memo (AFK-729) keys `/api/status` on the
   * tables it read, this one among them, so a write here must move its
   * generation or the gauge is served stale. The gauge on `/api/status` is
   * the only thing a browser shows from it: the event rides
   * a turn whose own writes — the turn's spend row, the session's status as
   * it settles — nudge every open page moments later, and that refetch reads
   * the reading this wrote. A NOTIFY of its own would only refetch the same
   * pages twice in a turn.
   */
  insertReadings: prepareQuietly(
    db,
    `INSERT INTO limit_readings (account_id, at, "window", resets_at, utilization, credits_used, credits_limit, kiro_seat)
     SELECT r.account_id, r.at, r."window", r.resets_at, r.utilization, r.credits_used, r.credits_limit, r.kiro_seat
       FROM json_to_recordset(?::json)
         AS r(account_id text, at timestamptz, "window" text, resets_at timestamptz, utilization float8,
              credits_used float8, credits_limit float8, kiro_seat jsonb)
      WHERE NOT EXISTS (${SAME_AS_NEWEST})
     ON CONFLICT DO NOTHING`,
  ),
  /**
   * The reading refresh's own turn's readings (AFK-10638), marked
   * `by_refresh` and stored even where they repeat the newest row, so the
   * marked rows alone are that turn's every reading, which alone may read a
   * reset used (`reset-seen.ts`). Quiet and evicting, as `insertReadings` is.
   */
  insertRefreshReadings: prepareQuietly(
    db,
    `INSERT INTO limit_readings (account_id, at, "window", resets_at, utilization, credits_used, credits_limit, kiro_seat, by_refresh)
     SELECT r.account_id, r.at, r."window", r.resets_at, r.utilization, r.credits_used, r.credits_limit, r.kiro_seat, true
       FROM json_to_recordset(?::json)
         AS r(account_id text, at timestamptz, "window" text, resets_at timestamptz, utilization float8,
              credits_used float8, credits_limit float8, kiro_seat jsonb)
     ON CONFLICT DO NOTHING`,
  ),
  /**
   * The newest two weekly readings the reading refresh's own turn stored
   * (AFK-10638) for each of these accounts, newest first: what reads a reset
   * used.
   */
  refreshWeeks: db.prepare(`
    SELECT l.account_id, l.at, l.resets_at, l.utilization
      FROM json_array_elements_text(@ids::json) AS a(id)
     CROSS JOIN LATERAL (
       SELECT account_id, at, resets_at, utilization FROM limit_readings
        WHERE account_id = a.id AND "window" = 'seven_day' AND by_refresh
        ORDER BY at DESC LIMIT 2
     ) l
     ORDER BY l.account_id, l.at DESC
  `),
  /**
   * When each window was last read, changed or not (AFK-2692). Quiet and
   * evicting, as `insertReadings` is: the gauge on `/api/status` reads it.
   */
  stampLastReads: prepareQuietly(
    db,
    `INSERT INTO limit_last_reads (account_id, "window", at)
     SELECT r.account_id, r."window", r.at
       FROM json_to_recordset(?::json) AS r(account_id text, "window" text, at timestamptz)
     ON CONFLICT (account_id, "window") DO UPDATE SET at = GREATEST(limit_last_reads.at, excluded.at)`,
  ),
  /**
   * The gateway's own read of each window (AFK-6151): the last-read stamp
   * and `gateway_at` both, each the later of the two.
   */
  stampGatewayReads: prepareQuietly(
    db,
    `INSERT INTO limit_last_reads (account_id, "window", at, gateway_at)
     SELECT r.account_id, r."window", r.at, r.at
       FROM json_to_recordset(?::json) AS r(account_id text, "window" text, at timestamptz)
     ON CONFLICT (account_id, "window") DO UPDATE
       SET at = GREATEST(limit_last_reads.at, excluded.at),
           gateway_at = GREATEST(limit_last_reads.gateway_at, excluded.gateway_at)`,
  ),
  /** The windows of these accounts the gateway read since `since` (AFK-6151). */
  gatewayHeld: db.prepare(`
    SELECT account_id, "window" FROM limit_last_reads
     WHERE gateway_at > @since::timestamptz
       AND account_id = ANY(ARRAY(SELECT json_array_elements_text(@ids::json)))
  `),
  /** Every window of a kind these accounts reported, every account's at once (AFK-2126). */
  observedOf: db.prepare(`
    SELECT DISTINCT account_id, resets_at FROM limit_readings
     WHERE "window" = @window AND account_id = ANY(ARRAY(SELECT json_array_elements_text(@ids::json)))
     ORDER BY account_id, resets_at
  `),
  /**
   * The readings of several windows of one kind at once (AFK-722), a week's
   * or five hours' (AFK-12487), every account's in one statement
   * (AFK-2126), each window's own: a reading counts towards the window it
   * names only while inside its bounds, which the caller checks.
   */
  readingsOfWindows: db.prepare(`
    SELECT l.account_id, l.resets_at, l.at, l.utilization
      FROM json_to_recordset(@windows::json) AS m(a text, r timestamptz, s timestamptz)
      JOIN limit_readings l ON l.account_id = m.a AND l."window" = @kind AND l.resets_at = m.r AND l.at >= m.s
     ORDER BY l.account_id, l.resets_at, l.at
  `),
  /** The newest reading of both kinds for each of these accounts, in one statement (AFK-2126). */
  latestOf: db.prepare(`
    SELECT l.id, l.account_id, l.at, l."window", l.resets_at, l.utilization, l.credits_used, l.credits_limit, l.kiro_seat,
           GREATEST(l.at, (SELECT lr.at FROM limit_last_reads lr
                            WHERE lr.account_id = l.account_id AND lr."window" = l."window")) AS read_at
      FROM json_array_elements_text(@ids::json) AS a(id)
     CROSS JOIN (VALUES ('five_hour'), ('seven_day'), ('monthly_credits')) AS w(win)
     CROSS JOIN LATERAL (
       SELECT id, account_id, at, "window", resets_at, utilization, credits_used, credits_limit, kiro_seat FROM limit_readings
        WHERE account_id = a.id AND "window" = w.win ORDER BY at DESC LIMIT 1
     ) l
  `),
  accountsRead: db.prepare(`SELECT DISTINCT account_id FROM limit_readings`),
  /**
   * A credits window's first reading and its newest (AFK-6742), with their
   * credits: what the reconciliation sets the ledger against. Beside them,
   * the reset of the newest window read before this one (AFK-8169).
   */
  creditsEnds: db.prepare(`
    SELECT f.at AS first_at, f.credits_used AS first_used, n.at AS newest_at, n.credits_used AS newest_used,
           (SELECT max(resets_at) FROM limit_readings
             WHERE account_id = @account AND "window" = 'monthly_credits' AND resets_at < @resets::timestamptz
               AND credits_used IS NOT NULL) AS previous_reset
      FROM (SELECT at, credits_used FROM limit_readings
             WHERE account_id = @account AND "window" = 'monthly_credits' AND resets_at = @resets::timestamptz
               AND credits_used IS NOT NULL ORDER BY at ASC LIMIT 1) f,
           (SELECT at, credits_used FROM limit_readings
             WHERE account_id = @account AND "window" = 'monthly_credits' AND resets_at = @resets::timestamptz
               AND credits_used IS NOT NULL ORDER BY at DESC LIMIT 1) n
  `),
  /** Every window's last-read stamp: two rows an account at most. */
  lastReads: db.prepare(`SELECT account_id, "window", at FROM limit_last_reads`),
});

/** One millisecond after `iso` — how a `to` bound is made inclusive of it. */
function afterIso(iso: string): string {
  return new Date(Date.parse(iso) + 1).toISOString();
}

const maxIso = (a: string, b: string) => (a > b ? a : b);

/** What `sharedLedger` answers: the rows priced, and each priced account's week now running. */
export interface SharedLedger {
  lines: PricedLine[];
  /** For each account with a seven-day reading, the window holding `now`. */
  weeks: ({ accountId: string } & WindowBounds)[];
}

export function makeLimitReadings(db: PgDb, spend: Spend, accounts: Accounts, closed = new ClosedRates()) {
  const stmts = stmtsFor(db);
  const orDefault = async (accountId: string | undefined) =>
    accountId ?? (await accounts.defaultAccount()).id;
  // Each window's last-read stamp as last written, by `account|window`, so a
  // stream of readings writes it at most once a minute (AFK-2692).
  const lastStamped = new Map<string, number>();
  // The same for the gateway's own stamp (AFK-6151).
  const gatewayStamped = new Map<string, number>();

  /**
   * Store one reading — live, from `pump()`'s `rate_limit_event` branch, or
   * from the backfill.
   *
   * Written only when it differs from the newest stored reading of its
   * account and window, in `resets_at` or utilisation (AFK-852), so a repeat
   * of the same reading — most of the ~3,300 stored events, since a reading
   * rides every turn whether or not the account moved — writes nothing. A
   * reading that comes back to a value the window passed earlier is stored:
   * after a provider-side reset that keeps the window's `resets_at`, every
   * reading does, and the gauge and the sweep's stop read the newest row.
   * `UNIQUE(account_id, window, at, resets_at, utilization)` keeps the
   * backfill, which stamps the same `at` from the log, from storing it twice.
   */
  async function recordLimitReading(entry: LimitReadingEntry): Promise<void> {
    await recordLimitReadings([entry]);
  }

  /**
   * Store several readings at once — the windows one rate_limit_event
   * carries — in one statement, each kept or dropped exactly as
   * `recordLimitReading` keeps or drops one.
   */
  async function recordLimitReadings(entries: LimitReadingEntry[], from: { pod?: boolean; refresh?: boolean } = {}): Promise<void> {
    if (from.pod) entries = await notGatewayHeld(entries);
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    // The reading refresh's own turn's are marked, and kept whole (AFK-10638).
    await (from.refresh ? stmts.insertRefreshReadings : stmts.insertReadings).run(
      JSON.stringify(
        entries.map((entry) => ({
          account_id: entry.accountId,
          at: entry.at ?? now,
          window: entry.window,
          resets_at: entry.resetsAt,
          utilization: entry.utilization,
          credits_used: entry.credits?.used ?? null,
          credits_limit: entry.credits?.limit ?? null,
          kiro_seat: entry.credits?.seat ?? null,
        })),
      ),
    );
    for (const entry of entries) {
      if (entry.window !== "monthly_credits") closed.readingFor(entry.accountId, entry.resetsAt, entry.window);
    }
    await stampLastReads(entries.map((e) => ({ accountId: e.accountId, window: e.window, at: e.at ?? now })));
  }

  /**
   * A pod's readings less those of a window the cell gateway read in the
   * last `GATEWAY_HOLDS_MS` (AFK-6151). The pod's own code holds the
   * runner's token, so it could post a low reading, or a reset already past,
   * which reads as an empty week; the gateway reads the same figure off the
   * model's response, outside the pod. A window no gateway reads, as a Mac's
   * sessions' or a cell's whose agent predates the meter's headers, keeps
   * its pod's readings.
   */
  async function notGatewayHeld(entries: LimitReadingEntry[]): Promise<LimitReadingEntry[]> {
    if (entries.length === 0) return entries;
    const ids = [...new Set(entries.map((e) => e.accountId))];
    const since = new Date(Date.now() - GATEWAY_HOLDS_MS).toISOString();
    const held = new Set(
      ((await stmts.gatewayHeld.all({ since, ids: JSON.stringify(ids) })) as { account_id: string; window: string }[]).map(
        (r) => `${r.account_id}|${r.window}`,
      ),
    );
    return entries.filter((e) => !held.has(`${e.accountId}|${e.window}`));
  }

  /** The newest two weekly readings the reading refresh's own turn stored for each of these accounts, newest first (AFK-10638). */
  async function refreshWeekReadings(accountIds: string[]): Promise<Map<string, { at: string; resetsAt: string; utilization: number }[]>> {
    const out = new Map<string, { at: string; resetsAt: string; utilization: number }[]>();
    if (accountIds.length === 0) return out;
    const rows = (await stmts.refreshWeeks.all({ ids: JSON.stringify(accountIds) })) as { account_id: string; at: string | Date; resets_at: string | Date; utilization: number }[];
    for (const r of rows) {
      const list = out.get(r.account_id) ?? [];
      list.push({ at: new Date(r.at).toISOString(), resetsAt: new Date(r.resets_at).toISOString(), utilization: Number(r.utilization) });
      out.set(r.account_id, list);
    }
    return out;
  }

  /**
   * Store the readings a cell gateway took off model responses' headers
   * (AFK-6151), as `recordLimitReadings` stores any, and stamp each window
   * as the gateway's, which holds it against its pods' own readings for
   * `GATEWAY_HOLDS_MS`. A batch carries one per metered request, most the
   * same as the one before, so only each window's changes in time order are
   * sent on, and the stamp is written at most once a minute per window.
   */
  async function recordGatewayLimitReadings(entries: GatewayReading[]): Promise<void> {
    if (entries.length === 0) return;
    const sorted = [...entries].sort((a, b) => a.at.localeCompare(b.at));
    const last = new Map<string, GatewayReading>();
    const changes: LimitReadingEntry[] = [];
    for (const e of sorted) {
      const key = `${e.accountId}|${e.window}`;
      const before = last.get(key);
      if (!before || before.resetsAt !== e.resetsAt || before.utilization !== e.utilization) changes.push(e);
      last.set(key, e);
    }
    await recordLimitReadings(changes);
    const due: { account_id: string; window: LimitWindowKind; at: string }[] = [];
    for (const [key, e] of last) {
      const atMs = Date.parse(e.at);
      const stamped = gatewayStamped.get(key);
      if (stamped !== undefined && atMs - stamped < LAST_READ_EVERY_MS) continue;
      gatewayStamped.set(key, Math.max(stamped ?? atMs, atMs));
      due.push({ account_id: e.accountId, window: e.window, at: e.at });
    }
    if (due.length > 0) await stmts.stampGatewayReads.run(JSON.stringify(due));
  }

  /**
   * Stamp when each window was last read, whether or not its reading
   * changed (AFK-2692): a repeat stores no `limit_readings` row, so without
   * this a steady figure read a minute ago would show the age of its last
   * change. At most once a minute per account and window, held here between
   * writes, so a stream of identical events adds no write per event. A
   * changed reading's own row carries its time anyway, so a stamp skipped
   * here never makes a meter read older than it is by more than a minute.
   */
  async function stampLastReads(reads: { accountId: string; window: LimitWindowKind; at: string }[]): Promise<void> {
    // One stamp per window, its latest: an upsert can't touch a row twice.
    const due = new Map<string, { accountId: string; window: LimitWindowKind; at: string }>();
    for (const r of reads) {
      const key = `${r.accountId}|${r.window}`;
      const atMs = Date.parse(r.at);
      const last = lastStamped.get(key);
      if (last !== undefined && atMs - last < LAST_READ_EVERY_MS) continue;
      lastStamped.set(key, Math.max(last ?? atMs, atMs));
      const kept = due.get(key);
      if (!kept || Date.parse(kept.at) < atMs) due.set(key, r);
    }
    if (due.size === 0) return;
    await stmts.stampLastReads.run(
      JSON.stringify([...due.values()].map((r) => ({ account_id: r.accountId, window: r.window, at: r.at }))),
    );
  }

  /** Each account's windows of a kind, oldest first, in one statement; an account with none maps to `[]`. */
  async function observedOf(ids: string[], window: LimitWindowKind): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>(ids.map((id) => [id, []]));
    if (ids.length === 0) return out;
    const rows = (await stmts.observedOf.all({ window, ids: JSON.stringify(ids) })) as { account_id: string; resets_at: string }[];
    for (const r of rows) out.get(r.account_id)?.push(r.resets_at);
    return out;
  }

  /** Each account's newest reading of both kinds, in one statement, keyed `account|window`. */
  async function latestOf(ids: string[]): Promise<Map<string, LimitReading>> {
    const out = new Map<string, LimitReading>();
    if (ids.length === 0) return out;
    const rows = (await stmts.latestOf.all({ ids: JSON.stringify(ids) })) as {
      id: number;
      account_id: string;
      at: string;
      window: LimitWindowKind;
      resets_at: string;
      utilization: number;
      credits_used: number | null;
      credits_limit: number | null;
      kiro_seat: KiroSeatFacts | string | null;
      read_at: string | Date;
    }[];
    for (const row of rows) {
      out.set(`${row.account_id}|${row.window}`, {
        id: row.id,
        accountId: row.account_id,
        at: row.at,
        window: row.window,
        resetsAt: row.resets_at,
        utilization: row.utilization,
        ...(row.credits_used !== null
          ? {
              credits: {
                used: Number(row.credits_used),
                limit: row.credits_limit === null ? null : Number(row.credits_limit),
                ...(row.kiro_seat !== null ? { seat: typeof row.kiro_seat === "string" ? (JSON.parse(row.kiro_seat) as KiroSeatFacts) : row.kiro_seat } : {}),
              },
            }
          : {}),
        readAt: new Date(row.read_at).toISOString(),
      });
    }
    return out;
  }

  /**
   * Each of these accounts' newest reading of one kind, every account's in
   * one statement: Overview's minute reads each Kiro seat's month of credits
   * from it (AFK-5269). An account that never reported one is absent.
   */
  async function latestReadingsOf(window: LimitWindowKind, ids: string[]): Promise<Map<string, LimitReading>> {
    const latest = await latestOf(ids);
    return new Map(ids.flatMap((id) => {
      const r = latest.get(`${id}|${window}`);
      return r ? [[id, r] as const] : [];
    }));
  }

  /** An account's newest reading of a kind (the default account's when none is named), or null. */
  async function latestReading(window: LimitWindowKind, accountId?: string): Promise<LimitReading | null> {
    const id = await orDefault(accountId);
    return (await latestOf([id])).get(`${id}|${window}`) ?? null;
  }

  /**
   * When each account's windows were last read (AFK-2692's stamp), by
   * account: what AFK-2755's sweep keys its fresh readings on. A window
   * never stamped is absent.
   */
  async function lastReads(): Promise<Map<string, Partial<Record<LimitWindowKind, string>>>> {
    const out = new Map<string, Partial<Record<LimitWindowKind, string>>>();
    for (const r of (await stmts.lastReads.all()) as { account_id: string; window: LimitWindowKind; at: string | Date }[]) {
      out.set(r.account_id, { ...out.get(r.account_id), [r.window]: new Date(r.at).toISOString() });
    }
    return out;
  }

  /** Every account that has ever reported a reading, the default first, then by name. */
  /**
   * A credits window's first reading and its newest, each with the credits
   * Kiro said were used (AFK-6742), and `previousReset`, the reset of the
   * newest window of the account's read before this one (AFK-8169); null
   * where the window has none.
   */
  async function creditsEnds(
    accountId: string,
    resetsAt: string,
  ): Promise<{ first: { at: string; used: number }; newest: { at: string; used: number }; previousReset: string | null } | null> {
    const r = (await stmts.creditsEnds.get({ account: accountId, resets: resetsAt })) as
      | { first_at: string | Date; first_used: number | string; newest_at: string | Date; newest_used: number | string; previous_reset: string | Date | null }
      | undefined;
    if (!r) return null;
    return {
      first: { at: new Date(r.first_at).toISOString(), used: Number(r.first_used) },
      newest: { at: new Date(r.newest_at).toISOString(), used: Number(r.newest_used) },
      previousReset: r.previous_reset === null ? null : new Date(r.previous_reset).toISOString(),
    };
  }

  /** The accounts that have reported a window: a removed one (AFK-8556) only where `removed` asks, as Spend does. */
  async function accountsWithReadings(opts: { removed?: boolean } = {}) {
    // The two at once (AFK-3558): neither needs the other's answer.
    const [rows, all] = await Promise.all([stmts.accountsRead.all() as Promise<{ account_id: string }[]>, accounts.listAccounts(opts)]);
    const read = new Set(rows.map((r) => r.account_id));
    return all.filter((a) => read.has(a.id));
  }

  /**
   * Each account's rate book (AFK-722): every seven-day window it ever
   * reported, each priced off its own readings, gaps filled from the
   * nearest. Its rate is Δ$ of the account's own Claude rows across a
   * window's readings ÷ the utilisation it rose by (`ownWindowRate`, AFK-312's
   * correction).
   *
   * **A closed window is read once.** Its readings and its rows are
   * settled, so `closed` keeps what it came to. **Every account is read at
   * once** (AFK-2126): the books cost one statement for the windows
   * reported, plus, for the windows now running and anything not yet kept,
   * one for their readings and one for the dollars between them — however
   * many accounts, and however many weeks each has run.
   */
  async function rateBooksFor(ids: string[], kind: BookKind = "seven_day"): Promise<Map<string, RateBook>> {
    return await booksOf(await observedOf(ids, kind), kind);
  }

  /**
   * The books of the accounts `observed` names, from the windows each
   * reported: weeks, or five hours where `kind` says so (AFK-12487), priced
   * by the same share rule.
   */
  async function booksOf(observed: Map<string, string[]>, kind: BookKind = "seven_day"): Promise<Map<string, RateBook>> {
    const known = new Map<string, KnownWindow[]>();
    const missing: { accountId: string; bounds: WindowBounds }[] = [];
    for (const [accountId, resets] of observed) {
      known.set(accountId, []);
      for (const resetsAt of resets) {
        const kept = closed.get(accountId, resetsAt, kind);
        if (kept) known.get(accountId)!.push(kept);
        else missing.push({ accountId, bounds: boundsOf(resetsAt, kind) });
      }
    }
    if (missing.length > 0) {
      const rows = (await stmts.readingsOfWindows.all({
        kind,
        windows: JSON.stringify(missing.map((m) => ({ a: m.accountId, r: m.bounds.resetsAt, s: m.bounds.startsAt }))),
      })) as { account_id: string; resets_at: string; at: string; utilization: number }[];
      const readings = new Map<string, RateReading[]>();
      for (const r of rows) {
        const resetsMs = Date.parse(r.resets_at);
        const atMs = Date.parse(r.at);
        if (atMs < resetsMs - BOOK_STRIDE_MS[kind] || atMs >= resetsMs) continue;
        const key = `${r.account_id}|${resetsMs}`;
        const list = readings.get(key) ?? [];
        list.push({ at: r.at, utilization: r.utilization });
        readings.set(key, list);
      }
      const of = (m: (typeof missing)[number]) => readings.get(`${m.accountId}|${Date.parse(m.bounds.resetsAt)}`) ?? [];
      // Only each account's own rows (AFK-429): the readings move with what
      // the CLI spent on that account.
      const spanned = missing.filter((m) => of(m).length >= 2);
      const totals = await spend.accountSpendCosts(
        spanned.map((m) => ({ from: of(m)[0].at, to: afterIso(of(m)[of(m).length - 1].at), accountId: m.accountId })),
      );
      const spent = new Map(spanned.map((m, i) => [m, totals[i]]));
      for (const m of missing) {
        const list = of(m);
        const w: KnownWindow = {
          ...m.bounds,
          own: ownWindowRate(list, spent.get(m) ?? 0),
          utilization: list.length ? list[list.length - 1].utilization : null,
        };
        known.get(m.accountId)!.push(w);
        closed.keep(m.accountId, w, Date.now(), kind);
      }
    }
    return new Map([...observed].map(([accountId, resets]) => [accountId, rateBook(accountId, resets, known.get(accountId)!, kind)]));
  }

  /**
   * Each account's seven-day windows as it reported them, oldest first, in
   * one statement: what the Spend screen bounds its stepper by, with no
   * dollars, and builds its one book from (`rateBooksOf`, AFK-3558).
   */
  async function reportedWeeks(ids: string[]): Promise<Map<string, string[]>> {
    return await observedOf(ids, "seven_day");
  }

  /**
   * The books of the accounts `observed` names, from `reportedWeeks`' answer
   * (AFK-3558): built once a look, so a reader that bounds its windows and
   * prices its lines builds no second book.
   */
  async function rateBooksOf(observed: Map<string, string[]>): Promise<Map<string, RateBook>> {
    return await booksOf(observed);
  }

  /**
   * Every seven-day window, priced, whose interval touches `[from, to)`.
   * Both default to `now` — the current window alone — which is what the
   * gauge asks for; AFK-317's week stepper and AFK-318's todo range pass
   * their own.
   *
   * A window's `costUsd` is its whole ledger total, every window's in one
   * statement; its rate is the book's (`rateBookFor`), priced off the
   * narrower span its readings actually watched. **Rates are filled from
   * every window this account ever read**, not only the ones `[from, to)`
   * touches: a window with no rate of its own borrows the nearest's.
   */
  async function limitWindows(
    query: { from?: string; to?: string; accountId?: string } = {},
  ): Promise<LimitWindowSummary[]> {
    const accountId = await orDefault(query.accountId);
    const to = query.to ?? new Date().toISOString();
    const from = query.from ?? to;
    const book = (await rateBooksFor([accountId])).get(accountId)!;
    const bounds = accountWindows(from, afterIso(to), book.observed);
    const totals = await spend.spendTotals(
      bounds.map((b) => ({ from: b.startsAt, to: b.resetsAt })),
      { accountId },
    );
    return bounds.map((b, i) => {
      const { utilization, ...rated } = priceWindow(book, b);
      return { ...rated, utilization, costUsd: totals[i].costUsd };
    });
  }

  /**
   * Each account's five-hour window holding `at`, priced off its book of
   * five-hour windows by the share rule a week is priced by (AFK-12487):
   * its own rate, or the nearest known window's; null for an account that
   * never reported five hours. Every account's at once, in the statements
   * the books take, with no ledger total, since only the rate is asked.
   */
  async function fiveHourWindowsAt(ids: string[], at: string): Promise<Map<string, BookWindow | null>> {
    const books = await rateBooksFor(ids, "five_hour");
    return new Map(ids.map((id) => [id, windowAt(books.get(id)!, at)]));
  }

  /**
   * Every row `query` asks about, each on the window it fell in and that
   * window's rate (AFK-722) — the one read every share of one range is
   * added up from, so the Spend screen's cuts and a pane's lifetime figure
   * each cost one ledger read. Named, one account; unnamed, every account,
   * each row on its own account's book (AFK-429), which is how a todo whose
   * client moved accounts halfway through is priced honestly on both.
   */
  async function sharedLedger(
    query: Omit<SpendQuery, "by"> = {},
    now = new Date().toISOString(),
  ): Promise<SharedLedger> {
    // The lines first (AFK-2126): work with nothing spent reads no book at all.
    const raw = await spend.spendLines(query);
    if (raw.length === 0) return { lines: [], weeks: [] };
    const ids = query.accountId
      ? [query.accountId]
      : (await accounts.listAccounts({ removed: true })).map((a) => a.id);
    // Every account's weeks, as `spendFigureFrom` asks whether any is
    // running; books only for the accounts the lines name, since a line is
    // priced on its own account's book alone.
    const observed = await observedOf(ids, "seven_day");
    const named = new Set(raw.map((l) => l.accountId));
    const books = await booksOf(new Map([...observed].filter(([id]) => named.has(id))));
    const lines = priceLines(raw, books);
    const weeks = [...observed].flatMap(([accountId, resets]) => {
      const w = currentStrideWindow(now, resets, WEEK_MS);
      return w ? [{ accountId, ...w }] : [];
    });
    return { lines, weeks };
  }

  /**
   * `rollupSpend`'s own buckets for `query`, each carrying its points on
   * the limit — the seam AFK-317 and AFK-318 read every percentage off.
   *
   * Each row is priced at the rate of the window it fell in, and a bucket's
   * points are the sum over its windows of that window's dollars ÷ its rate
   * (`shareRollup`) — so a todo whose sessions crossed a window boundary is
   * priced honestly on each side of it, not on today's rate.
   *
   * `from`/`to` default to just the current window, like `limitWindows` —
   * pass an explicit range for anything wider. Time before the account's
   * first reading (2026-08-27 to 2026-09-06) falls in no known window and
   * is priced on the nearest one there is, `approx` throughout.
   */
  async function spendShare(query: SpendQuery = {}): Promise<SharedRollup[]> {
    const to = query.to ?? new Date().toISOString();
    const from = query.from ?? to;
    const { by, ...rest } = query;
    return shareRollup((await sharedLedger({ ...rest, from, to })).lines, by ?? []);
  }

  /**
   * One meter's reading for the gauge — see `LimitGaugeWindow` — from the
   * account's newest reading of it, or null with none; `observed` names the
   * windows of its kind the account reported, where it has rolled.
   */
  function gaugeWindow(
    latest: LimitReading | undefined,
    window: LimitWindowKind,
    now: string,
    observed: string[],
  ): LimitGaugeWindow | null {
    if (!latest) return null;
    if (Date.parse(latest.resetsAt) > Date.parse(now)) {
      return { utilization: latest.utilization, resetsAt: latest.resetsAt, stale: false, readAt: latest.readAt };
    }
    // The newest reading names a window that has already reset — nothing
    // has run since, so afk knows the week rolled without being told. Roll
    // forward to the window actually current and mark it: the reading is a
    // guess about a window nothing has watched at all.
    const strideMs = window === "five_hour" ? FIVE_HOUR_MS : WEEK_MS;
    const rolled = currentStrideWindow(now, observed, strideMs);
    return rolled ? { utilization: null, resetsAt: rolled.resetsAt, stale: true, readAt: latest.readAt } : null;
  }

  /**
   * A credits window's meter (AFK-6742): its newest reading while the month
   * it names runs, and once that month has reset, the month now running,
   * unread, as a week that rolled is.
   */
  function creditsGauge(latest: LimitReading, now: string): LimitGaugeWindow {
    const nowMs = Date.parse(now);
    // A seat with no cap (AFK-7193, `creditsCapped`) says its credits used in place of a share; a rolled month has none read yet.
    const noCap = latest.credits && !creditsCapped(latest.credits.limit);
    if (Date.parse(latest.resetsAt) > nowMs) {
      return {
        utilization: latest.utilization,
        resetsAt: latest.resetsAt,
        startsAt: monthStart(latest.resetsAt),
        stale: false,
        readAt: latest.readAt,
        ...(noCap ? { uncapped: { used: latest.credits!.used } } : {}),
        ...(latest.credits?.seat ? { seat: latest.credits.seat } : {}),
      };
    }
    const month = monthNow(latest.resetsAt, nowMs);
    return { utilization: null, resetsAt: month.resetsAt, startsAt: month.startsAt, stale: true, readAt: latest.readAt, ...(noCap ? { uncapped: { used: null } } : {}) };
  }

  /**
   * One account's gauge (the default's when none is named): both meters, and
   * today's and this week's dollars with their share of the week.
   */
  async function limitGaugeStatus(
    now = new Date().toISOString(),
    accountId?: string,
  ): Promise<LimitGaugeStatus> {
    const id = await orDefault(accountId);
    return (await gaugesOf([id], now)).get(id)!;
  }

  /**
   * These accounts' gauges, every account's in the same statements
   * (AFK-2126): the books, the newest readings, the five-hour windows of
   * any account whose reading has rolled, and every week's and day's
   * dollars, each one statement however many accounts.
   */
  async function gaugesOf(ids: string[], now: string): Promise<Map<string, LimitGaugeStatus>> {
    // Each a part of a status look's (AFK-11001), the week's dollars apart.
    const [books, latest] = await Promise.all([timePart("books", () => rateBooksFor(ids)), timePart("latest", () => latestOf(ids))]);
    const rolled = ids.filter((id) => {
      const r = latest.get(`${id}|five_hour`);
      return r && Date.parse(r.resetsAt) <= Date.parse(now);
    });
    const fiveHours = await timePart("five hours", () => observedOf(rolled, "five_hour"));
    const current = new Map(ids.map((id) => [id, accountWindows(now, afterIso(now), books.get(id)!.observed)[0] ?? null]));
    const running = ids.filter((id) => current.get(id));
    // Each account's own rows only: another account's never moved its window.
    const totals = await timePart("spend", () => spend.accountSpendCosts(
      running.flatMap((id) => {
        const w = current.get(id)!;
        return [
          { from: w.startsAt, to: w.resetsAt, accountId: id },
          { from: maxIso(dayStart(new Date(now)).toISOString(), w.startsAt), to: now, accountId: id },
        ];
      }),
    ));
    const out = new Map<string, LimitGaugeStatus>();
    for (const id of ids) {
      // A Kiro seat's month of credits is its one window (AFK-6742), drawn
      // where a subscription's week is. Its dollars are the ledger's own, at
      // its price per credit, so there is no rate to price a share on.
      const credits = latest.get(`${id}|monthly_credits`);
      if (credits) {
        out.set(id, { week: creditsGauge(credits, now), fiveHour: null, todayUsd: 0, todayPoints: null, weekUsd: 0, weekPoints: null, rateApprox: false });
        continue;
      }
      const book = books.get(id)!;
      const week = gaugeWindow(latest.get(`${id}|seven_day`), "seven_day", now, book.observed);
      const fiveHour = gaugeWindow(latest.get(`${id}|five_hour`), "five_hour", now, fiveHours.get(id) ?? []);
      const w = current.get(id);
      if (!w) {
        out.set(id, { week, fiveHour, todayUsd: 0, todayPoints: null, weekUsd: 0, weekPoints: null, rateApprox: true });
        continue;
      }
      const rated = priceWindow(book, w);
      const at = running.indexOf(id) * 2;
      const weekUsd = totals[at];
      const todayUsd = totals[at + 1];
      out.set(id, {
        week,
        fiveHour,
        todayUsd,
        todayPoints: pointsFor(todayUsd, rated.usdPerPoint),
        weekUsd,
        weekPoints: pointsFor(weekUsd, rated.usdPerPoint),
        // The weekly meter itself is the account's own reading and needs no
        // ≈ — only the $-derived figures (today's and this week's share) are
        // ever an estimate of afk's own making, so this is the one flag both
        // read: true when the current window's rate had to be borrowed, or
        // there is none at all.
        rateApprox: rated.rateSource !== "read",
      });
    }
    return out;
  }

  // Each subscription's newest weekly reading, on the readings' (account,
  // window, at) index: one statement whatever the number of accounts.
  const latestWeeksStmt = db.prepare(`
    SELECT a.id AS "accountId", r.utilization, r.resets_at AS "resetsAt"
    FROM accounts a
    CROSS JOIN LATERAL (
      SELECT utilization, resets_at FROM limit_readings
      WHERE account_id = a.id AND "window" = 'seven_day' ORDER BY at DESC LIMIT 1
    ) r
    WHERE a.provider = 'subscription'
  `);

  /**
   * Each subscription's newest weekly reading, as a percentage (AFK-1946):
   * what the meter guard reads. An account that has never reported one is
   * absent; one whose reading names a week already reset is the caller's to
   * leave out.
   */
  async function latestWeekReadings(): Promise<{ accountId: string; percent: number; resetsAt: string }[]> {
    const rows = (await latestWeeksStmt.all({})) as { accountId: string; utilization: number | string; resetsAt: string | Date }[];
    return rows.map((r) => ({ accountId: r.accountId, percent: Number(r.utilization) * 100, resetsAt: new Date(r.resetsAt).toISOString() }));
  }

  /**
   * Every gauge the status bar shows (AFK-429): one for each account that
   * has ever reported a reading, the default first. An account with no
   * readings gets no meter, just as no meter showed before the first reading.
   */
  async function limitGaugeStatuses(now = new Date().toISOString()): Promise<AccountGaugeStatus[]> {
    const read = await accountsWithReadings();
    const gauges = await gaugesOf(read.map((a) => a.id), now);
    return read.map((a) => ({ accountId: a.id, accountName: a.name, provider: a.provider, isDefault: a.isDefault, ...gauges.get(a.id)! }));
  }

  /**
   * Each account's seven-day windows whose interval touches `[from, to]`,
   * oldest first, from the windows it reported: every account's in one
   * statement (AFK-2126), as Overview's minute cuts its spend.
   */
  async function limitWindowBounds(query: { from: string; to: string; accountIds: string[] }): Promise<Map<string, WindowBounds[]>> {
    const observed = await observedOf(query.accountIds, "seven_day");
    return new Map([...observed].map(([id, resets]) => [id, accountWindows(query.from, afterIso(query.to), resets)]));
  }

  return {
    recordLimitReading,
    recordLimitReadings,
    recordGatewayLimitReadings,
    refreshWeekReadings,
    latestReading,
    latestReadingsOf,
    lastReads,
    limitWindows,
    fiveHourWindowsAt,
    limitWindowBounds,
    reportedWeeks,
    rateBooksOf,
    sharedLedger,
    spendShare,
    limitGaugeStatus,
    limitGaugeStatuses,
    accountsWithReadings,
    creditsEnds,
    latestWeekReadings,
    backfillLimitReadings: async () => {
      const n = await backfillLimitReadings(db);
      closed.forgetAll();
      return n;
    },
  };
}

/** What the gauge shows for one meter. */
export interface LimitGaugeWindow {
  /** 0–1, or null when `stale` (no reading has arrived since the window reset). */
  utilization: number | null;
  resetsAt: string;
  /** Where the window names its own start: a Kiro seat's month of credits (AFK-6742). A week's is its reset less a week. */
  startsAt?: string;
  /** True when this is the rolled-forward window rather than a live reading. */
  stale: boolean;
  /**
   * When this window was last read, changed or not (AFK-2692): what a meter
   * says its age from. Before a rolled window's reset, where `stale`.
   */
  readAt: string;
  /**
   * A Kiro seat with no cap (AFK-7193): its credits used this month, null
   * where `stale`, shown in place of a share. Its `utilization` is 0.
   */
  uncapped?: { used: number | null };
  /** What else Kiro said of a Kiro seat in the newest reading (AFK-10905), while its month runs; absent where `stale`. */
  seat?: KiroSeatFacts;
}

/** What `/api/status` carries for the gauge. */
export interface LimitGaugeStatus {
  week: LimitGaugeWindow | null;
  fiveHour: LimitGaugeWindow | null;
  /** This account's rows only. */
  todayUsd: number;
  /** Today's $ on the week's rate — null with no usable rate at all. */
  todayPoints: number | null;
  /** This account's rows only. */
  weekUsd: number;
  weekPoints: number | null;
  /** True when `todayPoints`/`weekPoints` were priced on a borrowed or missing rate. */
  rateApprox: boolean;
}

/** One account's gauge, named: what the status bar draws a meter from. */
export interface AccountGaugeStatus extends LimitGaugeStatus {
  accountId: string;
  accountName: string;
  /** Its provider: a Kiro seat's one window is its month of credits (AFK-6742). */
  provider: AccountProvider;
  isDefault: boolean;
}

/** One `rate_limit_event` as the log holds it, before it becomes readings. */
interface LoggedRateLimitEvent {
  seq: number;
  sessionId: string;
  at: string;
  fiveHourUtilization: number | null;
  fiveHourResetsAt: number | null;
  sevenDayUtilization: number | null;
  sevenDayResetsAt: number | null;
}

/**
 * Every stored `rate_limit_event` carrying `unifiedWindows`, in order.
 *
 * The prefilter is `LIKE '%unifiedWindows%'` — the field name appears
 * nowhere else in a stored SDK message — same reasoning as `spend.ts`'s
 * `loggedTurns`: a JSON-path-only scan over 4.4M rows is what the `LIKE` is
 * there to avoid. Events before
 * 2026-09-06 carry no `unifiedWindows` at all and so never match: the
 * account was not yet reporting it, and there is no per-window rate to
 * recover for that stretch (declined, AFK-312).
 *
 * It walks the whole table by design, so it is prepared past the scan guard
 * (`prepareScanning`, ADR 0048) and runs only from a script, never in the
 * server. A read and nothing else, so it can check the table against the log
 * without writing a row.
 */
export async function loggedRateLimitEvents(db: PgDb): Promise<LoggedRateLimitEvent[]> {
  return (
    await prepareScanning(
      db,
      `SELECT seq, session_id, created_at AS at,
              (payload #>> '{rate_limit_info,unifiedWindows,five_hour,utilization}')::double precision AS fh_u,
              (payload #>> '{rate_limit_info,unifiedWindows,five_hour,resetsAt}')::double precision AS fh_r,
              (payload #>> '{rate_limit_info,unifiedWindows,seven_day,utilization}')::double precision AS sd_u,
              (payload #>> '{rate_limit_info,unifiedWindows,seven_day,resetsAt}')::double precision AS sd_r
         FROM session_events
        WHERE type = 'sdk'
          AND payload::text LIKE '%unifiedWindows%'
          AND payload ->> 'type' = 'rate_limit_event'
        ORDER BY seq`,
    ).all()
  ).map((r) => {
      const row = r as {
        seq: number;
        session_id: string;
        at: string;
        fh_u: number | null;
        fh_r: number | null;
        sd_u: number | null;
        sd_r: number | null;
      };
      return {
        seq: row.seq,
        sessionId: row.session_id,
        at: row.at,
        fiveHourUtilization: row.fh_u,
        fiveHourResetsAt: row.fh_r,
        sevenDayUtilization: row.sd_u,
        sevenDayResetsAt: row.sd_r,
      };
    });
}

/**
 * Fill `limit_readings` from the log, and return how many rows were new.
 *
 * It keeps what a live write keeps (AFK-852): each account's and window's
 * readings in time order, each only where it differs from the one before,
 * and the first only where it differs from the newest row already stored.
 * Idempotent through `UNIQUE(account_id, window, at, resets_at,
 * utilization)` with `ON CONFLICT DO NOTHING`, since a live write stamps the event's own `created_at` as this
 * does, so this is the migration and the repair both: a live write lost to a
 * crash is recovered by running it again, the same shape as `backfillSpend`.
 */
export async function backfillLimitReadings(db: PgDb): Promise<number> {
  const events = await loggedRateLimitEvents(db);
  // In chunks, each one statement (AFK-727), as `backfillSpend` writes.
  const insert = db.prepare(`
    INSERT INTO limit_readings (account_id, at, "window", resets_at, utilization)
    SELECT r.account_id, r.at, r."window", r.resets_at, r.utilization
      FROM json_to_recordset(?::json) AS r(account_id text, at timestamptz, "window" text, resets_at timestamptz, utilization float8,
                                           credits_used float8, credits_limit float8, kiro_seat jsonb, first boolean)
     WHERE NOT (r.first AND EXISTS (${SAME_AS_NEWEST}))
    ON CONFLICT DO NOTHING
  `);
  // The log never recorded an account, so a recovered reading goes to the
  // account its session resolves to now (AFK-429). Before a second account
  // existed, that was always the default.
  const accountOf = accountResolver(db);
  const readings: { account_id: string; at: string; window: string; resets_at: string; utilization: number }[] = [];
  for (const e of events) {
    const account_id = await accountOf(e.sessionId);
    if (e.fiveHourResetsAt != null && e.fiveHourUtilization != null) {
      readings.push({
        account_id,
        at: e.at,
        window: "five_hour",
        resets_at: new Date(e.fiveHourResetsAt * 1000).toISOString(),
        utilization: e.fiveHourUtilization,
      });
    }
    if (e.sevenDayResetsAt != null && e.sevenDayUtilization != null) {
      readings.push({
        account_id,
        at: e.at,
        window: "seven_day",
        resets_at: new Date(e.sevenDayResetsAt * 1000).toISOString(),
        utilization: e.sevenDayUtilization,
      });
    }
  }
  // Each account's and window's run of readings, repeats dropped; the first
  // of each run is checked against the store as the statement writes it.
  const runs = new Map<string, typeof readings>();
  for (const r of readings) {
    const key = `${r.account_id}|${r.window}`;
    const run = runs.get(key) ?? [];
    run.push(r);
    runs.set(key, run);
  }
  const kept: ((typeof readings)[number] & { first: boolean })[] = [];
  for (const run of runs.values()) {
    run.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    run.forEach((r, i) => {
      const prev = run[i - 1];
      if (prev && Date.parse(prev.resets_at) === Date.parse(r.resets_at) && prev.utilization === r.utilization) return;
      kept.push({ ...r, first: i === 0 });
    });
  }
  let written = 0;
  for (const chunk of chunksOf(kept, BACKFILL_CHUNK)) written += (await insert.run(JSON.stringify(chunk))).changes;
  return written;
}
