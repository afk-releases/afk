import type { PgDb } from "./connection";

/** The moved mark (AFK-3354): the hub a board moved to, when, and who ran the switch. */
export interface MovedMark {
  hub: string;
  at: string;
  by: string;
}

/** A link code nobody has redeemed, with whose it is (AFK-1937). */
export interface WaitingLinkCode {
  personId: string;
  personName: string;
  expiresAt: string;
}

/** A session the switch's stop would cut off: live, or idle on a background task. */
export interface SessionAtStop {
  id: string;
  ref: string | null;
  title: string;
  status: string;
}

interface MarkRow {
  hub: string;
  at: string | Date;
  by_name: string;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

/**
 * The moved mark's store (AFK-3354), and the two things the switch's stop
 * reads before writing it: the sessions live now and the link codes waiting.
 */
export function makeMovedMark(db: PgDb) {
  // A store the release before this table reads, or one opened before its
  // step ran, holds no mark: absent reads as unmarked rather than failing.
  const exists = db.prepare("SELECT to_regclass('board_moved') IS NOT NULL AS present");
  const read = db.prepare("SELECT hub, at, by_name FROM board_moved");
  const insert = db.prepare(
    "INSERT INTO board_moved (hub, at, by_name) VALUES (?, statement_timestamp(), ?) ON CONFLICT (only_one) DO NOTHING",
  );
  const lsn = db.prepare("SELECT pg_current_wal_lsn()::text AS lsn");
  const walName = db.prepare("SELECT pg_walfile_name(?::pg_lsn) AS name");
  const archiver = db.prepare("SELECT last_archived_wal FROM pg_stat_archiver");
  const live = db.prepare(
    `SELECT id, ref, title, status FROM sessions
      WHERE status IN ('starting','running','awaiting_permission','retrying','compacting')
      ORDER BY created_at`,
  );
  const codes = db.prepare(
    `SELECT c.person_id, p.name, c.expires_at FROM person_link_codes c JOIN people p ON p.id = c.person_id
      WHERE c.redeemed_at IS NULL AND c.expires_at >= ?::timestamptz
      ORDER BY c.expires_at DESC`,
  );

  return {
    /** The moved mark, or null on a store that never moved. Read once, at boot and by the switch: never cached. */
    async movedMark(): Promise<MovedMark | null> {
      const t = (await exists.get()) as { present: boolean };
      if (!t.present) return null;
      const r = (await read.get()) as MarkRow | undefined;
      return r ? { hub: r.hub, at: iso(r.at), by: r.by_name } : null;
    },

    /**
     * Write the moved mark, once. A store already marked keeps the mark it
     * has, and this returns that one, so the caller sees which hub it names.
     * `lsn` is the store's WAL position just after, where the write is.
     */
    async writeMovedMark(hub: string, by: string): Promise<{ mark: MovedMark; lsn: string }> {
      await insert.run(hub, by);
      const r = (await read.get()) as MarkRow;
      const at = (await lsn.get()) as { lsn: string };
      return { mark: { hub: r.hub, at: iso(r.at), by: r.by_name }, lsn: at.lsn };
    },

    /** The store's WAL position now. */
    async currentWalLsn(): Promise<string> {
      return ((await lsn.get()) as { lsn: string }).lsn;
    },

    /** The WAL file holding `at`, on this store's timeline. */
    async walFileOf(at: string): Promise<string> {
      return ((await walName.get(at)) as { name: string }).name;
    },

    /**
     * Whether the archiver has archived `file`: the last segment it archived
     * is that one or a later one. A history file or a partial segment, which
     * the archiver can name last, says nothing about it.
     */
    async walArchived(file: string): Promise<boolean> {
      const last = ((await archiver.get()) as { last_archived_wal: string | null } | undefined)?.last_archived_wal ?? null;
      return !!last && /^[0-9A-F]{24}$/.test(last) && last >= file;
    },

    /** Sessions whose status says a turn is under way. */
    async sessionsLiveAtStop(): Promise<SessionAtStop[]> {
      return (await live.all()) as SessionAtStop[];
    },

    /** Unredeemed link codes that run to at least `until`, the longest first. */
    async linkCodesWaiting(until: Date): Promise<WaitingLinkCode[]> {
      const rows = (await codes.all(until.toISOString())) as { person_id: string; name: string; expires_at: string | Date }[];
      return rows.map((r) => ({ personId: r.person_id, personName: r.name, expiresAt: iso(r.expires_at) }));
    },
  };
}
