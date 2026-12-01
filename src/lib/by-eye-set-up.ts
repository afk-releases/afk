import { byEyeSetUpTurnEnd } from "./store/bound/by-eye";
import type { ByEyeCheck, ByEyeSetUpState } from "./domain/activity";

/**
 * Where the UX manager's set-up of a device check stands (AFK-11897), read
 * by the Inbox's row and the check's pane alike, below `by-eye.ts` so the
 * Inbox's read never loads the presses and the wakes they tell.
 */

/**
 * How long a press waits for the UX manager's stamp before its item comes
 * back saying it wasn't set up (AFK-11897), where no turn end has said so
 * first: a wake that never came up, or a turn that never ends. The role's
 * recorded wakes on its five presses before this (25 and 29 Nov 2026)
 * stamped 9 to 119 s after the press, and the turn holding each press ran
 * 218 to 1,216 s before it ended; 30 minutes is past the longest such turn,
 * so the bound never cuts off a turn that could still stamp.
 */
export const BY_EYE_SET_UP_BOUND_MS = 30 * 60_000;

/**
 * Where the UX manager's set-up of a check stands (AFK-11897), from its
 * stamps, the turn end its session recorded after the press (`turnEnd`),
 * and the bound: null where its steps set it up, or nobody asked and
 * nothing was stamped.
 */
export function setUpStateOf(
  check: Pick<ByEyeCheck, "setUp" | "setUpAskedAt" | "setUpAt">,
  turnEnd: string | null,
  now: Date,
): ByEyeSetUpState | null {
  if (check.setUp === "steps") return null;
  if (stampedSincePress(check)) return { state: "ready", at: check.setUpAt! };
  if (!check.setUpAskedAt) return null;
  return pressState(check.setUpAskedAt, turnEnd, now);
}

/** Whether the UX manager stamped the check after its newest press, or with none. */
function stampedSincePress(check: Pick<ByEyeCheck, "setUpAskedAt" | "setUpAt">): boolean {
  if (!check.setUpAt) return false;
  return !check.setUpAskedAt || check.setUpAt >= check.setUpAskedAt;
}

/**
 * A press not yet stamped: being set up until its turn ends or the bound
 * passes, whichever comes first, and not set up from that moment on, so the
 * moment never moves once either has come.
 */
function pressState(askedAt: string, turnEnd: string | null, now: Date): ByEyeSetUpState {
  const bound = Date.parse(askedAt) + BY_EYE_SET_UP_BOUND_MS;
  if (turnEnd && Date.parse(turnEnd) < bound) return { state: "not_set_up", at: turnEnd };
  return now.getTime() >= bound ? { state: "not_set_up", at: new Date(bound).toISOString() } : { state: "being_set_up", at: askedAt };
}

/**
 * Where a check's set-up stands now (AFK-11897): a press not yet stamped
 * costs one read, of the turn end after it, inside the bound and past it
 * alike, so a set-up its turn ended keeps that moment once the bound passes;
 * any other check reads nothing.
 */
export async function byEyeSetUpNow(check: Pick<ByEyeCheck, "id" | "setUp" | "setUpAskedAt" | "setUpAt">, now: Date = new Date()): Promise<ByEyeSetUpState | null> {
  const first = setUpStateOf(check, null, now);
  if (!first || first.state === "ready") return first;
  return setUpStateOf(check, await byEyeSetUpTurnEnd(check.id, check.setUpAskedAt!), now);
}
