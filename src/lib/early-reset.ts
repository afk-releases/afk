import type { Account } from "./domain/clients";
import { BY_PLATFORM } from "./domain/todos";
import { clearUsageLimit } from "./store/bound/accounts";
import { getTodo, setTodoRest } from "./store/bound/products";
import { listLimitedSessions, markSessionLimited } from "./store/bound/sessions";

/**
 * A usage window Anthropic reset before the reset afk stamped (AFK-6299).
 * Once an account is stamped out (AFK-1230), the pick gives it no session,
 * so no session's turn arrives to lift the stamp, and only the reading
 * refresh's usage turn (AFK-2755) still runs on it. Where that turn
 * succeeded and every window it read is under 100%, the window has room
 * again: the stamp lifts, so the Inbox line leaves, and the sessions waiting
 * on the window are freed (`freeWindowMarks`).
 *
 * Only the turn's own readings count, never the account's stored ones: on
 * 17 and 31 Oct single readings stored against the wrong account dipped and
 * bounced back. A stamp with a reason of its own (a Kiro seat's lock,
 * AFK-7095) is not a window's, and stays. True where it lifted.
 */
export async function liftEarlyReset(
  account: Account,
  turn: { succeeded: boolean; refused: boolean; utilizations: number[] },
  now = Date.now(),
): Promise<boolean> {
  const stamp = account.usageLimit;
  if (!stamp || stamp.reason || Date.parse(stamp.until) <= now) return false;
  if (!turn.succeeded || turn.refused || turn.utilizations.length === 0) return false;
  if (turn.utilizations.some((u) => u >= 1)) return false;
  if (!(await clearUsageLimit(account.id))) return false;
  await freeWindowMarks(account.id, now);
  return true;
}

/**
 * Free every session waiting on `accountId`'s window, once its stamp has
 * lifted before the reset the marks name: each mark still ahead moves to
 * `now`, and a Do's blocked rest at the mark's reset comes forward to `now`
 * too. The next tick then treats the window as one whose reset has passed
 * (`wakeLimitedSessions`): it lifts a Do's mark, the due-rest pass revives
 * the Do within the caps, and any other session is told the window has
 * reset. A rest the Do set itself since is its own, and stays.
 */
export async function freeWindowMarks(accountId: string, now = Date.now()): Promise<void> {
  const at = new Date(now).toISOString();
  for (const s of await listLimitedSessions()) {
    if (s.limitedAccountId !== accountId || Date.parse(s.limitedUntil) <= now) continue;
    if (s.altitude === "todo" && s.mode === "do") {
      const todo = await getTodo(s.attachId);
      if (todo?.state === "open" && todo.restAt && todo.restFor === "blocked" && Date.parse(todo.restAt) === Date.parse(s.limitedUntil)) {
        await setTodoRest(BY_PLATFORM, todo.id, { at, why: todo.restWhy ?? "", for: "blocked" });
      }
    }
    await markSessionLimited(s.id, accountId, at);
  }
}
