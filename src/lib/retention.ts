import type { ClockSpec } from "./clock";
import { deleteTranscript, listTranscripts } from "./cells/transcripts";
import { log } from "./log";

/**
 * The record's retention (AFK-1063): how many whole months of the record an
 * installation keeps, the setting `record_retention_months`. Unset, which is
 * the default, nothing is dropped: the line reads its own history to answer
 * questions and to improve, so forgetting is an installation's choice, made
 * by a person in Settings (a held setting on a hub, `held-settings.ts`).
 *
 * Set to N, the daily sweep keeps this month and the N before it, and drops:
 * - each of `session_events`' monthly partitions that ended before then,
 *   whole (`store/retention.ts`), never a DELETE that scans (ADR 0048);
 * - each uploaded CLI log last written before then, of a session that can no
 *   longer be revived: one on a todo that has closed, or with no row left.
 *   A parked or resting Do, an exploration and a role keep theirs, since a
 *   revive resumes from it;
 * - the gateway log's full rows before then (`gateway/sweep.ts`), though
 *   never inside the gateway's own window floor of 90 days, and never its
 *   daily counts;
 * - the script output kept on each click op run that ended before then
 *   (AFK-11889), blanked while the run, its state and its lines stay.
 *
 * Sessions, todos and every other row are kept, `session_moves` among them:
 * a session's status moves (AFK-5795) outlive the partition their events
 * were in, a narrow row each, and go only with their session. The least it
 * may be is 3 months, so nothing inside the 90 days transcript review reads
 * (AFK-1003) is ever dropped.
 */

export const RETENTION_SETTING = "record_retention_months";
export const RETENTION_MIN_MONTHS = 3;
export const RETENTION_MAX_MONTHS = 120;
/** The floor no retention cuts the gateway log below: the Security standard's 90 days of rows. */
export const RETENTION_FLOOR_DAYS = 90;

const DAY_MS = 24 * 3600_000;

/** A stored value, read as months: null for keep everything, and for anything out of range. */
export function retentionMonthsOf(v: string | null | undefined): number | null {
  if (v == null || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return n >= RETENTION_MIN_MONTHS && n <= RETENTION_MAX_MONTHS ? n : null;
}

export async function retentionMonths(): Promise<number | null> {
  const { getSetting } = await import("./store/bound/settings");
  return retentionMonthsOf(await getSetting(RETENTION_SETTING));
}

/** The start of the oldest month kept: the first of the month N months before this one, UTC. */
export function retentionCutoff(months: number, now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1));
}

/**
 * Where retention cuts the gateway log's full rows, or null where it keeps
 * everything: its cutoff, but never later than the floor.
 */
export async function gatewayRetentionBefore(now: Date = new Date()): Promise<Date | null> {
  const months = await retentionMonths();
  if (months === null) return null;
  const floor = now.getTime() - RETENTION_FLOOR_DAYS * DAY_MS;
  return new Date(Math.min(retentionCutoff(months, now).getTime(), floor));
}

export interface RetentionSwept {
  months: number | null;
  /** The partitions dropped, by name. */
  dropped: string[];
  /** Transcripts deleted. */
  transcripts: number;
  /** Click op runs whose kept output was blanked. */
  outputs: number;
}

/** One pass: nothing at all while the setting is unset. */
export async function sweepRecord(now: Date = new Date()): Promise<RetentionSwept> {
  const months = await retentionMonths();
  const swept: RetentionSwept = { months, dropped: [], transcripts: 0, outputs: 0 };
  if (months === null) return swept;
  const cutoff = retentionCutoff(months, now);
  const db = { ...(await import("./store/bound/retention")) };

  for (const month of await db.listEventMonths()) {
    if (new Date(month.to) > cutoff) continue;
    try {
      await db.dropEventMonth(month.name);
      swept.dropped.push(month.name);
    } catch (e) {
      // A lock it waited too long for: tomorrow's pass tries again.
      log.warn("record-retention", `${month.name} was not dropped: ${(e as Error).message}`);
    }
  }

  const old = (await listTranscripts()).filter((t) => t.writtenAt < cutoff);
  const ids = [...new Set(old.map((t) => t.sessionId))];
  // Not revivable: on a todo that has closed, or with no row left.
  const revivable = await db.revivableSessions(ids);
  for (const t of old) {
    if (revivable.has(t.sessionId)) continue;
    await deleteTranscript(t.sessionId, t.cliSessionId);
    swept.transcripts++;
  }
  swept.outputs = await db.blankClickOpOutputs(cutoff);
  return swept;
}

const RETENTION_SWEEP_MS = DAY_MS;
/** The sweep's clock: at once, then daily. Retention is in months, and nothing waits on it. */
export const recordRetentionClock: ClockSpec = {
  name: "record retention sweep",
  everyMs: RETENTION_SWEEP_MS,
  first: "now",
  tick: async () => {
    const s = await sweepRecord();
    if (s.dropped.length + s.transcripts + s.outputs > 0) {
      log.info("retention", `record retention (${s.months} months): dropped ${s.dropped.join(", ") || "no month"}, ${s.transcripts} CLI log${s.transcripts === 1 ? "" : "s"}, ${s.outputs} click op run output${s.outputs === 1 ? "" : "s"}`);
    }
  },
};
