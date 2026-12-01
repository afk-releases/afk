import { creditPriceOf, type Account } from "./domain/clients";
import { whereSessionSits } from "./eval-spend";
import { followSeat } from "./kiro-follow";
import { holdSeat } from "./kiro-catalogue";
import { kiroCredentialOf } from "./kiro-signin";
import { creditsUsedUp, KiroRefused, readKiroModels, readKiroUsage, type KiroUsage } from "./kiro-management";
import { creditsCapped } from "./limit-share";
import { freeWindowMarks } from "./early-reset";
import { log } from "./log";
import { noteSeatReset } from "./kiro-resets";
import { afkOwnReady } from "./openbao";
import { clearUsageLimit, markUsageLimit } from "./store/bound/accounts";
import { kiroLostTurnRequests, kiroRuntimeRequests } from "./store/bound/gateway-log";
import { creditsEnds, latestReading, recordLimitReadings } from "./store/bound/limit-readings";
import { busyOnAccount, getSession } from "./store/bound/sessions";
import { recordSpend, spendTotal } from "./store/bound/spend";

/**
 * A Kiro seat's month of credits (AFK-6742, the Kiro plan's decision 20):
 * read from Kiro's GetUsageLimits on afk's server, stored as the account's
 * `monthly_credits` window, and set against the ledger its sessions' pods
 * wrote.
 *
 * **The reading.** The sweep reads every Kiro account whose key isn't
 * refused at most every 15 minutes, pooled or not (`reading-refresh.ts`),
 * and a failed turn on one reads it at once (`session-accounts.ts`). At
 * 100% the account is stamped until the month resets, so the pick holds it
 * and the Inbox lists it; under 100% a stamp is lifted. A seat with no cap
 * (AFK-7193) is stored at 0, with its credits used and no limit, and is
 * never stamped on its credits.
 *
 * **The seat's models** are read beside the credits (AFK-7346), and each of
 * the account's aliases moved up to the newest of its family the seat
 * serves, where a person didn't pin it (`followSeat`), and held as the
 * pickers' catalogue (`holdSeat`, AFK-8555). A list that can't be read is
 * logged, and the credits stand.
 *
 * **The reconciliation** (the Security standard's *Limits › Payments and
 * spend*: a pod's own report of its cost is never the only record of it).
 * A Kiro session's ledger rows come from its pod: the converter's credits
 * times the account's price. The reading is Kiro's own count, made outside
 * the pod. Cumulative within the month, from its baseline (AFK-8169): zero
 * credits at the reset that began it, where afk read the seat the month
 * before; otherwise afk's first reading of the month, so whatever the
 * seat's holder used before afk read it isn't charged:
 * - expected is (credits now − credits at the baseline) × the price;
 * - recorded is every ledger row on the account since the baseline,
 *   earlier reconciliation rows included;
 * - a gap over `SHORTFALL_FLOOR_USD` is written only while no session on
 *   the account is mid-turn, since a turn's own row is still to come, and
 *   the next reading's sum corrects anything early;
 * - it goes first to the sessions that lost a turn mid-turn since the last
 *   reconciliation (AFK-9101), split by the requests each sent Kiro's
 *   runtime in those turns. Kiro reports a turn's credits only at its end,
 *   so a pod lost before then wrote no row for what the turn used, and
 *   that is where a gap mostly comes from;
 * - with no turn lost, it is split over the account's sessions by the
 *   requests each sent Kiro's runtime, as the cell gateway counted them;
 *   with none counted (a Mac's sessions, or the seat's holder using Kiro
 *   outside afk), it is one row of the seat's own, under no session
 *   (`source: "seat"`).
 *
 * **The turn of the month** (AFK-8169). Through the 15 minutes before a
 * seat's reset the sweep reads it every 2 minutes (`reading-refresh.ts`),
 * and each read reconciles the month in place while the seat is idle. The
 * month after counts from zero at the reset, so nothing after it goes
 * unchecked. What stays unchecked is the stretch from the month's last
 * reading taken while the seat was idle to its reset: under 2 minutes on
 * an idle seat, longer while a turn runs across the reset or the hub is
 * down then. A turn across the reset is charged once, by its own row: the
 * row is dated after the reset, so the old month never counts it, and the
 * new month's ledger already holds more than Kiro counted after the reset.
 */

/** The gap under which nothing is written: floating point, never a credit (as `spend-meter.ts`'s floor). */
export const SHORTFALL_FLOOR_USD = 0.01;

/** What a reconciliation row is called on the Spend page's rows. */
export const KIRO_RECONCILED_LABEL = "counted from Kiro's credits reading";

/** What one read of a seat came to. */
export interface CreditsRead {
  refused: boolean;
  usage: KiroUsage | null;
  /** The month's allowance is used: never on a seat with no cap. */
  usedUp: boolean;
  /** Dollars written by the reconciliation. */
  writtenUsd: number;
}

/** The world a read reaches; the suite replaces any of it. */
export interface CreditsDeps {
  now?: () => number;
  usage?: (account: Account) => Promise<KiroUsage>;
  /** The seat's Claude model IDs (AFK-7346). */
  models?: (account: Account) => Promise<string[]>;
}

/** Reads per account run one at a time, so two never write the same shortfall. */
const KEY = Symbol.for("afk.kiro-credits");
type Global = typeof globalThis & { [KEY]?: Map<string, Promise<unknown>> };
function chains(): Map<string, Promise<unknown>> {
  const g = globalThis as Global;
  return (g[KEY] ??= new Map());
}

function serial<T>(accountId: string, run: () => Promise<T>): Promise<T> {
  const before = chains().get(accountId) ?? Promise.resolve();
  const next = before.catch(() => undefined).then(run);
  chains().set(accountId, next);
  return next;
}

async function seatUsage(account: Account): Promise<KiroUsage> {
  await afkOwnReady();
  const region = account.providerSettings.region?.trim();
  if (!region) throw new Error(`${account.name} has no Region`);
  return await readKiroUsage(await kiroCredentialOf(account), region);
}

async function seatModels(account: Account): Promise<string[]> {
  const region = account.providerSettings.region?.trim();
  if (!region) throw new Error(`${account.name} has no Region`);
  const models = await readKiroModels(await kiroCredentialOf(account), region);
  // The pickers' catalogue and an unmapped alias read the same list (AFK-8555).
  holdSeat(account, models);
  return models.map((m) => m.id);
}

/**
 * Read a Kiro seat's credits, store them as its window, stamp or lift its
 * used-up mark, and reconcile the month so far against the ledger. A
 * refused key is answered, never thrown; anything else unanswered throws.
 */
export async function readKiroCredits(account: Account, deps: CreditsDeps = {}): Promise<CreditsRead> {
  return await serial(account.id, async () => {
    const now = deps.now?.() ?? Date.now();
    let usage: KiroUsage;
    try {
      usage = await (deps.usage ?? seatUsage)(account);
    } catch (e) {
      if (e instanceof KiroRefused) return { refused: true, usage: null, usedUp: false, writtenUsd: 0 };
      throw e;
    }
    await recordCreditsReading(account, usage, now);
    noteSeatReset(account.id, usage.resetsAt);
    try {
      await followSeat(account, await (deps.models ?? seatModels)(account), now);
    } catch (e) {
      log.error("kiro-credits", `${account.name}'s models weren't read, so its aliases stay where they are`, e);
    }
    const writtenUsd = await reconcileCredits(account, usage.resetsAt, now);
    return { refused: false, usage, usedUp: creditsUsedUp(usage), writtenUsd };
  });
}

/**
 * Store a reading as the account's `monthly_credits` window, and stamp the
 * account while it is used up. A seat with no cap reads 0, and shows neither
 * room nor its absence, so room lifts the credits stamp only on a seat with a
 * cap, one whose cap has just gone (AFK-7193), or where a person's Check read
 * it (`byHand`): a seat with no cap that Kiro refused for its month stays
 * stamped until its reset (AFK-8299). A stamp lifted before its reset frees
 * the sessions it marked (`freeWindowMarks`).
 */
export async function recordCreditsReading(account: Account, usage: KiroUsage, now: number, byHand = false): Promise<void> {
  const capped = creditsCapped(usage.limit) || creditsCapped((await latestReading("monthly_credits", account.id))?.credits?.limit);
  const at = new Date(now).toISOString();
  await recordLimitReadings([
    {
      accountId: account.id,
      at,
      window: "monthly_credits",
      resetsAt: usage.resetsAt,
      utilization: usage.limit === null ? 0 : usage.used / usage.limit,
      credits: { used: usage.used, limit: usage.limit, seat: usage.seat },
    },
  ]);
  if (creditsUsedUp(usage) && Date.parse(usage.resetsAt) > now) await markUsageLimit(account.id, usage.resetsAt);
  // A stamp with a reason of its own (AFK-7095) isn't the credits', so room on them leaves it standing.
  else if (account.usageLimit && !account.usageLimit.reason && (capped || byHand)) {
    // Lifted before its reset, as after a raise: the sessions it held are freed too, as at a reset.
    const early = Date.parse(account.usageLimit.until) > now;
    await clearUsageLimit(account.id);
    if (early) await freeWindowMarks(account.id, now);
  }
}

/** A shortfall split over sessions by their counted requests, the last taking what rounding leaves; empty where none were counted. */
export function splitShortfall(shortUsd: number, requests: Map<string, number>): { sessionId: string; usd: number }[] {
  const counted = [...requests].filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
  const total = counted.reduce((sum, [, n]) => sum + n, 0);
  if (total === 0) return [];
  let left = shortUsd;
  return counted.map(([sessionId, n], i) => {
    const usd = i === counted.length - 1 ? left : (shortUsd * n) / total;
    left -= usd;
    return { sessionId, usd };
  });
}

/** How long before a month's reset the month before it may reset, and still be the month before: the longest month and a day. */
export const MONTH_BEFORE_MS = 32 * 24 * 60 * 60 * 1000;

/**
 * Where a month's count starts (AFK-8169): zero credits at the reset that
 * began it, where afk read the seat the month before; the month's first
 * reading otherwise, so a seat afk first reads mid-month isn't charged what
 * its holder used before afk read it.
 */
export function monthBaseline(
  ends: { first: { at: string; used: number }; previousReset: string | null },
  resetsAt: string,
): { at: string; used: number } {
  const previous = ends.previousReset;
  if (previous && Date.parse(previous) > Date.parse(resetsAt) - MONTH_BEFORE_MS && previous <= ends.first.at) return { at: previous, used: 0 };
  return ends.first;
}

/**
 * Set the month's credits, as read, against the account's ledger since the
 * month's baseline (`monthBaseline`), and write what the ledger is short
 * of. The dollars written; nothing while a session on the account is
 * mid-turn.
 */
export async function reconcileCredits(account: Account, resetsAt: string, now: number): Promise<number> {
  const ends = await creditsEnds(account.id, resetsAt);
  if (!ends) return 0;
  const from = monthBaseline(ends, resetsAt);
  const expectedUsd = Math.max(0, ends.newest.used - from.used) * creditPriceOf(account);
  const recorded = await spendTotal({ accountId: account.id, from: from.at, to: new Date(now + 1).toISOString() });
  const shortUsd = expectedUsd - recorded.costUsd;
  if (shortUsd <= SHORTFALL_FLOOR_USD) return 0;
  if ((await busyOnAccount(account.id)) > 0) return 0;
  const at = new Date(now).toISOString();
  // Sessions that lost a turn mid-turn take the gap first (AFK-9101); with none, every session by its requests.
  const lost = splitShortfall(shortUsd, await kiroLostTurnRequests(account.id, from.at, KIRO_RECONCILED_LABEL));
  const split = lost.length > 0 ? lost : splitShortfall(shortUsd, await kiroRuntimeRequests(account.id, from.at.slice(0, 10)));
  let written = 0;
  let seatUsd = split.length === 0 ? shortUsd : 0;
  for (const part of split) {
    const session = await getSession(part.sessionId);
    // A session since deleted can't hold a row: its part is the seat's.
    if (!session) {
      seatUsd += part.usd;
      continue;
    }
    const where = await whereSessionSits(session.altitude, session.attachId);
    const row = await recordSpend({
      source: "session",
      at,
      sessionId: part.sessionId,
      productId: where.productId,
      todoId: where.todoId,
      accountId: account.id,
      label: KIRO_RECONCILED_LABEL,
      costUsd: part.usd,
    });
    if (row) written += part.usd;
  }
  if (seatUsd > 0) {
    const row = await recordSpend({ source: "seat", at, accountId: account.id, label: KIRO_RECONCILED_LABEL, costUsd: seatUsd });
    if (row) written += seatUsd;
  }
  if (written > 0) {
    log.warn("kiro-credits", `${account.name}'s ledger was $${written.toFixed(4)} short of its credits as Kiro read them: written as ${Math.max(1, split.length)} row(s)`);
  }
  return written;
}
