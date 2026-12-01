import { prepareQuietly, type PgDb } from "./connection";
import { READINGS, type ReadingName } from "../findings";

/**
 * The statements a told-once reading's own table is written with (AFK-2562),
 * built from its declaration here and its hold in `READINGS`: a finding's
 * spell under its hold, the claim of its untold rows for an owner, the
 * unclaim of words that never arrived, the clear of what no longer stands
 * and the prune. Tables and columns come from these static declarations
 * only, never from a caller.
 *
 * Every table keeps `woken_role` and `woken_at`, the claim's stamp; one whose
 * findings clear keeps `cleared_at` and `seen_at` beside them. One that
 * re-tells (AFK-3287) keeps `told_value`, its figure at the latest tell, and
 * `told_before_role`, `told_before_at` and `told_before_value`, the tell
 * before it.
 */
interface FindingTable {
  table: string;
  /** The columns that name a finding, each with the type its key is read back as. */
  key: Readonly<Record<string, "text" | "integer">>;
  /** Whether its findings clear (`cleared_at`), or only go quiet or stand per install. */
  clears: boolean;
  /** The column its prune reads: rows older than the bound by it go. */
  pruneBy: string;
  /** Whether its prune is quiet, as the writes of a table no screen reads as they come are. */
  quiet?: boolean;
  /**
   * Whether a told finding may be told again (AFK-3287), and the column its
   * figure is in: a claim may then take rows told at or before a time, and
   * an unclaim puts the tell before back rather than taking the stamp off.
   */
  retell?: { figure: string };
}

const TABLES = {
  route: { table: "route_flags", key: { version: "text", method: "text", route: "text", kind: "text", quality: "text" }, clears: true, pruneBy: "cleared_at" },
  board: { table: "board_flags", key: { count: "text", real: "integer" }, clears: true, pruneBy: "cleared_at" },
  stall: { table: "stall_spells", key: { holder: "text" }, clears: false, pruneBy: "last_at", quiet: true },
  landing: { table: "landing_flags", key: { product_id: "text", repo: "text", measure: "text", check_name: "text", basis: "text" }, clears: true, pruneBy: "cleared_at", retell: { figure: "now_value" } },
  a11y: { table: "a11y_checks", key: { version: "text" }, clears: false, pruneBy: "checked_at" },
  browser: { table: "browser_flags", key: { version: "text" }, clears: true, pruneBy: "cleared_at" },
  // `owner_id`, never `product_id`: its spells are told on afk's product whatever product holds them, so the put-back by stamp is unscoped.
  wake: { table: "held_wakes", key: { owner_id: "text", job: "text", holder: "text" }, clears: false, pruneBy: "last_at", quiet: true },
} as const satisfies Record<ReadingName, FindingTable>;

/** A finding's key, by its table's key columns. */
export type FindingKey = Record<string, string | number>;

/**
 * Whether the row an upsert meets had stayed cleared, or gone quiet, past
 * the reading's hold: its finding is new, with a new `since` and no stamp.
 * Null for a reading keyed by install, whose rows are never met again.
 */
export function newSpellSql(reading: ReadingName): string | null {
  const { table } = TABLES[reading];
  const hold = READINGS[reading].hold;
  if (hold.after === "install") return null;
  const gap = `interval '${hold.hours} hours'`;
  return hold.after === "cleared"
    ? `${table}.cleared_at IS NOT NULL AND ${table}.cleared_at <= excluded.seen_at - ${gap}`
    : `${table}.last_at <= excluded.last_at - ${gap}`;
}

/**
 * An upsert's `since`, `woken_role` and `woken_at`, under the reading's hold:
 * a new spell takes the new `since` and drops its stamp; one within its hold
 * keeps both. `same`, a static condition over the row and `excluded`, keeps
 * both past the hold too, where the reading can tell that nothing new came
 * (a route row's slow mark, AFK-3247). `anew`, another, starts a new spell
 * whatever the hold, where the reading can tell that something new came
 * (a single slow request's newer mark, AFK-4640). `stamped`: the upsert
 * carries a stamp of its own (AFK-7384), which a new spell, or a row never
 * told, takes in place of none.
 */
export function spellSetSql(reading: ReadingName, same?: string, anew?: string, stamped?: boolean): string {
  const { table } = TABLES[reading];
  const past = newSpellSql(reading);
  if (!past) throw new Error(`${reading} is keyed by install: its rows have no spell`);
  const held = same ? `(${past}) AND NOT (${same})` : past;
  const fresh = anew ? `(${held}) OR (${anew})` : held;
  const stamp = stamped ? `(${fresh}) OR ${table}.woken_at IS NULL` : fresh;
  const to = (column: string) => (stamped ? `excluded.${column}` : "NULL");
  return [
    `since = CASE WHEN ${fresh} THEN excluded.since ELSE ${table}.since END`,
    `woken_role = CASE WHEN ${stamp} THEN ${to("woken_role")} ELSE ${table}.woken_role END`,
    `woken_at = CASE WHEN ${stamp} THEN ${to("woken_at")} ELSE ${table}.woken_at END`,
  ].join(",\n       ");
}

/** The claim, unclaim, clear and prune of a reading's table, each one statement whatever the findings. */
export function findingStatements(db: PgDb, reading: ReadingName) {
  const { table, key, clears, pruneBy, quiet, retell } = TABLES[reading] as FindingTable;
  const columns = Object.keys(key);
  const record = `json_to_recordset(?::json) AS c(${columns.map((c) => `${c} ${key[c]}`).join(", ")})`;
  const matches = columns.map((c) => `f.${c} = c.${c}`).join(" AND ");
  const standing = clears ? " AND f.cleared_at IS NULL" : "";
  // A re-telling table's claim also takes rows told at or before its last
  // argument (none where it is null), and keeps the tell it replaces; its
  // unclaim puts that tell back, which is no stamp for a finding never told.
  const claim = retell
    ? db.prepare(
        `UPDATE ${table} f SET woken_role = ?, woken_at = ?::timestamptz, told_value = f.${retell.figure},
                told_before_role = f.woken_role, told_before_at = f.woken_at, told_before_value = f.told_value
           FROM ${record}
          WHERE ${matches}${standing} AND (f.woken_at IS NULL OR f.woken_at <= ?::timestamptz)
          RETURNING f.*`,
      )
    : db.prepare(
        `UPDATE ${table} f SET woken_role = ?, woken_at = ?::timestamptz FROM ${record}
          WHERE ${matches}${standing} AND f.woken_at IS NULL
          RETURNING f.*`,
      );
  const unclaim = db.prepare(
    retell
      ? `UPDATE ${table} f SET woken_role = f.told_before_role, woken_at = f.told_before_at, told_value = f.told_before_value FROM ${record}
          WHERE ${matches} AND f.woken_role = ? AND f.woken_at = ?::timestamptz`
      : `UPDATE ${table} f SET woken_role = NULL, woken_at = NULL FROM ${record}
          WHERE ${matches} AND f.woken_role = ? AND f.woken_at = ?::timestamptz`,
  );
  // By the stamp alone (AFK-5305): what a restart took before the session it
  // told reached its first turn, read off that session's event, which names
  // no findings. Scoped to the product where the table keeps one. Every row
  // the claim stamped goes back, so a finding back within its hold is told,
  // but only the standing ones count (AFK-9605): no teller tells a cleared
  // finding again, so a put-back of only those put nothing back.
  const scope = "product_id" in key ? " AND f.product_id = ?" : "";
  const counted = clears ? "f.cleared_at IS NULL" : "TRUE";
  const unclaimStamp = db.prepare(
    retell
      ? `UPDATE ${table} f SET woken_role = f.told_before_role, woken_at = f.told_before_at, told_value = f.told_before_value
          WHERE f.woken_role = ? AND f.woken_at = ?::timestamptz${scope}
          RETURNING ${counted} AS standing`
      : `UPDATE ${table} f SET woken_role = NULL, woken_at = NULL WHERE f.woken_role = ? AND f.woken_at = ?::timestamptz${scope}
          RETURNING ${counted} AS standing`,
  );
  const clear = clears ? db.prepare(`UPDATE ${table} f SET cleared_at = ? FROM ${record} WHERE ${matches} AND f.cleared_at IS NULL`) : null;
  const prune = (quiet ? (sql: string) => prepareQuietly(db, sql) : (sql: string) => db.prepare(sql))(`DELETE FROM ${table} WHERE ${pruneBy} < ?`);
  const json = (keys: readonly FindingKey[]) => JSON.stringify(keys.map((k) => Object.fromEntries(columns.map((c) => [c, k[c]]))));

  return {
    /**
     * Stamp these told to `role` at `at`, where standing and never told, or,
     * on a reading that re-tells, told at or before `again`: the rows claimed.
     */
    async claim(keys: readonly FindingKey[], role: string, at: string, again?: string): Promise<unknown[]> {
      if (again !== undefined && !retell) throw new Error(`${reading}'s findings are told once`);
      if (keys.length === 0) return [];
      return (await (retell ? claim.all(role, at, json(keys), again ?? null) : claim.all(role, at, json(keys)))) as unknown[];
    },
    /** Undo `claim` for words that never arrived, where the stamp is still that claim's: back to the tell before, or none. */
    async unclaim(keys: readonly FindingKey[], role: string, at: string): Promise<void> {
      if (keys.length === 0) return;
      await unclaim.run(json(keys), role, at);
    },
    /**
     * Undo every claim stamped `role` at `at`, on `productId`'s rows where the
     * table keeps a product: as `unclaim`, by the stamp. How many of those
     * rows still stand, which a reading that never clears counts all of.
     */
    async unclaimStamp(role: string, at: string, productId: string): Promise<number> {
      const rows = (await (scope ? unclaimStamp.all(role, at, productId) : unclaimStamp.all(role, at))) as { standing: boolean }[];
      return rows.filter((r) => r.standing).length;
    },
    /** What the reading no longer finds. */
    async clear(keys: readonly FindingKey[], at: string): Promise<void> {
      if (!clear) throw new Error(`${reading}'s findings never clear`);
      if (keys.length === 0) return;
      await clear.run(at, json(keys));
    },
    /** Rows cleared, quiet or read before `beforeIso`: each past any hold, so nothing standing goes. */
    async prune(beforeIso: string): Promise<void> {
      await prune.run(beforeIso);
    },
  };
}

/**
 * The told-once readings' stamps, by reading (AFK-5305): what the boot sweep
 * puts back for a session a restart took before its first turn.
 */
export function makeFindingStamps(db: PgDb) {
  const built = new Map<ReadingName, ReturnType<typeof findingStatements>>();
  const of = (reading: ReadingName) => {
    let found = built.get(reading);
    if (!found) built.set(reading, (found = findingStatements(db, reading)));
    return found;
  };

  /** Take `reading`'s stamps of `role` at `at` off, where they are still that claim's: how many of those rows still stand. */
  async function unclaimFindingStamp(reading: ReadingName, role: string, at: string, productId: string): Promise<number> {
    if (!(reading in TABLES)) return 0;
    return await of(reading).unclaimStamp(role, at, productId);
  }

  return { unclaimFindingStamp };
}
