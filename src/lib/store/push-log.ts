import { randomUUID } from "node:crypto";
import { prepareQuietly, type PgDb } from "./connection";
import type { PushLogEntry } from "../domain/activity";

interface PushLogRow {
  id: string;
  at: string;
  kind: PushLogEntry["kind"];
  sent: boolean;
  reason: PushLogEntry["reason"];
  tag: string | null;
  title: string | null;
  url: string | null;
  session_id: string | null;
  person_id: string | null;
  keys: string[] | string | null;
  coalesced: boolean;
  devices: PushLogEntry["devices"] | string;
  error: string | null;
}

const json = <T>(v: T | string): T => (typeof v === "string" ? JSON.parse(v) : v);

const toEntry = (r: PushLogRow): PushLogEntry => ({
  id: r.id,
  at: r.at,
  kind: r.kind,
  sent: r.sent,
  reason: r.reason,
  tag: r.tag,
  title: r.title,
  url: r.url,
  sessionId: r.session_id,
  personId: r.person_id,
  keys: r.keys === null ? null : json(r.keys),
  coalesced: r.coalesced,
  devices: json(r.devices),
  error: r.error,
});

/**
 * Every push afk sent or withheld (AFK-456): one row each, kept for good,
 * outliving its session and its Inbox items, so whether a push reached a
 * device can be read afterwards. Nothing on screen reads it.
 *
 * Its writes are quiet (`prepareQuietly`): the Inbox push tick writes here,
 * and runs on nudges.
 */
export function makePushLog(db: PgDb) {
  const insert = prepareQuietly(
    db,
    `INSERT INTO push_log (id, at, kind, sent, reason, tag, title, url, session_id, person_id, keys, coalesced, devices, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?::jsonb, ?)`,
  );
  const since = db.prepare("SELECT * FROM push_log WHERE at >= ? ORDER BY at, id");
  return {
    async recordPush(entry: Omit<PushLogEntry, "id">): Promise<void> {
      await insert.run(
        randomUUID(),
        entry.at,
        entry.kind,
        entry.sent,
        entry.reason,
        entry.tag,
        entry.title,
        entry.url,
        entry.sessionId,
        entry.personId,
        entry.keys === null ? null : JSON.stringify(entry.keys),
        entry.coalesced,
        JSON.stringify(entry.devices),
        entry.error,
      );
    },

    async listPushLog(fromIso: string): Promise<PushLogEntry[]> {
      return ((await since.all(fromIso)) as PushLogRow[]).map(toEntry);
    },
  };
}

export type PushLog = ReturnType<typeof makePushLog>;
