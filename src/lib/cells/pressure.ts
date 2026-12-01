/**
 * A session stalled for memory (AFK-3602). Held past `memory.high` with its
 * swap share full, a pod can sit in D state at most of its full memory
 * pressure and never be killed: slowed for a while is fine, frozen is a lost
 * session by another name. Its runner reports its container's full pressure
 * once a minute (`readMemoryPressure`), and here the hub keeps each
 * session's run of high readings, in memory, as `cluster.ts` keeps its use.
 * A run that lasts {@link PRESSURE_HOLD_MS} is a move, as an eviction for
 * memory is; so is a runner lost while its last reading was high, since a
 * frozen pod takes its runner's reports with it.
 */

/** Full memory pressure over sixty seconds, in percent, at or above which a session is stalled. */
export const PRESSURE_FULL_PCT = 50;
/** How long a session stays stalled before it is moved. */
export const PRESSURE_HOLD_MS = 10 * 60_000;
/** A gap between readings longer than this ends a run: a report missed says nothing either way. */
export const PRESSURE_GAP_MS = 3 * 60_000;

interface Run {
  /** The first high reading of this run. */
  since: number;
  /** The last reading, high or not. */
  at: number;
  pct: number;
}

const g = globalThis as unknown as { __afkSessionPressure?: Map<string, Run> };
const runs = (g.__afkSessionPressure ??= new Map());

/** A stalled session's move: since when, and how stalled at the last reading. */
export interface Stalled {
  since: number;
  at: number;
  pct: number;
}

/**
 * A runner's reading of its session's full pressure (`fullAvg60`), as its
 * report carries it. Returns the run where it has now lasted
 * {@link PRESSURE_HOLD_MS}, and forgets it, so one run moves once.
 */
export function notePressure(sessionId: string, fullAvg60: number, at = Date.now()): Stalled | null {
  const held = runs.get(sessionId);
  // A runner's readings are dropped once it has stopped reporting, so the map holds only live sessions.
  for (const [id, r] of runs) if (id !== sessionId && at - r.at > PRESSURE_GAP_MS) runs.delete(id);
  if (fullAvg60 < PRESSURE_FULL_PCT) {
    runs.delete(sessionId);
    return null;
  }
  const since = held && held.pct >= PRESSURE_FULL_PCT && at - held.at <= PRESSURE_GAP_MS ? held.since : at;
  if (at - since >= PRESSURE_HOLD_MS) {
    runs.delete(sessionId);
    return { since, at, pct: fullAvg60 };
  }
  runs.set(sessionId, { since, at, pct: fullAvg60 });
  return null;
}

/**
 * Whether a session whose runner was lost at `lostAt` was stalled as it
 * went: its last reading high, and recent. Forgets it, so the loss moves once.
 */
export function stalledAtLoss(sessionId: string, lostAt: number): Stalled | null {
  const held = runs.get(sessionId);
  if (!held || held.pct < PRESSURE_FULL_PCT || lostAt - held.at > PRESSURE_GAP_MS) return null;
  runs.delete(sessionId);
  return { since: held.since, at: held.at, pct: held.pct };
}

/** A stalled session as its moved line gives the kubelet's words for an eviction: how stalled, and for how long. */
export function stalledWords(s: Stalled, lost = false): string {
  const minutes = Math.max(1, Math.round((s.at - s.since) / 60_000));
  const pct = Math.round(s.pct);
  return lost ? `full at ${pct}% when its runner went silent` : `full at ${pct}% for ${minutes} min`;
}

/** Forget every session's readings: for tests. */
export function forgetPressure(): void {
  runs.clear();
}
