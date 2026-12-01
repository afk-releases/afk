import { markTokenRefused } from "./store/bound/accounts";
import { lastReads } from "./store/bound/limit-readings";
import { forgetSeatResetsForTests, knownResets } from "./kiro-resets";
import type { UsageRead } from "./account-check";
import { signInWaiting, type Account, type PoolLevel } from "./domain/clients";
import { credentialStop } from "./account-stop";
import type { LimitWindowKind } from "./store/limit-readings";
import type { PoolWorld } from "./pool-read";
import { CARD_AGE_MS } from "./reading-age";
import { log } from "./log";

/**
 * How a pooled subscription's usage stays fresh (AFK-2755), read once per
 * sweep tick. A subscription's reading comes only from a turn on it, and
 * the tiers and anyone using it directly spend it where the board can't
 * see, so an account nothing on the board runs on keeps its last figure
 * however old. The pick drains whichever account resets soonest, so:
 *
 * - each subscription in the pool of a level with work waiting or a session
 *   live, whose window was last read (AFK-2692's stamp, never the newest
 *   `limit_readings` row, which stays at the last change) more than 15
 *   minutes ago or never, gets one short turn: Check's, without the
 *   catalogue or the model rows (`readUsage`);
 * - one turn per account at a time, and none within 15 minutes of the last
 *   began, whatever came of it;
 * - a refused credential stamps the account as Check's does, and the
 *   credential recheck (AFK-1983) takes it from there;
 * - the tick never waits for a turn, so the pick uses the newest reading it
 *   has.
 *
 * A Kiro seat (AFK-6742) is read on the same tick and the same throttle,
 * but every one whose key isn't refused, pooled or not, and whether or not
 * work waits: its reading is one call from afk's server to Kiro's
 * GetUsageLimits, taking no turn, and the reconciliation that follows it
 * needs readings while sessions are sent to the account alone (the Kiro
 * plan's decision 23 keeps it out of every pool until the replay).
 *
 * Through the 15 minutes before a seat's month resets (AFK-8169), it is
 * read every 2 minutes instead, so the month's last reading, which the
 * reconciliation sets the ledger against while the seat is idle, comes
 * within minutes of the reset. The reset is the one the seat's last read
 * answered, or, after a restart, its newest stored reading's.
 *
 * A subscription the Inbox asks its holder to use a Claude reset on
 * (AFK-10638, `reset-asks.ts`) is read on the same throttle whether or not
 * work waits or anything holds it, so a reset pressed on claude.ai is read
 * within 15 minutes (`reset-seen.ts`).
 *
 * The 15 minutes is AFK-2692's own, the age at which a card says how old
 * its reading is, read from `reading-age.ts` so the two never drift.
 */
export const READING_FRESH_MS = CARD_AGE_MS;

/** How long before a seat's reset its reads come closer together (AFK-8169). */
export const BEFORE_RESET_MS = 15 * 60_000;

/** How often a seat is read in the `BEFORE_RESET_MS` before its reset. */
export const BEFORE_RESET_EVERY_MS = 2 * 60_000;

/** How long a seat's reads are apart at `now`, given the reset its month ends at, where known. */
export function seatReadEveryMs(resetsAt: string | undefined, now: number): number {
  const reset = resetsAt ? Date.parse(resetsAt) : NaN;
  return now < reset && now >= reset - BEFORE_RESET_MS ? BEFORE_RESET_EVERY_MS : READING_FRESH_MS;
}

const WINDOWS: LimitWindowKind[] = ["five_hour", "seven_day"];

/** One account's usage turns: when the last began, and whether it is still running. */
interface TurnState {
  lastAt: number;
  running: boolean;
}

/**
 * Kept on `globalThis`, so every copy of this module a bundle makes reads
 * one throttle. A restart forgets it, and reads each stale account once.
 */
const KEY = Symbol.for("afk.reading-refresh");
type Global = typeof globalThis & { [KEY]?: Map<string, TurnState> };
function turns(): Map<string, TurnState> {
  const g = globalThis as Global;
  return (g[KEY] ??= new Map());
}

/** For tests: forget every account's throttle, and every seat's reset. */
export function resetReadingRefreshForTests(): void {
  turns().clear();
  forgetSeatResetsForTests();
}

export interface RefreshWorld {
  /** One short usage turn on an account. Absent reads as never, so a scripted world runs none. */
  readUsage?: (account: Account) => Promise<UsageRead>;
  /** One read of a Kiro seat's credits (AFK-6742). Absent reads as never. */
  readCredits?: (account: Account) => Promise<{ refused: boolean }>;
}

/**
 * The subscriptions a tick reads afresh: in the pool of one of `busy`, own
 * or used, or `asked` for a reset (AFK-10638), that the credential holds
 * don't already stop, with a window last read before
 * `now - READING_FRESH_MS` or never.
 */
export function staleSubscriptions(
  pools: PoolWorld,
  busy: PoolLevel[],
  reads: Map<string, Partial<Record<LimitWindowKind, string>>>,
  now: number,
  asked: readonly string[] = [],
): Account[] {
  const out = new Map<string, Account>();
  const askedFor = asked.flatMap((id) => (pools.accounts.get(id) ? [pools.accounts.get(id)!] : []));
  for (const accounts of [...busy.map((level) => pools.poolOf(level).members.map((m) => m.account)), askedFor]) {
    for (const account of accounts) {
      if (out.has(account.id) || account.provider !== "subscription") continue;
      // A refused or unreadable credential is the recheck's to try (AFK-1983).
      if (account.tokenRefusedAt || account.credentialUnreadable) continue;
      const read = reads.get(account.id);
      const stale = WINDOWS.some((w) => {
        const at = read?.[w];
        return !at || Date.parse(at) < now - READING_FRESH_MS;
      });
      if (stale) out.set(account.id, account);
    }
  }
  return [...out.values()];
}

/**
 * The Kiro seats a tick reads afresh (AFK-6742): every one whose key isn't
 * refused or unreadable, nor a sign-in waiting for its holder (AFK-8027), ended or not renewed (AFK-8032), pooled or not, with credits last read before
 * `now - READING_FRESH_MS` or never, or before `now - BEFORE_RESET_EVERY_MS`
 * in the 15 minutes before the reset `resets` holds for it (AFK-8169).
 */
export function staleKiroSeats(
  accounts: Iterable<Account>,
  reads: Map<string, Partial<Record<LimitWindowKind, string>>>,
  now: number,
  resets: ReadonlyMap<string, string | null> = new Map(),
): Account[] {
  return [...accounts].filter((account) => {
    if (account.provider !== "kiro" || credentialStop(account) || signInWaiting(account)) return false;
    const at = reads.get(account.id)?.monthly_credits;
    return !at || Date.parse(at) < now - seatReadEveryMs(resets.get(account.id) ?? undefined, now);
  });
}

/**
 * One tick's pass: start a usage turn on each stale pooled subscription,
 * and each one `asked` for a reset, whose throttle allows one, and a credits read on each stale Kiro seat.
 * Resolves once they are started; they run on behind it. The accounts it
 * started on.
 */
export async function refreshReadings(world: RefreshWorld, pools: PoolWorld, busy: PoolLevel[], now = Date.now(), asked: readonly string[] = []): Promise<string[]> {
  const wantsTurns = !!world.readUsage && (busy.length > 0 || asked.length > 0);
  if (!wantsTurns && !world.readCredits) return [];
  const reads = await lastReads();
  const state = turns();
  const started: string[] = [];
  type Read = (account: Account) => Promise<{ refused: boolean }>;
  const due: { account: Account; read: Read }[] = [];
  if (wantsTurns) for (const account of staleSubscriptions(pools, busy, reads, now, asked)) due.push({ account, read: world.readUsage! });
  const resets = world.readCredits ? await knownResets(pools.accounts.values()) : new Map<string, string | null>();
  if (world.readCredits) for (const account of staleKiroSeats(pools.accounts.values(), reads, now, resets)) due.push({ account, read: world.readCredits });

  for (const { account, read } of due) {
    const s = state.get(account.id);
    const every = account.provider === "kiro" ? seatReadEveryMs(resets.get(account.id) ?? undefined, now) : READING_FRESH_MS;
    if (s && (s.running || now < s.lastAt + every)) continue;
    const next: TurnState = { lastAt: now, running: true };
    state.set(account.id, next);
    started.push(account.id);
    void readOnce(read, account, next);
  }
  return started;
}

async function readOnce(read: (account: Account) => Promise<{ refused: boolean }>, account: Account, s: TurnState): Promise<void> {
  try {
    const result = await read(account);
    if (result.refused) await markTokenRefused(account.id);
  } catch (e) {
    log.error("reading-refresh", `the usage turn on ${account.name} failed`, e instanceof Error ? e.message : e);
  } finally {
    s.running = false;
  }
}
