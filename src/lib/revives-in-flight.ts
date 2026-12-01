/**
 * Sessions a lost runner's revive (`SessionRevives.reviveDied`, AFK-3979) is
 * still bringing back, counted so an earlier revive's end can't unmark a
 * later one. On `globalThis`, beside the live map (AFK-800): instrumentation
 * and the route handlers are separate bundles holding separate copies of a
 * module. Their rows read `error` meanwhile: a Verify round on one waits for
 * the revive rather than lapsing, the ready sweep holds a due revive of one
 * so the lost revive tells what it is owed after the words of the loss, and
 * a peer's message saved for one says so (AFK-9330). A leaf, so any module
 * reads it without importing the revives.
 */
const g = globalThis as unknown as { __afkRevivesInFlight?: Map<string, number> };
const revivesInFlight = (g.__afkRevivesInFlight ??= new Map<string, number>());

/** Mark a session's revive in flight. */
export function markReviving(sessionId: string): void {
  revivesInFlight.set(sessionId, (revivesInFlight.get(sessionId) ?? 0) + 1);
}

export function unmarkReviving(sessionId: string): void {
  const n = (revivesInFlight.get(sessionId) ?? 1) - 1;
  if (n > 0) revivesInFlight.set(sessionId, n);
  else revivesInFlight.delete(sessionId);
}

/** Whether a lost runner's revive is still bringing this session back. */
export function isReviving(sessionId: string): boolean {
  return revivesInFlight.has(sessionId);
}

/** Whether any is in flight: a reader of many todos asks this first, and reads no Do rows where none is. */
export function anyReviving(): boolean {
  return revivesInFlight.size > 0;
}
