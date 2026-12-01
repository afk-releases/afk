/**
 * The runners a restarted server spared, and the grace each has to say hello
 * and be adopted (AFK-659, AFK-705): a leaf below the session manager and
 * the boot sweep, which both read it (AFK-5220, cutting the load cycle the
 * two made).
 */

/**
 * How long a runner still running at boot has to say hello and be adopted
 * before its row is reconciled like any other (AFK-659). Its hellos come at
 * most ten seconds apart, and within about two once any route refuses it
 * with a 409, as a pulling runner's inbox poll does at once (AFK-11118).
 */
export const ADOPT_GRACE_MS = 30_000;

/**
 * How long the grace runs on while no machine has reached this server at
 * all (AFK-5764): a leader that took over while the route to it was down,
 * as when its node was being drained, hears nobody, and that is not every
 * runner having died. Once one does the route is up, and the spared runners
 * have {@link ADOPT_GRACE_MS} from then to say hello.
 */
export const ADOPT_DEAF_MS = 10 * 60_000;

/**
 * The runners this boot spared, when it spared them, and when the first
 * machine reached it since (null until one has) — on `globalThis`, as every
 * clock `instrumentation.ts` starts is, so a dev recompile re-running
 * `register()` replaces it rather than leaving a second.
 */
const pending = globalThis as unknown as { __afkAdoptPending?: { ids: string[]; since: number; heard: number | null } };

/** Record the runners spared at boot (AFK-705); an empty list has settled at once. */
export function spareForAdoption(ids: string[], now = Date.now()): void {
  pending.__afkAdoptPending = ids.length > 0 ? { ids, since: now, heard: null } : undefined;
}

/**
 * A machine reached this server (AFK-5764): a runner's hello, or a cell
 * agent's poll, which comes through the same door as its runners, so the
 * route to it is up. Only the first since boot counts.
 */
export function routeHeard(now = Date.now()): void {
  const p = pending.__afkAdoptPending;
  if (p && p.heard === null) p.heard = now;
}

/**
 * When the spared runners' grace runs out, or null where nothing is spared:
 * {@link ADOPT_GRACE_MS} after the first machine since boot reached it, and
 * {@link ADOPT_DEAF_MS} after boot while none has.
 */
export function adoptionDeadline(): number | null {
  const p = pending.__afkAdoptPending;
  if (!p) return null;
  if (p.heard === null) return p.since + ADOPT_DEAF_MS;
  return p.heard + ADOPT_GRACE_MS;
}

/** Whether nothing has reached this server since boot, though runners were spared: what the boot sweep's log says while it waits. */
export function adoptionUnheard(): boolean {
  return pending.__afkAdoptPending?.heard === null;
}

/**
 * Whether adoption has settled since boot (AFK-705): every runner spared has
 * been adopted — it is in `liveIds` — or its grace has run out. Until then
 * the live list is short of the Dos those runners hold, and the ready sweep
 * starts and revives nothing on it. Usually one hello, about two seconds.
 * A recompile's second boot sweep spares the runners already adopted, so it
 * settles at once.
 */
export function adoptionSettled(liveIds: Iterable<string>, now = Date.now()): boolean {
  const p = pending.__afkAdoptPending;
  if (!p) return true;
  const live = new Set(liveIds);
  if (now < adoptionDeadline()! && p.ids.some((id) => !live.has(id))) return false;
  pending.__afkAdoptPending = undefined;
  return true;
}

/**
 * Whether this session's runner was spared at boot and is still inside its
 * grace (AFK-800): not live here yet, but coming back, so no other Do may
 * start on its todo meanwhile.
 */
export function awaitingAdoption(sessionId: string, now = Date.now()): boolean {
  const p = pending.__afkAdoptPending;
  return !!p && now < adoptionDeadline()! && p.ids.includes(sessionId);
}
