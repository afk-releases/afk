/**
 * Whether this process serves what the door sends it (AFK-5772). The door
 * reaches a hub's leader through the EndpointSlice the leader writes with its
 * pod's address (`leader-slice.ts`), and a container restarted in place
 * keeps that address. So until a process leads and has taken over, every
 * request that reaches it is answered at once with a 503 its sender retries,
 * whatever the slice says: a runner says hello again, a cell agent polls
 * again, a browser asks again. Kept apart from `leader.ts`, which loads the
 * store, so the gate in `proxy.ts` reads it for nothing.
 *
 * But a warm standby the departing leader points the door at holds what
 * reaches it until it leads and serves (AFK-8527, `hold`), so a handover
 * answers nobody 503: the request then meets the whole gate as it would
 * have at the leader, and is turned away only past `HOLD_MS` or past
 * `HOLD_MAX` held at once. The hold reads this process's own standing,
 * never the request.
 *
 * Off unless `AFK_LEADER_LEASE=1`, as the lease is: a Mac, a rehearsal tier
 * or a copy serves everything. With the lease on, a process that hasn't
 * stood for it yet serves nothing either.
 */

/** This process's standing for leader, as `standForLeader` in `leader.ts` hands it back. */
export interface Leadership {
  leading(): boolean;
  /** Whether it leads and its takeover has finished: until then it serves the door nothing (AFK-5772). */
  serving(): boolean;
  /** When this process took the lease, or null while it stands by. */
  since(): number | null;
  /**
   * Hold a request the door sent until this process serves (AFK-8527): a
   * promise of whether it serves now, or null where it holds nothing (it
   * isn't a warm standby or a leader handed the lease, it is stopping, or
   * `HOLD_MAX` are held already), so the gate answers at once.
   */
  hold?(): Promise<boolean> | null;
}

const g = globalThis as unknown as { __afkLeadership?: Leadership };

/** This process's standing, once `register` has stood it for leader; null where the lease is off. */
export function leadership(): Leadership | null {
  return g.__afkLeadership ?? null;
}

export function setLeadership(standing: Leadership): void {
  g.__afkLeadership = standing;
}

/** Why this process turns the door's requests away, or null where it serves them. */
export function notServing(standing: Leadership | null = leadership(), leaseOn = process.env.AFK_LEADER_LEASE === "1"): string | null {
  if (!leaseOn) return null;
  if (standing?.serving()) return null;
  if (standing?.leading()) return "this server is taking over as leader and serves nothing until it has";
  return "this server is standing by and serves nothing: the leader does";
}

/**
 * Why this process turns a request the door sent away, or null where it
 * serves it: `notServing`, after holding the request where this process
 * holds (AFK-8527). Every port the door reaches asks it first: the board's
 * gate (`proxy.ts`), the side port's upgrades and the designs origin.
 */
export async function admitted(standing: Leadership | null = leadership(), leaseOn = process.env.AFK_LEADER_LEASE === "1"): Promise<string | null> {
  const away = notServing(standing, leaseOn);
  if (!away) return null;
  const held = standing?.hold?.() ?? null;
  if (!held) return away;
  await held;
  return notServing(standing, leaseOn);
}

/** Seconds a turned-away sender waits before asking again: the standby's own poll of the lease. */
export const RETRY_AFTER_S = 1;
