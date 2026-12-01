import type { Engine } from "./fresh-start-words";
import type { Todo } from "./domain/todos";
import { isParkedCard } from "./needs";
import { restAtLabel } from "./rest";

/**
 * A start that failed before its process was up (AFK-548): what it would
 * have used up is put back — the Ready mark, the wait, the answers marked
 * told — and the platform tries again on its own, on a backoff, so a lasting
 * fault (an unreadable account token, a missing credential file) costs one
 * failed spawn an hour rather than one every sweep tick, while a passing one
 * (a saturated machine) is retried within minutes.
 *
 * A minute after the first failure, doubling, to an hour. The count is on
 * the todo (`startFailures`); a Do coming up, a human's Start or a human's
 * Ready clears it.
 */
export const START_BACKOFF_BASE_MS = 60_000;
export const START_BACKOFF_CAP_MS = 60 * 60_000;

/** How long after a todo's last failed start the next try waits. */
export function startBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(START_BACKOFF_CAP_MS, START_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 16));
}

/** When the platform may try this todo's start again, or null — nothing failed. */
export function nextStartTryAt(todo: Pick<Todo, "startFailedAt" | "startFailures">): number | null {
  if (!todo.startFailedAt) return null;
  return Date.parse(todo.startFailedAt) + startBackoffMs(todo.startFailures);
}

/** Whether a failed start's backoff still holds this todo at `now`. */
export function startBackingOff(todo: Pick<Todo, "startFailedAt" | "startFailures">, now: number): boolean {
  const at = nextStartTryAt(todo);
  return at !== null && now < at;
}

/**
 * Why a Do's start was lost when afk's server restarted before it came up
 * (AFK-3841): the boot sweep writes it on the todo, and the sweep's retry
 * reads it back to open the fresh Do's transcript with the reason.
 */
export const LOST_TO_RESTART = "the platform restarted before it came up";

/** The card's line for a start lost to a restart (AFK-3841). */
export const LOST_START_LINE = didNotStartLine(LOST_TO_RESTART);

/** Whether a person's End, or a Do that took the todo over, ended a session for good. */
export function endedForGood(by: string | null | undefined): boolean {
  return by === "you" || by === "replaced";
}

type RetryTodo = Pick<Todo, "id" | "state" | "onActivityAt" | "stoppedAt" | "waitOn" | "restAt" | "restWhy" | "startFailedAt">;

/**
 * Whether a todo's newest Do is a fresh start that never came up and that
 * nothing but the retry pass brings back (AFK-4262), judged from rows the
 * caller read: an open todo on Activity no person stopped, whose newest Do
 * has no resume handle and wasn't ended for good. `endedBy` is the `by` of
 * that Do's newest `session_ended`. `SessionManager.freshStartNeverUp` adds
 * what only the live map knows: nothing live, starting or awaiting adoption.
 */
export function freshStartJudged(
  todo: Pick<Todo, "state" | "onActivityAt" | "stoppedAt">,
  newestDo: { cliSessionId: string | null } | null | undefined,
  endedBy: string | null | undefined,
): boolean {
  if (todo.state !== "open" || todo.onActivityAt === null || todo.stoppedAt !== null) return false;
  return !!newestDo && !newestDo.cliSessionId && !endedForGood(endedBy);
}

/**
 * Whether the retry pass looks at this todo at all: a failed start, not
 * parked or resting. What its newest Do is decides the rest.
 */
export function retryCandidate(todo: RetryTodo): boolean {
  return !!todo.startFailedAt && !isParkedCard(todo) && todo.restWhy === null;
}

/**
 * Whether the ready sweep's retry pass will start this todo again by itself
 * (AFK-4262), now or once its backoff has run: a retry candidate whose newest
 * Do nothing else brings back (`freshStartNeverUp`, read last since it reads
 * the store). The retry pass adds the backoff and what is live.
 */
export async function startRetryComing(
  todo: RetryTodo,
  neverUp: (todoId: string) => Promise<boolean>,
): Promise<boolean> {
  return retryCandidate(todo) && (await neverUp(todo.id));
}

/**
 * The same decision from rows the caller already holds (AFK-3841), for a
 * read over many todos, such as the Inbox's: the todo, its newest Do and
 * who last ended that Do. It reads nothing of the live map, which the retry
 * pass adds; a Do live or starting on the todo leaves no handle-less Do
 * newest that a failed start stands on, or puts the card in another column.
 */
export function retryComingFrom(
  todo: RetryTodo,
  newestDo: { cliSessionId: string | null } | null | undefined,
  endedBy: string | null | undefined,
): boolean {
  return retryCandidate(todo) && freshStartJudged(todo, newestDo, endedBy);
}

/** The card's line for a Do of its own that never came up: `didn't start · <why>`. */
export function didNotStartLine(why: string): string {
  return `didn't start · ${firstLine(why)}`;
}

/** The card's line for a filer a stale park was put to that never came up. */
export function didNotWakeLine(who: string, why: string): string {
  return `${who} didn't wake · ${firstLine(why)}`;
}

/**
 * The resume handle a failed revive says Claude Code no longer has
 * (AFK-2212), or null where the failure was anything else. Claude Code
 * answers a resume of a conversation it cannot find, whether its transcript
 * was cleaned up or a cell had no copy to restore, with "No conversation
 * found with session ID <handle>" before any turn, in an error result or as
 * the error the SDK throws. Trying the same handle again only fails again.
 */
export function lostConversation(why: string): string | null {
  return /No conversation found with session ID:? (\S+)/.exec(why)?.[1] ?? null;
}

/**
 * The engine a resume handle's own shape names (AFK-11535): Kiro's
 * `sess_<uuid>`, Claude Code's bare uuid, or null for any other shape, which
 * says nothing, as a scripted CLI's handles in tests do.
 */
export function handleEngine(handle: string): Engine | null {
  if (/^sess_[0-9a-f-]{36}$/i.test(handle)) return "kiro";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(handle)) return "claude";
  return null;
}

/**
 * The engine a revive's handle came from where the account it was picked
 * runs another (AFK-11535), or null where it can resume. Neither engine loads
 * the other's conversation: Claude Code refuses a `sess_` handle as no
 * session id, and kiro-cli has no store for a uuid, so such a revive starts
 * afresh rather than fail at every retry.
 */
export function crossedEngine(handle: string | undefined, engine: Engine): Engine | null {
  const from = handle ? handleEngine(handle) : null;
  return from && from !== engine ? from : null;
}

/** An error's first line, short enough for a card. */
function firstLine(why: string): string {
  const line = why.split("\n")[0].trim() || "it failed before its process was up";
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/**
 * When the next try is, as the card says it (AFK-4262): `next try at 18:33`,
 * in the reader's clock as a rest's resume time is, or `next try any moment`
 * once the backoff has run out and the sweep has not yet ticked.
 */
export function nextTryLabel(todo: Pick<Todo, "startFailedAt" | "startFailures">, now: number): string | null {
  const at = nextStartTryAt(todo);
  if (at === null) return null;
  if (at <= now) return "next try any moment";
  return `next try at ${restAtLabel(new Date(at).toISOString(), now)}`;
}

/**
 * The next try a failed start's card names (AFK-4262), or null where none
 * comes by itself. `retryComing` is the retry pass's own predicate as the
 * Activity read judged it (`retryComingFrom`, AFK-4313), so a card names a
 * time only where the sweep keeps it: never on a parked Do with a resume
 * handle, a filer's wake, or a Do a person ended. `held` is what holds a
 * retry whose backoff has run (AFK-5468), said in place of a next try that
 * is already due: `next try held: M5 is paused`.
 */
export function cardNextTry(
  todo: Pick<Todo, "startFailedAt" | "startFailures">,
  retryComing: boolean,
  now: number,
  held: string | null = null,
): string | null {
  if (!retryComing) return null;
  if (held && !startBackingOff(todo, now)) return `next try held: ${held}`;
  return nextTryLabel(todo, now);
}
