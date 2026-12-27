import type { AlertGroupState, AlertGroupStateRow } from "./store/alert-poll";

/**
 * The alert poll's persistence and dedup rules (AFK-350), pure and separate
 * from `alert-poll-sweep.ts` so `read_alerts` (`tools/ops-manager.ts`) can
 * share them without importing the sweep — which pulls in
 * `session-manager.ts`, which imports the tool modules back, a cycle this
 * module has no part of.
 */

/**
 * Ten minutes, or two consecutive bad reads, whichever comes first — the
 * todo's own "two consecutive polls, or longer than a restart takes".
 * One client product's provisioning-reload failure self-healed in about ten seconds;
 * ten minutes is comfortably past any pod restart or rollout. Two
 * consecutive reads are two samples, not two polls: a poll that reads the
 * sample the last one read, by its details' `readAt`, leaves the streak where
 * it was (`recordAlertReading`, AFK-10153), so a sweep's one sample taken
 * mid-rollout no longer passes on its own. Kept as two separate conditions
 * because a hand-triggered extra poll, a sweep slower than the poll, or a
 * cadence change later can make them diverge, and the todo asks for both.
 */
export const ALERT_PERSISTENCE_MS = 10 * 60 * 1000;

/** A bad reading counts once it has held. Stateless over the row, so changing the threshold is a constant, never a migration. */
export function isPersistentBad(row: AlertGroupStateRow, now: Date): boolean {
  if (row.state !== "bad") return false;
  if (row.consecutiveBadReads >= 2) return true;
  if (!row.firstBadAt) return false;
  return now.getTime() - Date.parse(row.firstBadAt) >= ALERT_PERSISTENCE_MS;
}

/**
 * "A group already woken and unchanged does not wake again; a change of
 * state does" — a comparison between what the last poll read and what the
 * ops manager was last actually told, not a threshold on either alone. A
 * bad reading must first persist; a recovery is told as soon as it is read,
 * since the risk persistence guards against (a transient reading as a false
 * alarm) has no mirror on the way back to ok.
 */
export function needsWake(row: AlertGroupStateRow, now: Date): boolean {
  if (isPersistentBad(row, now)) return row.lastWokenState !== "bad";
  if (row.state === "ok") return row.lastWokenState === "bad";
  return false;
}

/**
 * A wake is delivered once the session it started reads the alerts
 * (AFK-4468). One whose session ended first — an error before its first
 * turn, a runner a restart took — is lost: the group's `wokenSessionId`
 * still names a session that is no longer live, and the next tick sends it
 * again, as it would a change nobody was told of.
 */
export function wakeLost(row: AlertGroupStateRow, ended: (sessionId: string) => boolean): boolean {
  return row.wokenSessionId !== null && ended(row.wokenSessionId);
}

/**
 * The session a group's word goes to first, whatever its context (AFK-8902):
 * where the word is the recovery of a bad that was told, not sent again after
 * a lost wake, and the session told of the bad is still live, that session is
 * working the episode and hears its end, rather than a fresh one woken beside
 * it past `ROLE_WARM_CONTEXT`. Null otherwise, so the word takes the role's
 * usual route: a bad, a lost resend, or a recovery whose bad's session ended.
 */
export function recoveryHearer(row: AlertGroupStateRow, lost: boolean, ended: (sessionId: string) => boolean): string | null {
  const told = lost ? null : toldOfRecoveredBad(row);
  return told && !ended(told) ? told : null;
}

/** The session told of a group's bad, where the group reads ok again and the bad was the last word told; null otherwise. */
export function toldOfRecoveredBad(row: AlertGroupStateRow): string | null {
  if (row.state !== "ok") return null;
  return row.lastWokenState === "bad" ? row.toldSessionId : null;
}

/**
 * Whether the session told of an episode's bad worked all of it (AFK-11509):
 * no end's last write came within `writeMs` before the session started or
 * after, since an end falls up to one write after the last row it wrote.
 * `endsLastAt` are the last writes of the ends found since `startedAt` less
 * `writeMs`, so an end after the start is always among them.
 */
export function episodeWorked(startedAt: string, endsLastAt: string[], writeMs: number): boolean {
  const start = Date.parse(startedAt);
  return endsLastAt.every((at) => Date.parse(at) + writeMs <= start);
}

/**
 * Whether the session told of an episode's bad, wherever it started, ended
 * its last turn once the episode's last end could be read, a write past that
 * end's last row (AFK-13281). `endsLastAt` are the episode's ends' last
 * writes; with none, or no turn ended, it heard nothing.
 */
export function turnHeardEnds(turnEndedAt: string | null, endsLastAt: string[], writeMs: number): boolean {
  if (turnEndedAt === null) return false;
  if (endsLastAt.length === 0) return false;
  return Math.max(...endsLastAt.map(Date.parse)) + writeMs <= Date.parse(turnEndedAt);
}

/**
 * What a wake marks a group as having been sent. A lost wake for `bad` is
 * sent again as `bad` however the group reads now, so the ops manager hears
 * that it went bad (state ok beside `lastWokenState` bad), and the next tick
 * tells the recovery as usual. Otherwise the group's state where it needs a
 * wake, and the state the lost wake carried where only the loss sends it.
 */
export function wakeState(row: AlertGroupStateRow, now: Date, lost: boolean): AlertGroupState {
  if (lost && row.lastWokenState === "bad") return "bad";
  if (needsWake(row, now)) return row.state;
  return row.lastWokenState ?? row.state;
}
