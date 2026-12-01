import { macJobsOfSession } from "./store/bound/macs";
import { getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { SIM_SET_UNUSED_MS } from "./simulators";

/**
 * Which of a Mac's lease users can go (AFK-1005). A session's simulators are
 * leased from the Mac service (AFK-646), each in a device set and a user of
 * its own on the Mac that holds it; the Mac's agent names those sessions in
 * its hello, and afk answers with the ones that can never come back, whose
 * users it deletes. The host simulator sweeps that served sessions run as
 * Mac processes (AFK-550, AFK-611) went with AFK-2282.
 */

/** Not ended or errored: the session's process may be up, so its set is left alone. */
const LIVE = new Set(["starting", "running", "awaiting_permission", "idle", "retrying", "compacting"]);

/** What `leaseSessionsGone` reads of a session — the suite scripts it. */
export interface LeaseWorld {
  /** The session is gone for good: its todo has closed. */
  final: (sessionId: string) => Promise<boolean>;
  /** The session may be using its set right now. */
  live: (sessionId: string) => Promise<boolean>;
}

/**
 * The session as this server holds it live, if it does (AFK-726): its status
 * and what it is, with no read of its row. A session not live here — ended,
 * or a runner not yet adopted after a restart — is read from the store.
 */
async function liveHere(sessionId: string) {
  const { liveSessions } = await import("./live-sessions");
  const live = liveSessions.get(sessionId);
  return live ? { status: live.status, known: await live.identity() } : undefined;
}

const machineSessions: LeaseWorld = {
  final: async (sessionId) => {
    const session = (await liveHere(sessionId))?.known ?? (await getSession(sessionId));
    if (!session) return true;
    return session.altitude === "todo" && (await getTodo(session.attachId))?.state === "closed";
  },
  // A set with a lease up is the Mac service's (AFK-646), whatever its
  // session's process is doing: a script's lease outlives no process.
  live: async (sessionId) =>
    LIVE.has((await liveHere(sessionId))?.status ?? (await getSession(sessionId))?.status ?? "ended") ||
    (await macJobsOfSession(sessionId)).some((j) => j.kind === "simulator" && ["queued", "running", "leased"].includes(j.state)),
};

/**
 * Of the sessions a Mac holds a lease user for (AFK-1005), those that can
 * never come back: not live, and ended for good or unused for a week. Its
 * agent deletes their users.
 */
export async function leaseSessionsGone(
  sessions: { sessionId: string; usedAt: number }[],
  world: LeaseWorld = machineSessions,
  now = Date.now(),
): Promise<string[]> {
  const gone: string[] = [];
  for (const { sessionId, usedAt } of sessions) {
    if (await world.live(sessionId)) continue;
    if ((await world.final(sessionId)) || now - usedAt >= SIM_SET_UNUSED_MS) gone.push(sessionId);
  }
  return gone;
}
