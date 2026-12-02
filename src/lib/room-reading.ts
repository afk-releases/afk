/**
 * The reservations as afk reads them now (AFK-12491, its plan's Derived 6):
 * each session with a model call on an account in the last hour, read from
 * `model_meter` every 15 s on the hub's leader, which runs every spawn and
 * the ready sweep, and kept on `globalThis` with the picks not yet on the
 * meter (`PendingPicks`). The arithmetic is `account-room.ts`'s; this reads
 * the world into it.
 *
 * A failed read, or none yet since a restart, leaves reservations out and is
 * logged once (`roomAsk` gives none): nothing waits for room, and the pick
 * reads as before. A reading older than four reads reads as none, so a
 * process that stopped leading never waits on what it last saw. Pages read
 * only what is kept and never start a read of their own.
 */
import type { ClockSpec } from "./clock";
import type { PoolMember, RoomAsk } from "./account-pick";
import { expectedCost, holds, PendingPicks, reservedByAccount, RESERVATION_MS, ROOM_TUNING, type Holder, type PendingPick } from "./account-room";
import type { TodoSize } from "./domain/todos";
import { log } from "./log";
import { meterHolders } from "./store/bound/meter-stretches";
import type { MeterHolder } from "./store/meter-stretches";
import { stretchCostNow } from "./stretch-costs";

/** How often the leader reads the meter for reservations. */
export const ROOM_READ_MS = 15_000;

/**
 * How far back a running stretch's spend is read (AFK-12491): bounds the
 * read to the calls of the sessions in the last hour over 12 hours, so it
 * never grows with how long one session has run. A stretch running from
 * before then reads its spend low, so it reserves no less than read whole,
 * and only a stretch longer than 12 hours that spent under its estimate in
 * the last 12 (none in AFK-12490's three weeks) reserves more than its due.
 */
export const ROOM_LOOK_BACK_MS = 12 * 60 * 60_000;

/** A reading older than this reads as none. */
const STALE_MS = 4 * ROOM_READ_MS;

interface Kept {
  holders: MeterHolder[] | null;
  at: number;
  failing: boolean;
  /** "none" logged since the last good read, so a restart says it once. */
  noneSaid: boolean;
  pending: PendingPicks;
}

/** On `globalThis` (Verification standard 2.15): every bundle reads the one the leader's clock keeps. */
const kept = globalThis as unknown as { __afkRoomReadingV1?: Kept };
const keep = (kept.__afkRoomReadingV1 ??= { holders: null, at: 0, failing: false, noneSaid: false, pending: new PendingPicks() });

/** What the reading reads of the store, for a test to hand in. */
export interface RoomReads {
  holders: typeof meterHolders;
  /** Which of these sessions have ended, for the pending picks the meter never showed: one read, however many picks a burst left. */
  ended: (sessionIds: string[]) => Promise<Set<string>>;
}

async function sessionsEnded(sessionIds: string[]): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const { sessionsByIds } = await import("./store/bound/sessions");
  const rows = await sessionsByIds(sessionIds);
  return new Set(sessionIds.filter((id) => !rows.has(id) || rows.get(id)!.status === "ended" || rows.get(id)!.status === "error"));
}

/**
 * Read the reservations at `now` and keep them. The meter showing a
 * pending pick's session ends the pick, as does its session having ended.
 * A failed read keeps nothing and is logged once until a read succeeds.
 */
export async function readRoom(now = Date.now(), reads: RoomReads = { holders: meterHolders, ended: sessionsEnded }): Promise<void> {
  try {
    const holders = await reads.holders({
      to: new Date(now).toISOString(),
      back: new Date(now - ROOM_LOOK_BACK_MS).toISOString(),
      recent: new Date(now - ROOM_TUNING.recentMs).toISOString(),
    });
    keep.pending.seen(holders.map((h) => h.sessionId));
    await endEnded(now, reads.ended);
    keep.holders = holders;
    keep.at = now;
    keep.failing = false;
    keep.noneSaid = false;
  } catch (e) {
    if (!keep.failing) log.warn("room-reading", "✗ the meter could not be read for the sessions running on each account, so no work waits for room until it can", e);
    keep.failing = true;
    keep.holders = null;
  }
}

/** End each pending pick whose session has ended without the meter showing it. */
async function endEnded(now: number, ended: RoomReads["ended"]): Promise<void> {
  const sessions = keep.pending.live(now).flatMap((p) => (p.sessionId ? [p.sessionId] : []));
  for (const id of await ended(sessions).catch(() => new Set<string>())) keep.pending.end(id);
}

/** The kept reading, or null where none stands at `now`. */
function reading(now: number): MeterHolder[] | null {
  if (!keep.holders || now - keep.at > STALE_MS) return null;
  return keep.holders;
}

/** Forget the kept reading and every pending pick, for a test or a restart's first read. */
export function forgetRoom(): void {
  keep.holders = null;
  keep.at = 0;
  keep.failing = false;
  keep.noneSaid = false;
  keep.pending = new PendingPicks();
}

/** A stretch of `job`'s work as the pick reserves for it: its estimate with the setting's margin, null with none. */
export function expectedFor(job: string, size?: TodoSize | null): number | null {
  return expectedCost(stretchCostNow(job, size ?? null), ROOM_TUNING);
}

function holdersAt(holders: readonly MeterHolder[]): Holder[] {
  return holders.map((h) => ({
    sessionId: h.sessionId,
    accountId: h.accountId,
    expected: expectedFor(h.job, h.size),
    stretchUsd: h.stretchUsd,
    recentUsd: h.recentUsd,
    lastCallAt: h.lastCallAt,
    canRunAgain: h.canRunAgain,
  }));
}

/** Each account's reserved dollars at `now`, the asker's own left out; null with no reading. */
export function reservedNow(now: number, except?: string | readonly string[] | null): Map<string, number> | null {
  const holders = reading(now);
  if (!holders) {
    if (!keep.noneSaid && !keep.failing) log.info("room-reading", "no reading of the sessions running on each account yet, so no work waits for room until one");
    keep.noneSaid = true;
    return null;
  }
  return reservedByAccount(holdersAt(holders), keep.pending, now, except);
}

/** How many sessions hold a reservation on each account at `now`, from the kept reading alone: the pool section's "42 running". */
export function holdingNow(now: number): Map<string, number> {
  const out = new Map<string, number>();
  const holders = reading(now);
  if (!holders) return out;
  const counted = holdersAt(holders).filter((h) => holds(h, now) && h.expected !== null);
  for (const { accountId } of [...counted, ...keep.pending.live(now)]) out.set(accountId, (out.get(accountId) ?? 0) + 1);
  return out;
}

/**
 * The Do on `todoId` the kept reading shows calling the model within the
 * hour, and the account its newest call ran on: the account a revive is warm
 * on (the pick's warm keep), read without a store read of its own, so a page
 * asking it of every queued card reads the same statements however many
 * there are. Null with no reading, or none within the hour.
 */
export function warmDoOf(todoId: string, now: number): { sessionId: string; accountId: string } | null {
  const mine = (reading(now) ?? []).filter((h) => h.todoId === todoId && h.job === "do" && now - h.lastCallAt <= RESERVATION_MS);
  const warm = mine.sort((a, b) => b.lastCallAt - a.lastCallAt)[0];
  return warm ? { sessionId: warm.sessionId, accountId: warm.accountId } : null;
}

/** A piece of work the fit is asked for: its job and, for a Do, its todo's size. */
export interface RoomWork {
  job: string;
  size?: TodoSize | null;
  /** The asker's own reservation, left out of what it reads: its session, and its todo for a Do. */
  except?: string | readonly string[] | null;
}

/** What a session's next stretch is, as the fit reads it: its job, its todo's size for a Do, and what its own reservation is held under. Null where the session can't be read. */
export async function workOfSession(sessionId: string): Promise<RoomWork | null> {
  const { getSession } = await import("./store/bound/sessions");
  const s = await getSession(sessionId).catch(() => null);
  if (!s?.job) return null;
  if (s.altitude !== "todo" || s.job !== "do") return { job: s.job, except: sessionId };
  const { getTodo } = await import("./store/bound/products");
  const todo = await getTodo(s.attachId).catch(() => null);
  return { job: "do", size: todo?.size ?? null, except: [sessionId, s.attachId] };
}

/**
 * A spawn's pick, pending until the meter shows its session (Derived 6):
 * held under its todo for a Do, so a sweep's add for the same start and a
 * retried start are one entry, else under its session.
 */
export async function pendSpawn(sessionId: string, accountId: string, now = Date.now()): Promise<void> {
  const work = await workOfSession(sessionId);
  if (!work) return;
  const usd = expectedFor(work.job, work.size);
  if (usd === null) return;
  const key = Array.isArray(work.except) ? work.except[1] : sessionId;
  pendPick({ key, sessionId, accountId, usd }, now);
}

/**
 * The fit's ask for `work` among `members` at `now` (`pickFrom`'s `room`),
 * with each window's price read from its book; undefined with no reading,
 * so the pick reads as without it. `waits`: no account fitting leaves the
 * work waiting, rather than on the first with room.
 */
export async function roomAsk(work: RoomWork, members: readonly PoolMember[], now: number, waits: boolean): Promise<RoomAsk | undefined> {
  const reserved = reservedNow(now, work.except);
  if (!reserved) return undefined;
  const ids = members.map((m) => m.account.id);
  const { usdPerPointOf, usdPerFiveHourPointOf } = await import("./projection-pool-read");
  const [week, five] = await Promise.all([usdPerPointOf(ids, now), usdPerFiveHourPointOf(ids, now)]);
  return {
    need: expectedFor(work.job, work.size),
    reserved: (id) => reserved.get(id) ?? 0,
    priceOf: (id, kind) => (kind === "five_hour" ? five.get(id) : week.get(id)) ?? null,
    waits,
  };
}

/** A pick not yet on the meter: a spawn's, or a start or revive the ready sweep admitted (Derived 6). */
export function pendPick(pick: Omit<PendingPick, "at">, now: number, opts: { keepAccount?: boolean } = {}): void {
  if (pick.usd <= 0) return;
  keep.pending.add({ ...pick, at: now }, opts);
}

/** A pending pick's spawn failed, or its session ended: by its key or its session. */
export function endPick(keyOrSession: string): void {
  keep.pending.end(keyOrSession);
}

/** The read, every 15 s on the hub's leader, the first soon after it leads. */
export const roomClock: ClockSpec = {
  name: "room reservations",
  everyMs: ROOM_READ_MS,
  first: 5_000,
  on: "hub",
  tick: (now) => readRoom(now.getTime()),
};
