import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Statements that go down a connection of their own, past the pool
 * (AFK-6139): the hub's lease, its release and a pod's presence
 * (`leases.ts`). Each renewal of the lease is a statement, and a leader
 * whose renewal waited in the dispatcher's queue behind a takeover's, the
 * clocks' and the live sessions' statements lost its lease with its thread
 * free (`leader.ts`). So the driver sends a statement made inside `aside`
 * down one connection that nothing else in the process uses
 * (`dispatch.ts`'s `ASIDE`), never queued behind the pool's.
 *
 * Only the statements `fn` itself sends are aside: the caller's own chain
 * goes back to the pool once `fn` settles. On `globalThis`, as the request
 * note is, since Next loads this module once per bundle.
 */
const g = globalThis as unknown as { __afkAsideV1?: AsyncLocalStorage<true> };
const scope = (g.__afkAsideV1 ??= new AsyncLocalStorage<true>());

/** Run `fn` with its statements sent down the connection of its own. */
export function aside<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run(true, fn);
}

/** Whether the statement being sent now was made inside `aside`. */
export function inAside(): boolean {
  return scope.getStore() === true;
}
