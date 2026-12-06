import { prepareQuietly, type PgDb } from "./connection";
import type { StallSpell, StallTally } from "../domain/delivery-chains";
import { findingStatements, newSpellSql } from "./findings";

interface ReadingRow {
  version: string;
  hour: string;
  role: string;
  started: string | null;
  stalls: number | string;
  longest_ms: number | string;
  held_ms: number | string;
  gc_ms: number | string | null;
}

interface SpellRow {
  holder: string;
  since: string;
  last_at: string;
  last_ms: number | string;
  last_gc_ms: number | string | null;
  longest_ms: number | string;
  stalls: number | string;
  version: string;
  role: string;
  woken_role: string | null;
  woken_at: string | null;
}

const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);

const toReading = (r: ReadingRow): StallTally => ({
  version: r.version,
  hour: iso(r.hour)!,
  role: r.role,
  started: iso(r.started),
  stalls: Number(r.stalls),
  longestMs: Number(r.longest_ms),
  heldMs: Number(r.held_ms),
  gcMs: r.gc_ms === null || r.gc_ms === undefined ? null : Number(r.gc_ms),
});

const toSpell = (r: SpellRow): StallSpell => ({
  holder: r.holder,
  since: iso(r.since)!,
  lastAt: iso(r.last_at)!,
  lastMs: Number(r.last_ms),
  lastGcMs: r.last_gc_ms === null || r.last_gc_ms === undefined ? null : Number(r.last_gc_ms),
  longestMs: Number(r.longest_ms),
  stalls: Number(r.stalls),
  version: r.version,
  role: r.role,
  wokenRole: r.woken_role,
  wokenAt: iso(r.woken_at),
});

/**
 * Whether the spell being upserted had gone quiet past its hold, two hours
 * (`READINGS.stall`): the stall is a new spell.
 */
const NEW_SPELL = newSpellSql("stall")!;

/**
 * The server's stalls (AFK-2295): what `stall-log.ts` tallies in memory and
 * adds here once a minute, an hour's row per install and process, and the
 * long stalls kept by their holder so the owner of Q1 is told once per spell
 * (Verification standard rule 2.17).
 *
 * The tallies' writes are quiet (`prepareQuietly`), as route timings' are:
 * they come every minute and no screen reads them as they arrive.
 */
export function makeStallReadings(db: PgDb) {
  // Two flushes of one process's hour add into one row: a flush that failed
  // puts its tally back to go with the next.
  const add = prepareQuietly(
    db,
    `INSERT INTO stall_readings (version, hour, role, started, stalls, longest_ms, held_ms, gc_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (version, hour, role) DO UPDATE SET
       started = LEAST(stall_readings.started, excluded.started),
       stalls = stall_readings.stalls + excluded.stalls,
       longest_ms = GREATEST(stall_readings.longest_ms, excluded.longest_ms),
       held_ms = stall_readings.held_ms + excluded.held_ms,
       gc_ms = CASE WHEN stall_readings.gc_ms IS NULL AND excluded.gc_ms IS NULL THEN NULL
                    ELSE COALESCE(stall_readings.gc_ms, 0) + COALESCE(excluded.gc_ms, 0) END`,
  );
  const between = db.prepare("SELECT * FROM stall_readings WHERE hour >= ? AND hour < ? ORDER BY hour, version, role");
  const prune = prepareQuietly(db, "DELETE FROM stall_readings WHERE hour < ?");
  const found = findingStatements(db, "stall");

  // A stall back after its holder went quiet for two hours starts a new
  // spell, with a new `since` and no stamp, so the next check tells once.
  // Back sooner, it carries on its spell and its stamp.
  const note = prepareQuietly(
    db,
    `INSERT INTO stall_spells (holder, since, last_at, last_ms, last_gc_ms, longest_ms, stalls, version, role)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (holder) DO UPDATE SET
       since = CASE WHEN ${NEW_SPELL} THEN excluded.since ELSE stall_spells.since END,
       longest_ms = CASE WHEN ${NEW_SPELL} THEN excluded.longest_ms ELSE GREATEST(stall_spells.longest_ms, excluded.longest_ms) END,
       stalls = CASE WHEN ${NEW_SPELL} THEN 1 ELSE stall_spells.stalls + 1 END,
       woken_role = CASE WHEN ${NEW_SPELL} THEN NULL ELSE stall_spells.woken_role END,
       woken_at = CASE WHEN ${NEW_SPELL} THEN NULL ELSE stall_spells.woken_at END,
       last_at = GREATEST(stall_spells.last_at, excluded.last_at),
       last_ms = CASE WHEN excluded.last_at >= stall_spells.last_at THEN excluded.last_ms ELSE stall_spells.last_ms END,
       last_gc_ms = CASE WHEN excluded.last_at >= stall_spells.last_at THEN excluded.last_gc_ms ELSE stall_spells.last_gc_ms END,
       version = CASE WHEN excluded.last_at >= stall_spells.last_at THEN excluded.version ELSE stall_spells.version END,
       role = CASE WHEN excluded.last_at >= stall_spells.last_at THEN excluded.role ELSE stall_spells.role END`,
  );
  // Every long stall once, whatever its spell (AFK-13296): a spell starts
  // again at one, so only these rows count a version's stalls. A flush put
  // back after a failed write brings the same holder and time again.
  const keep = prepareQuietly(db, "INSERT INTO long_stalls (holder, at, ms, version, role) VALUES (?, ?, ?, ?, ?) ON CONFLICT (holder, at) DO NOTHING");
  const counted = db.prepare("SELECT count(*) AS n FROM long_stalls WHERE version = ? AND at >= ?");
  const pruneLong = prepareQuietly(db, "DELETE FROM long_stalls WHERE at < ?");
  const untold = db.prepare("SELECT * FROM stall_spells WHERE woken_at IS NULL ORDER BY since, holder");
  const standing = db.prepare("SELECT * FROM stall_spells WHERE last_at >= ? ORDER BY since, holder");
  return {
    /** Add a minute's stall tallies into their hours' rows. */
    async addStallTallies(tallies: StallTally[]): Promise<void> {
      if (tallies.length === 0) return;
      await db.transaction(async () => {
        for (const t of tallies) {
          await add.run(t.version, t.hour, t.role, t.started ?? null, t.stalls, Math.round(t.longestMs), Math.round(t.heldMs), t.gcMs == null ? null : Math.round(t.gcMs));
        }
      })();
    },

    /** Every hour's row from `fromIso` up to `toIso`, every install and process. */
    async stallReadingsBetween(fromIso: string, toIso: string): Promise<StallTally[]> {
      return ((await between.all(fromIso, toIso)) as ReadingRow[]).map(toReading);
    },

    /** A long stall, kept as a row of its own and into its holder's spell: a new one where the holder had gone quiet two hours. */
    async noteStallSpell(s: { holder: string; at: string; ms: number; gcMs?: number | null; version: string; role: string }): Promise<void> {
      await db.transaction(async () => {
        await keep.run(s.holder, s.at, Math.round(s.ms), s.version, s.role);
        await note.run(s.holder, s.at, s.at, Math.round(s.ms), s.gcMs == null ? null : Math.round(s.gcMs), Math.round(s.ms), s.version, s.role);
      })();
    },

    /** How many long stalls of `version` came at or after `sinceIso`, each once (AFK-13296). */
    async countLongStalls(version: string, sinceIso: string): Promise<number> {
      const row = (await counted.get(version, sinceIso)) as { n: number | string } | undefined;
      return Number(row?.n ?? 0);
    },

    /** The spells never yet told, oldest first. */
    async untoldStallSpells(): Promise<StallSpell[]> {
      return ((await untold.all()) as SpellRow[]).map(toSpell);
    },

    /** The spells whose last stall came at or after `sinceIso`: standing, within their hold. */
    async standingStallSpells(sinceIso: string): Promise<StallSpell[]> {
      return ((await standing.all(sinceIso)) as SpellRow[]).map(toSpell);
    },

    /** Stamp spells told to `role` at `at`, where never told: those claimed, oldest first. */
    async claimStallSpells(holders: string[], role: string, at: string): Promise<StallSpell[]> {
      const rows = ((await found.claim(holders.map((holder) => ({ holder })), role, at)) as SpellRow[]).map(toSpell);
      return rows.sort((a, b) => a.since.localeCompare(b.since) || a.holder.localeCompare(b.holder));
    },

    /** Undo `claimStallSpells` for words that never arrived, where the stamp is still that claim's. */
    async unclaimStallSpells(holders: string[], role: string, at: string): Promise<void> {
      await found.unclaim(holders.map((holder) => ({ holder })), role, at);
    },

    /** Drop hours and long stalls before `beforeIso`, and spells quiet since before it. */
    async pruneStallReadings(beforeIso: string): Promise<void> {
      await prune.run(beforeIso);
      await pruneLong.run(beforeIso);
      await found.prune(beforeIso);
    },
  };
}

export type StallReadings = ReturnType<typeof makeStallReadings>;
