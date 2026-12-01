import type { PgDb } from "./connection";
import { prepareQuietly } from "./connection";

/**
 * Process-wide key/value settings. One row per key; the caller owns the key
 * names and value encoding (strings only — parse at the call site).
 */
export function makeSettings(db: PgDb) {
  return {
    async getSetting(key: string): Promise<string | null> {
      // Cached (AFK-721): the gauges and sweeps read the same few keys on every request.
      return db.cached(["settings"], `setting:${key}`, async () => {
        const row = (await db
          .prepare("SELECT value FROM settings WHERE key = ?")
          .get(key)) as { value: string } | undefined;
        return row?.value ?? null;
      });
    },

    /** Several keys in one statement (AFK-721), each absent one as null. */
    async getSettings(keys: string[]): Promise<Record<string, string | null>> {
      const unique = [...new Set(keys)].sort();
      const rows = await db.cached(["settings"], `settings:${unique.join("\u0000")}`, async () =>
        unique.length === 0
          ? []
          : ((await db
              .prepare("SELECT key, value FROM settings WHERE key IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
              .all(JSON.stringify(unique))) as { key: string; value: string }[]),
      );
      const found = new Map(rows.map((r) => [r.key, r.value]));
      return Object.fromEntries(keys.map((k) => [k, found.get(k) ?? null]));
    },

    /**
     * Set a key. With `ifAbsent`, only where it has no value yet, in one
     * statement, so two first writers cannot both win (AFK-654); whether
     * this call wrote it.
     */
    async setSetting(key: string, value: string, opts: { ifAbsent?: boolean } = {}): Promise<boolean> {
      const changed = await db.prepare(
        opts.ifAbsent
          ? "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING"
          : `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(key, value);
      return changed.changes > 0;
    },

    /**
     * `setSetting` for bookkeeping no page shows, written often enough that a
     * nudge each time would keep an open board refetching: the delta sweep's
     * cursor (AFK-503), written once per session it finishes.
     */
    async setSettingQuietly(key: string, value: string): Promise<void> {
      await prepareQuietly(
        db,
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(key, value);
    },

    /**
     * A reading kept under `prefix` and each id (AFK-5795): the projection's
     * averages a server answers with before it has read any. Read past the
     * cache, as another process wrote it, and written evicting nothing, since
     * no cached read takes a key under such a prefix: a write each hour per
     * product would otherwise outdate every kept read of a setting.
     */
    async keptReadings(prefix: string, ids: readonly string[]): Promise<Map<string, string>> {
      if (ids.length === 0) return new Map();
      const rows = (await db
        .prepare("SELECT key, value FROM settings WHERE key IN (SELECT ? || value FROM json_array_elements_text(?::json) AS value)")
        .all(prefix, JSON.stringify([...new Set(ids)]))) as { key: string; value: string }[];
      return new Map(rows.map((r) => [r.key.slice(prefix.length), r.value]));
    },

    async keepReading(prefix: string, id: string, value: string): Promise<void> {
      await prepareQuietly(
        db,
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        { evicts: false },
      ).run(prefix + id, value);
    },

    /**
     * Unset a key by removing its row, rather than storing an empty value:
     * a row that reads as configuration and is not is exactly the drift
     * AFK-118 went to the trouble of ending. Absent is the only unset.
     */
    async deleteSetting(key: string): Promise<void> {
      await db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    },

    /**
     * Unset a key only while it still holds `value`, in one statement, so a
     * value written since the caller read it is never deleted unseen
     * (AFK-5884); whether this call deleted it.
     */
    async deleteSettingIf(key: string, value: string): Promise<boolean> {
      return (await db.prepare("DELETE FROM settings WHERE key = ? AND value = ?").run(key, value)).changes > 0;
    },
  };
}
