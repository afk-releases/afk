import type { PgDb } from "./connection";

/**
 * The primary's replication slots as Postgres keeps them (AFK-14059), for
 * the hub's reading of a replica that has stopped streaming
 * (`../hub-pg-disk.ts`). `pg_replication_slots` is readable by any role, so
 * the board's own connection reads it, where `pg_stat_replication` hides its
 * columns from a role that isn't the walsender's. Only CloudNativePG's
 * physical slots for its replicas are read: `_cnpg_` and the instance's
 * name. `inactive_since` and `invalidation_reason` are Postgres 17's and
 * later, as afk-pg's 18 and PGlite have them; an older Postgres refuses the
 * read, which the sweep reads as the slots unread.
 */

/** One replica's slot on the primary. */
export interface ReplicationSlot {
  name: string;
  active: boolean;
  /** `reserved`, `extended`, `unreserved` or `lost`; null where the slot holds no WAL yet. */
  walStatus: string | null;
  /** When the slot was last released, an ISO time; null while in use. */
  inactiveSince: string | null;
  /** Why Postgres invalidated it (`wal_removed` past max_slot_wal_keep_size); null while valid. */
  invalidationReason: string | null;
}

const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

export function makeReplicationSlots(db: PgDb) {
  return {
    /** CloudNativePG's replica slots on the store's primary, by name. */
    async replicaSlots(): Promise<ReplicationSlot[]> {
      const rows = (await db
        .prepare(
          "SELECT slot_name, active, wal_status, inactive_since, invalidation_reason FROM pg_replication_slots WHERE slot_type = 'physical' AND slot_name LIKE '\\_cnpg\\_%' ORDER BY slot_name",
        )
        .all()) as { slot_name: string; active: boolean; wal_status: string | null; inactive_since: unknown; invalidation_reason: string | null }[];
      return rows.map((r) => ({
        name: r.slot_name,
        active: r.active === true,
        walStatus: r.wal_status,
        inactiveSince: iso(r.inactive_since),
        invalidationReason: r.invalidation_reason,
      }));
    },
  };
}
