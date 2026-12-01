import { boardFormat, boardTimeZone, sameBoardDay } from "./board-calendar";

/**
 * A subscription at its usage limit (AFK-1230): one Inbox line per account,
 * and its sessions waiting on the window rather than reading as asking you.
 *
 * When a subscription's window is used up, every session on it ends its turn
 * on a `rate_limit` failure. That is not retried (`api-retry.ts`): it clears
 * at the window's reset, which the account's own readings say. So the turn
 * that meets it stamps the account until then (`accounts.usage_limit_until`)
 * and marks its session (`sessions.limited_until`), and the session waits:
 *
 * - **a Do** rests on its todo until the reset, `for: "blocked"`, with
 *   {@link limitRestLine} as its why, and its process ends, as `rest_until`'s
 *   does. The ready sweep holds it while the stamp stands and revives it on
 *   the first tick after, within the caps, as any due rest;
 * - **any other session** (a role, an exploration, a pass) comes to rest
 *   `waiting` on the same line, written by the platform rather than judged,
 *   and the sweep tells it the window has reset ({@link limitResetMessage}),
 *   reviving it where it has ended.
 *
 * The Inbox lists the account once, for as long as the stamp is ahead
 * ({@link limitSubject}), and its push is the Inbox's own, once, as the item
 * arrives. Pure and store-free, so the pane can read it in the browser.
 */

/** What one `rate_limit_event` says, as `pump` keeps the latest. */
export interface RateLimitSeen {
  /** `rate_limit_info.status`: `rejected` once the request was refused. */
  status?: string;
  /** Epoch seconds: when the limit that refused it resets, where it was refused. */
  resetsAt?: number;
  /** `rate_limit_info.unifiedWindows`: each window's utilisation and reset, in epoch seconds. */
  windows?: Record<string, { utilization?: number; resetsAt?: number }>;
}

/** An account's newest stored reading of a window, as `latestReading` answers it. */
export interface WindowReading {
  resetsAt: string;
  utilization: number;
}

/** How long a session waits where nothing says when its window resets: an hour, and it is told again if it is still out. */
export const UNKNOWN_RESET_MS = 60 * 60_000;

/**
 * When the account's window resets, as an ISO time. The windows the session's
 * last reading put at or past full, the latest of them, since nothing runs
 * before every full window has reset; else the refusal's own reset; else the
 * account's stored readings at or past full; else an hour from now. A reset
 * already past reads as unknown.
 */
export function limitReset(
  seen: RateLimitSeen | null,
  readings: (WindowReading | null)[],
  now: number = Date.now(),
): string {
  const ahead = (ms: number) => (ms > now ? ms : null);
  const full = Object.values(seen?.windows ?? {})
    .filter((w) => w.utilization != null && w.utilization >= 1 && w.resetsAt != null)
    .map((w) => ahead(w.resetsAt! * 1000))
    .filter((ms): ms is number => ms !== null);
  if (full.length > 0) return new Date(Math.max(...full)).toISOString();
  const refused = seen?.resetsAt != null ? ahead(seen.resetsAt * 1000) : null;
  if (refused !== null) return new Date(refused).toISOString();
  const stored = readings
    .filter((r): r is WindowReading => r !== null && r.utilization >= 1)
    .map((r) => ahead(Date.parse(r.resetsAt)))
    .filter((ms): ms is number => ms !== null);
  if (stored.length > 0) return new Date(Math.max(...stored)).toISOString();
  return new Date(now + UNKNOWN_RESET_MS).toISOString();
}

/**
 * A reset as a clock time today, or the day and time otherwise: "14:00",
 * "Tue 21 Oct 09:00". In the board's zone, "today" included, never the
 * process's, which is UTC in a hub's container (AFK-8754).
 */
export function resetWords(until: string, now: number = Date.now(), zone: string = boardTimeZone()): string {
  return sameBoardDay(until, now, zone) ? boardFormat(until, "HH:mm", zone) : boardFormat(until, "EEE d MMM HH:mm", zone);
}

/**
 * The rest line a session waiting on its account's window carries, on its
 * card and its verdict. A Kiro seat's window is its month of credits
 * (`credits`, AFK-6742).
 */
export function limitRestLine(accountName: string, until: string, now: number = Date.now(), credits = false): string {
  return `waits on ${accountName}'s ${credits ? "credits" : "usage window"}, until ${resetWords(until, now)}`;
}

/** The Inbox line's subject: "<account> is out of usage until <reset>", or for a Kiro seat "<account>'s credits are used up until <reset>". */
export function limitSubject(accountName: string, until: string, now: number = Date.now(), credits = false): string {
  return credits ? creditsStopLine(accountName, until, now) : `${accountName} is out of usage until ${resetWords(until, now)}`;
}

/** Why a Kiro seat holds its work once its month of credits is used up (AFK-6742), as the pick and the Inbox say it. */
export function creditsStopLine(accountName: string, until: string, now: number = Date.now()): string {
  return `${accountName}'s credits are used up until ${resetWords(until, now)}`;
}

/** How many sessions wait on it, as the line's snippet. */
export function waitingWords(n: number): string {
  if (n === 0) return "no sessions waiting";
  return n === 1 ? "1 session waiting" : `${n} sessions waiting`;
}

/** The event that message is recorded as. */
export const LIMIT_RESET_EVENT = "limit_reset";

/** The event a turn ending on its account's usage window is recorded as: the mark the rest and the Inbox read. */
export const LIMITED_EVENT = "account_limited";

/** The event a hub session taken off its client's old account is told on (AFK-2754): from which, to which. */
export const PICK_MOVED_EVENT = "account_moved";

/** The event a session left live on that window gives back its Mac leases as (AFK-2072). */
export const MACS_GIVEN_BACK_EVENT = "macs_given_back";
