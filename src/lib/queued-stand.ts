import { holdLine, type Hold } from "./admission";
import { backoffLine, SESSION_STILL_LIVE, VERIFY_READING } from "./answers-queued";
import { boardTimeZone } from "./board-calendar";
import type { Todo } from "./domain/todos";
import { restAtLabel } from "./rest";
import { nextStartTryAt, startBackingOff } from "./start-failure";

/**
 * Where a parked Do whose wait is over stands (AFK-14642), as parts: its
 * change Verify still reading, a session of it still live, a failed
 * revive's backoff, or the admission hold its revive meets. The ready
 * sweep's `queuedReasons` decides it and words it with `standLine`;
 * `read_queue` words it through its cut.
 */
export type QueuedStand = { kind: "verify" } | { kind: "live" } | { kind: "backoff"; at: number; why: string | null } | { kind: "hold"; hold: Hold | null };

/** A Verify reading the todo's change, or a session of it still live, or neither. */
export function liveStand(on: { verifying: Set<string>; live: Set<string> }, todoId: string | undefined): QueuedStand | null {
  if (!todoId) return null;
  if (on.verifying.has(todoId)) return { kind: "verify" };
  return on.live.has(todoId) ? { kind: "live" } : null;
}

/** When a failed start's backoff lets the sweep try the todo again, where it still holds at `now`; else null. */
export function retryAt(todo: Partial<Pick<Todo, "startFailedAt" | "startFailures">>, now: number): number | null {
  const failed = { startFailedAt: todo.startFailedAt ?? null, startFailures: todo.startFailures ?? 0 };
  return startBackingOff(failed, now) ? nextStartTryAt(failed) : null;
}

/** A stand as a queued card's reason says it. */
export function standLine(stand: QueuedStand, now: number): string {
  if (stand.kind === "verify") return VERIFY_READING;
  if (stand.kind === "live") return SESSION_STILL_LIVE;
  if (stand.kind === "backoff") return backoffWords(stand, now);
  return holdLine(stand.hold);
}

/** A failed revive's backoff, as a queued card says it: its failure, and when the sweep tries it again. */
function backoffWords(stand: Extract<QueuedStand, { kind: "backoff" }>, now: number): string {
  return backoffLine(stand.why, restAtLabel(new Date(stand.at).toISOString(), now, boardTimeZone()));
}
