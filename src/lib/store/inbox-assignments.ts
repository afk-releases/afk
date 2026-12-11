import { prepareQuietly, type PgDb } from "./connection";
import type { InboxAssignment } from "../domain/activity";
import type { Actor } from "../domain/jobs";

interface Row {
  key: string;
  person_id: string;
  person_name: string;
  by_person_id: string | null;
  by_person_name: string | null;
  at: string | Date;
}

/** One assign: whom to, by whom, when, and whom its press saw it with. */
export interface InboxAssignWrite {
  person: Actor | null;
  by: Actor | null;
  at: string;
  from?: string | null;
}

const toAssignment = (r: Row): InboxAssignment => ({
  key: r.key,
  person: { id: r.person_id, name: r.person_name },
  by: r.by_person_id ? { id: r.by_person_id, name: r.by_person_name ?? "" } : null,
  at: typeof r.at === "string" ? r.at : r.at.toISOString(),
});

/**
 * Who each approval or ask is assigned to (AFK-13841): one row per item, by
 * its assign key. Assigning records whose it is and nothing more: anyone in
 * the item's group can still press it.
 *
 * A write may be conditional on whom it was assigned to as the press saw it
 * (`from`), so two people assigning at once leave the first one's and the
 * second is told (Verification standard 2.6): an `INSERT … ON CONFLICT DO
 * NOTHING` where the press saw nobody, and an `UPDATE` or `DELETE` matching
 * the person it saw otherwise, which Postgres rechecks after the row lock.
 * Writes nudge, so an open Inbox reads the change; the prune is quiet.
 */
export function makeInboxAssignments(db: PgDb) {
  const all = db.prepare("SELECT * FROM inbox_assignments");
  const one = db.prepare("SELECT * FROM inbox_assignments WHERE key = ?");
  const put = db.prepare(
    `INSERT INTO inbox_assignments (key, person_id, person_name, by_person_id, by_person_name, at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET person_id = excluded.person_id, person_name = excluded.person_name,
       by_person_id = excluded.by_person_id, by_person_name = excluded.by_person_name, at = excluded.at`,
  );
  const putIfNone = db.prepare(
    `INSERT INTO inbox_assignments (key, person_id, person_name, by_person_id, by_person_name, at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO NOTHING`,
  );
  const move = db.prepare(
    `UPDATE inbox_assignments SET person_id = ?, person_name = ?, by_person_id = ?, by_person_name = ?, at = ?
      WHERE key = ? AND person_id = ?`,
  );
  const drop = db.prepare("DELETE FROM inbox_assignments WHERE key = ?");
  const dropIf = db.prepare("DELETE FROM inbox_assignments WHERE key = ? AND person_id = ?");
  const prune = prepareQuietly(db, "DELETE FROM inbox_assignments WHERE at < ? AND key NOT IN (SELECT json_array_elements_text(?::json))");

  /** The rows one assign writes: an upsert, or with `from` an insert where none stood or an update of the one the press saw. */
  async function changesOf(key: string, { person, by, at, from }: InboxAssignWrite): Promise<number> {
    if (!person) return await dropped(key, from);
    const values = [person.id, person.name, by?.id ?? null, by?.name ?? null, at];
    if (from === undefined) return (await put.run(key, ...values)).changes;
    if (from === null) return (await putIfNone.run(key, ...values)).changes;
    return (await move.run(...values, key, from)).changes;
  }

  /** The rows Nobody deletes: whoever has it, or with `from` only the one the press saw. */
  async function dropped(key: string, from: string | null | undefined): Promise<number> {
    if (from === undefined) return (await drop.run(key)).changes;
    return from === null ? 0 : (await dropIf.run(key, from)).changes;
  }

  return {
    /** Every assignment standing, by key: one statement for the whole Inbox. */
    async listInboxAssignments(): Promise<Map<string, InboxAssignment>> {
      const rows = (await all.all()) as Row[];
      return new Map(rows.map((r) => [r.key, toAssignment(r)]));
    },

    async getInboxAssignment(key: string): Promise<InboxAssignment | null> {
      const row = (await one.get(key)) as Row | undefined;
      return row ? toAssignment(row) : null;
    },

    /**
     * Assign an item to a person, or to nobody (null), `by` someone, `at` a
     * time. With `from`, the person the press saw it assigned to (null for
     * nobody), it writes only where that still holds. The assignment after,
     * and whether this wrote.
     */
    async assignInboxItem(
      key: string,
      write: InboxAssignWrite,
    ): Promise<{ assignment: InboxAssignment | null; changed: boolean }> {
      const changed = (await changesOf(key, write)) > 0;
      const row = (await one.get(key)) as Row | undefined;
      return { assignment: row ? toAssignment(row) : null, changed };
    },

    /**
     * Drop every assignment made before `before` whose item is no longer
     * open: it settled with its item. One made since is kept, since the read
     * of what is open may be older than the item it names.
     */
    async pruneInboxAssignments(openKeys: readonly string[], before: string): Promise<void> {
      await prune.run(before, JSON.stringify([...openKeys]));
    },
  };
}

export type InboxAssignments = ReturnType<typeof makeInboxAssignments>;
