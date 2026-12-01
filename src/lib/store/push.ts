import type { PgDb } from "./connection";
import type { PushDevice } from "../domain/activity";

interface PushRow {
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  created_at: string;
  person_id: string | null;
}

const toDevice = (r: PushRow): PushDevice => ({
  endpoint: r.endpoint,
  p256dh: r.p256dh,
  auth: r.auth,
  label: r.label,
  createdAt: r.created_at,
  personId: r.person_id,
});

/**
 * The browsers that asked to be told when a session needs a human.
 *
 * Keyed by endpoint because that is what identifies a subscription to
 * everyone: the browser mints it, the push service routes on it, and a
 * re-subscribe on the same device returns the same one — so upsert is the
 * right write and there is nothing else to reconcile against.
 */
export function makePush(db: PgDb) {
  return {
    async listPushDevices(): Promise<PushDevice[]> {
      const rows = (await db
        .prepare("SELECT * FROM push_subscriptions ORDER BY created_at")
        .all()) as PushRow[];
      return rows.map(toDevice);
    },

    async savePushDevice(endpoint: string, p256dh: string, auth: string, label: string, personId: string | null = null): Promise<void> {
      await db.prepare(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, person_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, person_id = excluded.person_id`,
      ).run(endpoint, p256dh, auth, label, personId);
    },

    /** Also how a dead subscription is reaped: the push service 404s or 410s. */
    async deletePushDevice(endpoint: string): Promise<void> {
      await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
    },
  };
}

export type Push = ReturnType<typeof makePush>;
