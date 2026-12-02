/**
 * Room kept on an account for the work already running there (AFK-12490,
 * its plan's Derived 2, 4, 5 and 6): what each running session reserves,
 * what each pick not yet seen on the meter reserves, how much room each
 * window an account reports has left, and whether a new piece of work fits.
 * Pure, so the pick (`pickFrom`'s `room`) and a backtest read the same code;
 * nothing reads the meter here.
 *
 * Money throughout: a reservation is dollars, and a window's room is its
 * points left times that window's dollars a point, so one reservation counts
 * against every window the account reports.
 */

/** A five-hour reading at or past this is full: the store records a full window as 0.99 as often as 1.0. */
export const FIVE_HOUR_FULL = 0.99;

/** How long a pick holds its reservation where nothing ends it sooner, and a session past its last call: a stretch's gap (`STRETCH_GAP_MS`). */
export const RESERVATION_MS = 60 * 60_000;

/** The two knobs a backtest tunes (Derived 10): a margin on the estimate, and how far back the recent floor reads. */
export interface RoomTuning {
  /** The estimate is the mean times 1 plus this: 0, 0.1, 0.2 or 0.3. */
  margin: number;
  /** A session holds at least what it spent in this many milliseconds before now. */
  recentMs: number;
}

/** The setting AFK-12490's backtest chose, which AFK-12491 wires in on Laurence's call of 1 Dec 2026: the mean plus 30%, and a recent floor of 30 minutes. */
export const ROOM_TUNING: RoomTuning = { margin: 0.3, recentMs: 30 * 60_000 };

/** A stretch's expected cost under `tuning`, from its mean (`stretchCostOf`); null with no estimate. */
export function expectedCost(mean: number | null, tuning: RoomTuning): number | null {
  return mean === null ? null : mean * (1 + tuning.margin);
}

/**
 * One running session's reservation (Derived 2): the larger of its expected
 * stretch less what its current stretch has spent, and what it spent in the
 * recent floor. A session with no estimate reserves nothing.
 */
export function reservationOf(expected: number | null, stretchUsd: number, recentUsd: number): number {
  if (expected === null) return 0;
  return Math.max(expected - stretchUsd, recentUsd, 0);
}

/** A session that may hold a reservation on the account it last called on. */
export interface Holder {
  sessionId: string;
  accountId: string;
  /** Its expected stretch, already tuned; null with no estimate. */
  expected: number | null;
  /** What its current stretch has spent, and what it spent in the recent floor. */
  stretchUsd: number;
  recentUsd: number;
  /** Its last model call. */
  lastCallAt: number;
  /** False where it can't run again within the hour: ended with no rest standing, or its todo closed. */
  canRunAgain: boolean;
}

/** Each account's reserved dollars at `now`, from its holders and its pending picks, leaving out the asker's own (`except`: its session, or its pending pick's key). */
export function reservedByAccount(holders: readonly Holder[], pending: PendingPicks | null, now: number, except?: string | readonly string[] | null): Map<string, number> {
  const own = new Set(typeof except === "string" ? [except] : (except ?? []));
  const mine = (...ids: (string | null)[]) => ids.some((id) => id !== null && own.has(id));
  const held = holders.filter((h) => holds(h, now) && !mine(h.sessionId)).map((h) => ({ accountId: h.accountId, usd: reservationOf(h.expected, h.stretchUsd, h.recentUsd) }));
  const picked = (pending?.live(now) ?? []).filter((p) => !mine(p.key, p.sessionId));
  const out = new Map<string, number>();
  for (const { accountId, usd } of [...held, ...picked].filter((r) => r.usd > 0)) out.set(accountId, (out.get(accountId) ?? 0) + usd);
  return out;
}

/** Whether a holder still holds its reservation at `now`: it can run again, and called within the hour. */
export function holds(h: Pick<Holder, "canRunAgain" | "lastCallAt">, now: number): boolean {
  return h.canRunAgain && now - h.lastCallAt < RESERVATION_MS;
}

/**
 * A pick not yet on the meter (Derived 6). `key` is what a retry shares: a
 * Do's todo, since each start or retry of it mints a session of its own
 * (AFK-12491), else the session. `sessionId` is the session it runs as,
 * where known, so the meter showing it ends the pick.
 */
export interface PendingPick {
  key: string;
  sessionId: string | null;
  accountId: string;
  usd: number;
  at: number;
}

/**
 * The picks a burst has made since the meter was last read, so each start
 * sees those before it. A pick ends when the meter shows its session, its
 * spawn fails or its session ends, and in any case an hour after it was
 * made; a start retried for the same key replaces its own.
 */
export class PendingPicks {
  private readonly picks = new Map<string, PendingPick>();

  /**
   * Add a pick, replacing the one under its key. `keepAccount`: an
   * admitted start's add, which keeps the account a spawn's pick already
   * gave the same key, since the spawn's pick is what runs.
   */
  add(pick: PendingPick, opts: { keepAccount?: boolean } = {}): void {
    const had = this.picks.get(pick.key);
    if (had && opts.keepAccount) this.picks.set(pick.key, { ...had, sessionId: pick.sessionId ?? had.sessionId });
    else this.picks.set(pick.key, { ...pick, sessionId: pick.sessionId ?? had?.sessionId ?? null });
  }

  /** Its spawn failed, or its session ended: by key or by session. */
  end(keyOrSession: string): void {
    this.picks.delete(keyOrSession);
    for (const [key, p] of this.picks) if (p.sessionId === keyOrSession) this.picks.delete(key);
  }

  /** The meter shows these sessions, whose reservations it now reads itself. */
  seen(sessionIds: Iterable<string>): void {
    const ids = new Set(sessionIds);
    for (const [key, p] of this.picks) if (p.sessionId !== null && ids.has(p.sessionId)) this.picks.delete(key);
  }

  /** The picks still holding at `now`. */
  live(now: number): PendingPick[] {
    for (const [key, p] of this.picks) if (now - p.at >= RESERVATION_MS) this.picks.delete(key);
    return [...this.picks.values()];
  }
}

/** One window an account reports, as the fit reads it. */
export interface RoomWindow {
  kind: "seven_day" | "five_hour" | "monthly_credits";
  /** Its newest reading, 0–1. */
  utilization: number;
  /** Its top, 0–1: the member's ceiling for a week or a month of credits, 1 for five hours. */
  top: number;
  /** Dollars a point (0–100); null where it has no price yet. */
  usdPerPoint: number | null;
}

/** A window's room in dollars (Derived 4); null where it has no price, so it doesn't constrain. */
export function roomUsd(w: RoomWindow): number | null {
  if (w.usdPerPoint === null) return null;
  if (w.kind === "five_hour" && w.utilization >= FIVE_HOUR_FULL) return 0;
  return Math.max(0, w.top - w.utilization) * 100 * w.usdPerPoint;
}

/** Whether `need` fits in every window, after what is reserved on the account (Derived 5). */
export function fits(windows: readonly RoomWindow[], reserved: number, need: number): boolean {
  return windows.every((w) => {
    const room = roomUsd(w);
    return room === null || room - reserved >= need;
  });
}
