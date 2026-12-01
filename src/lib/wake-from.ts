import { AsyncLocalStorage } from "node:async_hooks";
import { tickingNow, type Ticking } from "./clock";

/**
 * Which clock a role wake comes from, and whether that clock's wake is
 * quiet on the tier (AFK-2459): below `role-wakes.ts`, which holds a word
 * for a turn end inside `heldFrom`, so a module that only asks whether a
 * wake is quiet loads no role wakes.
 */

const g = globalThis as unknown as { __afkHeldFrom?: AsyncLocalStorage<Ticking | null> };

/**
 * The clock a held word was said from (AFK-2459): its run at the session's
 * turn end is no longer inside that clock's tick, so `holdForTurnEnd`
 * carries the clock there, and the wake it may make is still that clock's.
 */
export const heldFrom = (g.__afkHeldFrom ??= new AsyncLocalStorage<Ticking | null>());

/** The clock a role wake made now comes from, or null for a person's act, a Do's, or a route's. */
export function wakeFrom(): Ticking | null {
  return heldFrom.getStore() ?? tickingNow();
}

/**
 * The clock whose role wake starts no session (AFK-2459), or null where the
 * wake goes ahead. On the integration tier (`AFK_TIER=1`) nothing starts a
 * session by itself: a wake a clock's tick makes is recorded instead, unless
 * the clock only carries a person's or a Do's act forward (`carriesActs`).
 * `AFK_TIER_WAKES=1` switches waking on for a tier of a Do's own, never the
 * shared one, so a Do can prove a wake there.
 *
 * The four cases (Verification standard rule 2.21): a wake inside a clock's
 * tick is that clock's, and quiet; a word held for a role's turn end keeps
 * the clock that held it (`heldFrom`); a route's or a session's own work is
 * no clock's, and wakes; and work a tick starts and doesn't await reads as
 * no clock once the tick has settled, so it wakes too. The lander's
 * `void checkDrift` is such work. It never runs on the tier, whose seeded
 * repos have no git of record (`autoPush` with a `remoteUrl`); a repo given
 * one there would wake the ops manager for a stray write.
 */
export function tierWakeQuiet(from: Ticking | null = wakeFrom()): Ticking | null {
  if (process.env.AFK_TIER !== "1" || process.env.AFK_TIER_WAKES === "1") return null;
  return from && !from.carriesActs ? from : null;
}

/** How long `tell` waits for another wake of a role to bring it up: 20 × 250ms. */
export const WAKE_WAIT_TRIES = 20;
export const WAKE_WAIT_MS = 250;
