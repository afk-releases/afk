import type { PgDb } from "./connection";
import type { BrowserFlag } from "../domain/delivery-chains";
import { findingStatements } from "./findings";

interface FlagRow {
  version: string;
  breaks: number | string;
  views: number | string;
  target: number | string;
  since: string;
  seen_at: string;
  cleared_at: string | null;
  woken_role: string | null;
  woken_at: string | null;
}

const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);

const toFlag = (r: FlagRow): BrowserFlag => ({
  version: r.version,
  breaks: Number(r.breaks),
  views: Number(r.views),
  target: Number(r.target),
  since: iso(r.since)!,
  seenAt: iso(r.seen_at)!,
  clearedAt: iso(r.cleared_at),
  wokenRole: r.woken_role,
  wokenAt: iso(r.woken_at),
});

/**
 * Q5's browser reading's store (AFK-2873): one row per install past the
 * browser target, keyed by install alone (`READINGS.browser`), so a row that
 * clears and comes back under the same install keeps its `since` and its
 * stamp, and its owner is told once per install whatever it does.
 */
export function makeBrowserFlags(db: PgDb) {
  const upsert = db.prepare(
    `INSERT INTO browser_flags (version, breaks, views, target, since, seen_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (version) DO UPDATE SET
       breaks = excluded.breaks, views = excluded.views, target = excluded.target,
       seen_at = excluded.seen_at, cleared_at = NULL`,
  );
  const open = db.prepare("SELECT * FROM browser_flags WHERE cleared_at IS NULL ORDER BY since, version");
  const found = findingStatements(db, "browser");
  const keys = (versions: readonly string[]) => versions.map((version) => ({ version }));

  return {
    /** An install past the browser target: new, or seen again with its counts now. */
    async noteBrowserFlag(f: Pick<BrowserFlag, "version" | "breaks" | "views" | "target">, at: string): Promise<void> {
      await upsert.run(f.version, f.breaks, f.views, f.target, at, at);
    },

    /** The installs past the browser target now. */
    async openBrowserFlags(): Promise<BrowserFlag[]> {
      return ((await open.all()) as FlagRow[]).map(toFlag);
    },

    /** Installs no longer past it, or no longer read. */
    async clearBrowserFlags(versions: readonly string[], at: string): Promise<void> {
      await found.clear(keys(versions), at);
    },

    /** Stamp installs told to `role` at `at`, where standing and never told: those claimed. */
    async claimBrowserFlags(versions: readonly string[], role: string, at: string): Promise<BrowserFlag[]> {
      return ((await found.claim(keys(versions), role, at)) as FlagRow[]).map(toFlag).sort((a, b) => a.since.localeCompare(b.since) || a.version.localeCompare(b.version));
    },

    /** Undo `claimBrowserFlags` for words that never arrived, where the stamp is still that claim's. */
    async unclaimBrowserFlags(versions: readonly string[], role: string, at: string): Promise<void> {
      await found.unclaim(keys(versions), role, at);
    },

    /** Drop installs cleared before `beforeIso`. */
    async pruneBrowserFlags(beforeIso: string): Promise<void> {
      await found.prune(beforeIso);
    },
  };
}

export type BrowserFlags = ReturnType<typeof makeBrowserFlags>;
