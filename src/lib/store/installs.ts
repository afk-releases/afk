import type { PgDb } from "./connection";

/**
 * The record of installs (AFK-2376): each version afk's server booted, and
 * when the first process to boot it did. Written once per version at boot
 * (`installs.ts`); `line-speed.ts` reads it in a window (`installWindows`).
 */
export function makeInstalls(db: PgDb) {
  // The key is the version, so the first boot's row stands and every later
  // process's write, a hub's other replica's included, changes nothing.
  const insert = db.prepare(`INSERT INTO installs (version, first_booted_at) VALUES (?, ?) ON CONFLICT (version) DO NOTHING`);
  return {
    /** Record `version` as booted at `at`, unless a process already booted it. True where this wrote the row. */
    async recordInstall(version: string, at: Date = new Date()): Promise<boolean> {
      return (await insert.run(version, at.toISOString())).changes > 0;
    },
    /** Every install, oldest first: Install now as the record's export reads it (AFK-3776). */
    async listInstalls(): Promise<{ version: string; bootedAt: string }[]> {
      const rows = (await db.prepare("SELECT version, first_booted_at FROM installs ORDER BY first_booted_at, version").all()) as { version: string; first_booted_at: string }[];
      return rows.map((r) => ({ version: r.version, bootedAt: r.first_booted_at }));
    },
  };
}
