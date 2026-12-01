import { timingSafeEqual } from "node:crypto";
import { runnerOf } from "./store/bound/sessions";
import { hashToken } from "./sign-in";

/**
 * Whether a request's bearer token is a session's runner's (AFK-659): the
 * decider every runner call lets a caller in by. A module of its own (AFK-2214) so `.afk/guardrails.yaml`
 * holds it without holding the rest of `runner-link.ts`.
 *
 * The token a request carries comes back where it is this session's runner's;
 * null otherwise. It matches the hash on the session's runner row, or
 * `liveToken`, the token of the runner link this server holds for the session
 * now, which `runner-link.ts` passes. A runner with no session row is known
 * only to its live link, and only for as long as that link lives; a caller
 * that passes no live token reads the store alone.
 */
export async function authorise(req: Request, sessionId: string, liveToken?: string): Promise<string | null> {
  const bearer = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!bearer) return null;
  // The live link's own token first (AFK-726): every outbox batch, call and
  // memory exchange comes through here, and a link in the map is the
  // session's current runner, so the store is asked only where the token is
  // not the live one's — a runner to adopt, or to send away.
  if (isHeldToken(bearer, liveToken)) return bearer;
  const want = (await runnerOf(sessionId))?.tokenHash ?? (liveToken ? hashToken(liveToken) : undefined);
  if (!want) return null;
  return sameHash(hashToken(bearer), want) ? bearer : null;
}

/**
 * The runner links this server holds, by session (AFK-659): `runner-link.ts`
 * adds a link as it adopts or spawns a runner and drops it as the link
 * retires. On `globalThis`, beside the live sessions, so the proxy, the
 * routes and a dev hot reload all read the one map. Here rather than in
 * `runner-link.ts` (AFK-2837) so the proxy reads it without loading that
 * module's graph, and so a hold catches a change to what counts as held.
 */
export function heldLinks<L extends { token: string }>(): Map<string, L> {
  const g = globalThis as unknown as { __afkRunnerLinks?: Map<string, L> };
  return (g.__afkRunnerLinks ??= new Map<string, L>());
}

/**
 * Whether `bearer` is the token of the runner link this server holds for a
 * session now (AFK-2837), compared in constant time by hash, never by its
 * shape. A link leaves the map as it retires, before the store is written,
 * so a session ended, replaced or stopped by the kill switch is no longer
 * held even while the store refuses. What the gate passes a held runner's
 * hello by, without asking the store, so a held runner is answered through a
 * store outage and never gives up on its server.
 */
export function isHeldToken(bearer: string, liveToken: string | undefined): boolean {
  return !!liveToken && sameHash(hashToken(bearer), hashToken(liveToken));
}

/** Whether `bearer` is the token of the link held for this session now (AFK-2837). */
export function heldRunner(sessionId: string, bearer: string): boolean {
  return isHeldToken(bearer, heldLinks().get(sessionId)?.token);
}

/**
 * The cell token `runnerInCell` last verified for each held link (AFK-2960),
 * by its hash, keyed by the link itself, so a link that retires takes its
 * record with it and a link that replaces it starts with none. Each entry
 * carries the count of forgets it was written under, and a forget only moves
 * the count, so a client moved to another cell voids every record. On
 * `globalThis`, read at every use, since the proxy and the routes each load
 * their own copy of this module.
 */
function heldCells(): { forgets: number; cells: WeakMap<object, { cellHash: string; forgets: number }> } {
  const g = globalThis as unknown as { __afkHeldCells?: { forgets: number; cells: WeakMap<object, { cellHash: string; forgets: number }> } };
  return (g.__afkHeldCells ??= { forgets: 0, cells: new WeakMap() });
}

/** How many times the sessions' cells have been forgotten (AFK-2960): what a cell check started under. */
export function cellsForgotten(): number {
  return heldCells().forgets;
}

/** A client moved (AFK-2960): every held link's verified cell is voided, so its next hello asks the store. */
export function forgetHeldCells(): void {
  heldCells().forgets++;
}

/**
 * Record that `runnerInCell` found the cell with this token serving this
 * session's client (AFK-2960), where `bearer` is the token of the link held
 * for it now and no forget has come since the check began. Synchronous, so
 * nothing moves between the compare and the write.
 */
export function rememberCell(sessionId: string, bearer: string, cellToken: string, since: number): void {
  const held = heldCells();
  const link = heldLinks().get(sessionId);
  if (held.forgets !== since || !link || !isHeldToken(bearer, link.token)) return;
  held.cells.set(link, { cellHash: hashToken(cellToken), forgets: since });
}

/**
 * On a hub (AFK-2960): whether `bearer` is the token of the link held for
 * this session now, and `cellToken` the one `runnerInCell` last verified for
 * that link, each compared in constant time by hash. What the gate passes a
 * held runner's hello by on a hub's machines route, without the store, so a
 * pod runner is answered through a store outage and the cell that serves its
 * client is still the only one it is taken from.
 */
export function heldInCell(sessionId: string, bearer: string, cellToken: string | null): boolean {
  if (!cellToken) return false;
  const link = heldLinks().get(sessionId);
  if (!link || !isHeldToken(bearer, link.token)) return false;
  const held = heldCells();
  const record = held.cells.get(link);
  return !!record && record.forgets === held.forgets && sameHash(hashToken(cellToken), record.cellHash);
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
