import { storedAsks } from "./deferred-questions";
import type { Actor } from "./domain/jobs";
import type { HarnessSession, SessionRest } from "./domain/sessions";
import { liveSessions } from "./live-sessions";

/**
 * Session rows as the live map sees them (AFK-5219). Apart from the live
 * map's own module, since the stored cards it counts are read through
 * modules that still reach the manager.
 */
class LiveStatus {
  /**
   * Rows as the live map sees them — what every work-item session list should
   * render rather than the stored status.
   *
   * Same reasoning as `listLive`: the table is a lagging record, not a
   * statement of what is running. A row this process owns reports the live
   * object's status (always at least as fresh); one it doesn't reports
   * `ended`, because nothing here can stream, interrupt or answer it — which
   * is exactly what the transcript already tells you in words while the dot
   * beside it claimed otherwise. Reconciling the rows themselves is TODO-56.
   */
  async withLiveStatus(
    sessions: HarnessSession[],
    given?: Map<string, number>,
    givenAskees?: Map<string, Actor>,
  ): Promise<(HarnessSession & { rest: SessionRest | null; asks: number; askee: Actor | null })[]> {
    // Asked once per call, not per row, and only where there are rows; a
    // caller that already counted the stored cards for its request hands them
    // over, so a request reads them once (AFK-721), with the people they
    // name where it read those too (AFK-13950).
    const read = given ? { asks: given, askees: givenAskees ?? new Map<string, Actor>() } : await asksOf(sessions);
    return sessions.map((s) => {
      const live = liveSessions.get(s.id);
      // Why it stopped rides beside the status it belongs to (AFK-266): both
      // are facts about a process, and a row carrying one without the other
      // is a surface that can only read `idle`. Its stored cards ride with
      // them (AFK-593), since `needsYou` reads all three, and the person
      // the oldest of them names, whom it waits on (AFK-13950).
      return {
        ...s,
        status: live?.status ?? "ended",
        rest: live?.rest ?? null,
        asks: read.asks.get(s.id) ?? 0,
        askee: read.askees.get(s.id) ?? null,
      };
    });
  }
}

/** The stored cards' counts and people, read only where there are rows. */
async function asksOf(sessions: HarnessSession[]): Promise<{ asks: Map<string, number>; askees: Map<string, Actor> }> {
  return sessions.length > 0 ? await storedAsks() : { asks: new Map(), askees: new Map() };
}

export const liveStatus = new LiveStatus();
