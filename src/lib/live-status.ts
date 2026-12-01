import { storedCardCounts } from "./deferred-questions";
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
  ): Promise<(HarnessSession & { rest: SessionRest | null; asks: number })[]> {
    // Asked once per call, not per row, and only where there are rows; a
    // caller that already counted the stored cards for its request hands them
    // over, so a request reads them once (AFK-721).
    const asks = given ?? (sessions.length > 0 ? await storedCardCounts() : new Map<string, number>());
    return sessions.map((s) => {
      const live = liveSessions.get(s.id);
      // Why it stopped rides beside the status it belongs to (AFK-266): both
      // are facts about a process, and a row carrying one without the other
      // is a surface that can only read `idle`. Its stored cards ride with
      // them (AFK-593), since `needsYou` reads all three.
      return { ...s, status: live?.status ?? "ended", rest: live?.rest ?? null, asks: asks.get(s.id) ?? 0 };
    });
  }
}

export const liveStatus = new LiveStatus();
