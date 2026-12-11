import { randomUUID } from "node:crypto";
import { prepareQuietly, type PgDb } from "./connection";
import type { InboxPush, InboxRead, InboxStay } from "../domain/activity";

interface InboxStayRow {
  id: string;
  key: string;
  arrived_at: string;
  gone_at: string | null;
  row: string | null;
}

export const toStay = (r: InboxStayRow): InboxStay => ({
  id: r.id,
  key: r.key,
  arrivedAt: r.arrived_at,
  goneAt: r.gone_at,
  row: r.row ? JSON.parse(r.row) : null,
});

interface InboxPushRow {
  key: string;
  appearance: string | null;
  arrived_at: string;
  pushed_at: string | null;
  seen_at: string | null;
  opened_at: string | null;
  tag: string | null;
  gone_at: string | null;
  cleared_at: string | null;
}

const toPush = (r: InboxPushRow): InboxPush => ({
  key: r.key,
  appearance: r.appearance,
  arrivedAt: r.arrived_at,
  pushedAt: r.pushed_at,
  seenAt: r.seen_at,
  openedAt: r.opened_at,
  tag: r.tag,
  goneAt: r.gone_at,
  clearedAt: r.cleared_at,
});

/**
 * The store's record of each Inbox item's push (AFK-686): one row per item
 * key, for the item's current appearance. It is what makes "never twice"
 * hold across a restart: an item already pushed, or already seen, is never
 * pushed again, and a notification is closed once every item it carried has
 * left the Inbox.
 *
 * It is also what makes a row unread (AFK-760): `opened_at` is when the
 * user last opened the item, which `seen_at` is not — an item merely listed
 * on screen is seen, so it never pushes, but it is still unread. And a gone
 * item's record, kept a day, is how the Inbox lists what was settled.
 *
 * Its writes are quiet (`prepareQuietly`): the Inbox push tick runs on
 * nudges, so a write that nudged would only wake it again. The page that
 * opens an item reads the Inbox again itself.
 */
export function makeInboxPushes(db: PgDb) {
  const all = db.prepare("SELECT * FROM inbox_pushes ORDER BY arrived_at, key");
  const one = db.prepare("SELECT * FROM inbox_pushes WHERE key = ?");
  const arrive = prepareQuietly(
    db,
    `INSERT INTO inbox_pushes (key, appearance, arrived_at, seen_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       appearance = excluded.appearance, arrived_at = excluded.arrived_at, seen_at = excluded.seen_at,
       pushed_at = NULL, tag = NULL, gone_at = NULL, cleared_at = NULL`,
  );
  const raise = prepareQuietly(db, "UPDATE inbox_pushes SET appearance = ? WHERE key = ?");
  const opened = prepareQuietly(
    db,
    "UPDATE inbox_pushes SET opened_at = ?, seen_at = COALESCE(seen_at, ?) WHERE key = ? AND gone_at IS NULL",
  );
  // Opened by one person on a hub (AFK-1040): the conversation is held, but nobody else's push is silenced.
  const openedOnly = prepareQuietly(db, "UPDATE inbox_pushes SET opened_at = ? WHERE key = ? AND gone_at IS NULL");
  const back = prepareQuietly(db, "UPDATE inbox_pushes SET gone_at = NULL WHERE key = ?");
  const gone = prepareQuietly(db, "UPDATE inbox_pushes SET gone_at = ? WHERE key = ? AND gone_at IS NULL");
  // One statement for every key at once (AFK-727).
  const seen = prepareQuietly(
    db,
    `UPDATE inbox_pushes SET seen_at = ?
      WHERE key IN (SELECT json_array_elements_text(?::json)) AND seen_at IS NULL AND gone_at IS NULL`,
  );
  const claim = prepareQuietly(
    db,
    `UPDATE inbox_pushes SET pushed_at = ?, tag = ?
      WHERE key IN (SELECT json_array_elements_text(?::json)) AND pushed_at IS NULL AND seen_at IS NULL AND gone_at IS NULL
      RETURNING key`,
  );
  const clear = prepareQuietly(db, "UPDATE inbox_pushes SET cleared_at = ? WHERE tag = ? AND cleared_at IS NULL");
  const prune = prepareQuietly(db, "DELETE FROM inbox_pushes WHERE gone_at IS NOT NULL AND gone_at < ?");
  // A stay per time an item arrived (AFK-790).
  const startStay = prepareQuietly(
    db,
    `INSERT INTO inbox_stays (id, key, arrived_at, row)
     SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM inbox_stays WHERE key = ? AND gone_at IS NULL)`,
  );
  const restay = prepareQuietly(db, "UPDATE inbox_stays SET row = COALESCE(?, row) WHERE key = ? AND gone_at IS NULL");
  const openStayRow = db.prepare("SELECT row FROM inbox_stays WHERE key = ? AND gone_at IS NULL LIMIT 1");
  const keepStay = prepareQuietly(db, "UPDATE inbox_stays SET row = ? WHERE key = ? AND gone_at IS NULL AND row IS DISTINCT FROM ?");
  const reopenStay = prepareQuietly(
    db,
    `UPDATE inbox_stays SET gone_at = NULL
      WHERE id = (SELECT id FROM inbox_stays WHERE key = ? ORDER BY arrived_at DESC, id DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM inbox_stays WHERE key = ? AND gone_at IS NULL)`,
  );
  const endStay = prepareQuietly(db, "UPDATE inbox_stays SET gone_at = ?, row = COALESCE(?, row) WHERE key = ? AND gone_at IS NULL");
  const endedStay = prepareQuietly(
    db,
    `INSERT INTO inbox_stays (id, key, arrived_at, gone_at, row)
     SELECT ?, key, arrived_at, ?, ? FROM inbox_pushes WHERE key = ?`,
  );
  // An item that replaces another takes over its record, its newest stay and its sights (AFK-13479).
  const movePush = prepareQuietly(
    db,
    "UPDATE inbox_pushes SET key = ? WHERE key = ? AND NOT EXISTS (SELECT 1 FROM inbox_pushes WHERE key = ?)",
  );
  const moveStay = prepareQuietly(
    db,
    "UPDATE inbox_stays SET key = ? WHERE id = (SELECT id FROM inbox_stays WHERE key = ? ORDER BY arrived_at DESC, id DESC LIMIT 1)",
  );
  const copyReads = prepareQuietly(
    db,
    `INSERT INTO inbox_reads (key, person_id, seen_at, opened_at) SELECT ?, person_id, seen_at, opened_at FROM inbox_reads WHERE key = ?
     ON CONFLICT (key, person_id) DO UPDATE SET seen_at = GREATEST(inbox_reads.seen_at, excluded.seen_at), opened_at = GREATEST(inbox_reads.opened_at, excluded.opened_at)`,
  );
  const dropReads = prepareQuietly(db, "DELETE FROM inbox_reads WHERE key = ?");
  const standAgain = prepareQuietly(db, "UPDATE inbox_pushes SET appearance = ?, gone_at = NULL WHERE key = ?");
  // The row History shows for a key's newest ended stay, rewritten where its source has moved on since it left (AFK-3318).
  const lastGoneStay = db.prepare(
    "SELECT * FROM inbox_stays WHERE key = ? AND gone_at IS NOT NULL AND row IS NOT NULL ORDER BY gone_at DESC, id DESC LIMIT 1",
  );
  const rewriteStay = prepareQuietly(db, "UPDATE inbox_stays SET row = ? WHERE id = ? AND row IS DISTINCT FROM ?");
  const stayById = db.prepare("SELECT * FROM inbox_stays WHERE id = ?");
  // A hold's newest stay over all its keys (AFK-3452): where its page's back goes.
  const newestStay = db.prepare(
    `SELECT * FROM inbox_stays WHERE key IN (SELECT value FROM json_array_elements_text(?::json) AS value)
      ORDER BY arrived_at DESC, id DESC LIMIT 1`,
  );
  const history = db.prepare(
    `SELECT * FROM inbox_stays
      WHERE gone_at IS NOT NULL AND row IS NOT NULL
        AND (?::timestamptz IS NULL OR gone_at < ?::timestamptz OR (gone_at = ?::timestamptz AND id < ?))
      ORDER BY gone_at DESC, id DESC LIMIT ?`,
  );

  // What each person has seen and opened (AFK-1040): one row per person per key.
  // A read keeps the latest sight (AFK-2806), so a sight of a new appearance
  // outlives the push tick's forgetting of the sights before it.
  const readsOf = db.prepare("SELECT key, seen_at, opened_at FROM inbox_reads WHERE person_id = ?");
  const readSeen = prepareQuietly(
    db,
    `INSERT INTO inbox_reads (key, person_id, seen_at)
     SELECT k.value, r.value, ?::timestamptz FROM json_array_elements_text(?::json) AS k, json_array_elements_text(?::json) AS r
     ON CONFLICT (key, person_id) DO UPDATE SET seen_at = GREATEST(inbox_reads.seen_at, excluded.seen_at)`,
  );
  const readOpened = prepareQuietly(
    db,
    `INSERT INTO inbox_reads (key, person_id, seen_at, opened_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (key, person_id) DO UPDATE SET opened_at = excluded.opened_at, seen_at = GREATEST(inbox_reads.seen_at, excluded.seen_at)`,
  );
  // A sight from before an item's current stay or appearance is of an earlier one (AFK-2806).
  const forgetSights = prepareQuietly(db, "UPDATE inbox_reads SET seen_at = NULL WHERE key = ? AND seen_at <= ?::timestamptz");
  // The board's sight, and anyone's newest open, onto the record the tick has just made.
  const adoptSights = prepareQuietly(
    db,
    `UPDATE inbox_pushes p SET seen_at = COALESCE(p.seen_at, s.seen), opened_at = GREATEST(p.opened_at, s.opened)
       FROM (SELECT max(seen_at) FILTER (WHERE person_id = ?) AS seen,
                    max(opened_at) FILTER (WHERE ?::timestamptz IS NULL OR opened_at > ?::timestamptz) AS opened
               FROM inbox_reads WHERE key = ?) s
      WHERE p.key = ? AND p.gone_at IS NULL AND (s.seen IS NOT NULL OR s.opened IS NOT NULL)`,
  );
  // A read of a key the tick hasn't recorded yet is kept until the record it waits for could be pruned.
  const pruneReads = prepareQuietly(
    db,
    `DELETE FROM inbox_reads WHERE key NOT IN (SELECT key FROM inbox_pushes)
        AND COALESCE(GREATEST(seen_at, opened_at), '-infinity'::timestamptz) < ?::timestamptz`,
  );

  return { ...readsByKeys(db),
    async inboxReadsOf(personId: string): Promise<Map<string, InboxRead>> {
      const rows = (await readsOf.all(personId)) as { key: string; seen_at: string | null; opened_at: string | null }[];
      return new Map(rows.map((r) => [r.key, { seenAt: r.seen_at, openedAt: r.opened_at }]));
    },

    /** Each reader's sight of every key at once: a person's, and `INBOX_BOARD_READER` for the board's. */
    async markInboxSeenBy(readers: readonly string[], keys: string[], at: string): Promise<void> {
      if (keys.length === 0 || readers.length === 0) return;
      await readSeen.run(at, JSON.stringify(keys), JSON.stringify(readers));
    },

    /**
     * What the push tick does once it has recorded an arrival (AFK-2806):
     * forgets every sight of the key from `since` or before, the stay or
     * appearance before this one, and copies the board's remaining sight
     * and the newest open after `since` onto the record.
     */
    async keepInboxSights(key: string, since: string | null, boardReader: string): Promise<void> {
      if (since !== null) await forgetSights.run(key, since);
      await adoptSights.run(boardReader, since, since, key, key);
    },

    async markInboxOpenedBy(personId: string, key: string, at: string): Promise<void> {
      await readOpened.run(key, personId, at, at);
    },

    async listInboxPushes(): Promise<InboxPush[]> {
      return ((await all.all()) as InboxPushRow[]).map(toPush);
    },

    async getInboxPush(key: string): Promise<InboxPush | null> {
      const row = (await one.get(key)) as InboxPushRow | undefined;
      return row ? toPush(row) : null;
    },

    async recordInboxArrival(key: string, appearance: string | null, at: string, seenAt: string | null = null, row: string | null = null): Promise<void> {
      await arrive.run(key, appearance, at, seenAt);
      if ((await restay.run(row, key)).changes === 0) await startStay.run(randomUUID(), key, at, row, key);
    },

    /**
     * An item standing in for one that left or was replaced (AFK-13479): the
     * earlier item's record, newest stay and sights become this key's, and
     * it stands again, with this appearance and row. Its push, its sight and
     * its open carry over, so it never pushes a second time, and it reads
     * unread where it is newer than the open. False where this key already
     * has a record of its own, which is left as it is.
     */
    async replaceInboxItem(from: string, key: string, appearance: string | null, row: string): Promise<boolean> {
      if (from !== key) {
        if ((await movePush.run(key, from, key)).changes === 0) return false;
        await moveStay.run(key, from);
        await copyReads.run(key, from);
        await dropReads.run(from);
      }
      await standAgain.run(appearance, key);
      await reopenStay.run(key, key);
      await restay.run(row, key);
      return true;
    },

    async keepInboxStayRow(key: string, row: string): Promise<void> {
      await keepStay.run(row, key, row);
    },

    async openInboxStayRow(key: string): Promise<string | null> {
      return ((await openStayRow.get(key)) as { row: string | null } | undefined)?.row ?? null;
    },

    async setInboxAppearance(key: string, appearance: string | null): Promise<void> {
      await raise.run(appearance, key);
    },

    async markInboxOpened(key: string, at: string, seen = true): Promise<boolean> {
      return (await (seen ? opened.run(at, at, key) : openedOnly.run(at, key))).changes > 0;
    },

    async recordInboxReturn(key: string): Promise<void> {
      await back.run(key);
      await reopenStay.run(key, key);
    },

    async recordInboxGone(key: string, at: string, row: string | null = null): Promise<void> {
      if ((await gone.run(at, key)).changes === 0) return;
      if ((await endStay.run(at, row, key)).changes === 0) await endedStay.run(randomUUID(), at, row, key);
    },

    async lastGoneInboxStay(key: string): Promise<InboxStay | null> {
      const row = (await lastGoneStay.get(key)) as InboxStayRow | undefined;
      return row ? toStay(row) : null;
    },

    async rewriteInboxStayRow(id: string, row: string): Promise<void> {
      await rewriteStay.run(row, id, row);
    },

    async getInboxStay(id: string): Promise<InboxStay | null> {
      const row = (await stayById.get(id)) as InboxStayRow | undefined;
      return row ? toStay(row) : null;
    },

    async newestInboxStayOf(keys: string[]): Promise<InboxStay | null> {
      if (keys.length === 0) return null;
      const row = (await newestStay.get(JSON.stringify([...new Set(keys)]))) as InboxStayRow | undefined;
      return row ? toStay(row) : null;
    },

    async listInboxHistory(before: { goneAt: string; id: string } | null, limit: number): Promise<InboxStay[]> {
      const at = before?.goneAt ?? null;
      return ((await history.all(at, at, at, before?.id ?? null, limit)) as Parameters<typeof toStay>[0][]).map(toStay);
    },

    async markInboxSeen(keys: string[], at: string): Promise<void> {
      if (keys.length === 0) return;
      await seen.run(at, JSON.stringify(keys));
    },

    async claimInboxPush(keys: string[], tag: string, at: string): Promise<string[]> {
      if (keys.length === 0) return [];
      const claimed = new Set((await claim.pluck().all(at, tag, JSON.stringify(keys))) as string[]);
      return keys.filter((key) => claimed.has(key));
    },

    async markInboxCleared(tag: string, at: string): Promise<boolean> {
      return (await clear.run(at, tag)).changes > 0;
    },

    async pruneInboxPushes(before: string): Promise<void> {
      await prune.run(before);
      await pruneReads.run(before);
    },
  };
}

export type InboxPushes = ReturnType<typeof makeInboxPushes>;

/** Everyone's reads of some keys at once (AFK-13843): a reader's own, and who else has opened each. */
function readsByKeys(db: PgDb) {
  const readsOfKeys = db.prepare(
    "SELECT key, person_id, seen_at, opened_at FROM inbox_reads WHERE key IN (SELECT value FROM json_array_elements_text(?::json) AS value)",
  );
  return {
    /** Everyone's reads of these keys, by key and then by person: one statement however many. */
    async inboxReadsOfKeys(keys: string[]): Promise<Map<string, Map<string, InboxRead>>> {
      const out = new Map<string, Map<string, InboxRead>>();
      if (keys.length === 0) return out;
      const rows = (await readsOfKeys.all(JSON.stringify([...new Set(keys)]))) as { key: string; person_id: string; seen_at: string | null; opened_at: string | null }[];
      for (const r of rows) {
        const by = out.get(r.key) ?? new Map<string, InboxRead>();
        by.set(r.person_id, { seenAt: r.seen_at, openedAt: r.opened_at });
        out.set(r.key, by);
      }
      return out;
    },
  };
}
