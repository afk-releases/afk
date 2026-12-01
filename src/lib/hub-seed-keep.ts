/**
 * What a hub's fixture seed finds in its schema (AFK-4880), read before
 * hub-seed decides whether to run seed-tier over it. hub-seed runs before the
 * server on every hub whose chart leaves `seedFixture` on, the real board's
 * included, so it seeds over a schema holding `todos` only where seed-tier's
 * own sign says a seed began there and never finished. Any other board, such
 * as a restored real one, is left as it stands (Verification standard 2.40).
 *
 * - `empty`: no `todos`, so the fixture board is seeded.
 * - `finished`: the stamp seed-tier writes last (`settings.tier_seed`,
 *   AFK-905), so the board is kept.
 * - `unfinished`: seed-tier's begun-mark without the stamp: a seed that died,
 *   seeded afresh, so one that dies again fails its pod's init step.
 * - `unmarked`: `todos` with neither, as a board seeded before the mark or a
 *   restored real board holds, kept as it stands.
 */

/** The comment seed-tier puts on the schema in the statement that makes it, read as this exact value. */
export const SEED_BEGUN_MARK = "afk seed-tier: a seed began here (AFK-4880)";

/** The setting a finished seed writes last. */
export const SEED_STAMP_KEY = "tier_seed";

export type HeldBoard = "empty" | "finished" | "unfinished" | "unmarked";

/** One parameterised statement on the seed's database, its rows back. */
export type SeedQuery = (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

/** The statement that wipes the seed's schema and marks it as begun, in one transaction. */
export function wipeAndMarkSql(schema: string): string {
  return `BEGIN; DROP SCHEMA IF EXISTS ${schemaName(schema)} CASCADE; CREATE SCHEMA ${schemaName(schema)}; COMMENT ON SCHEMA ${schemaName(schema)} IS '${SEED_BEGUN_MARK}'; COMMIT`;
}

function schemaName(schema: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`hub-seed: ${schema} is not a schema name the seed makes`);
  return schema;
}

export async function heldBoard(query: SeedQuery, schema: string): Promise<HeldBoard> {
  const name = schemaName(schema);
  const [row] = await query(
    `SELECT to_regclass($1)::text AS todos, to_regclass($2)::text AS settings, obj_description(to_regnamespace($3)::oid, 'pg_namespace') AS mark`,
    [`${name}.todos`, `${name}.settings`, name],
  );
  if (!row?.todos) return "empty";
  if (row.settings) {
    const [stamp] = await query(`SELECT 1 AS held FROM ${name}.settings WHERE key = $1`, [SEED_STAMP_KEY]);
    if (stamp) return "finished";
  }
  return row.mark === SEED_BEGUN_MARK ? "unfinished" : "unmarked";
}

/** The line hub-seed logs for each, naming why it seeds or keeps. */
export function heldBoardLine(held: HeldBoard, schema: string): string {
  switch (held) {
    case "empty":
      return `hub-seed: schema ${schema} is empty, so the fixture board is seeded`;
    case "finished":
      return `hub-seed: schema ${schema} holds a finished seed, so it is kept`;
    case "unfinished":
      return `hub-seed: schema ${schema} holds a seed that began and never finished, so the fixture board is seeded afresh`;
    case "unmarked":
      return `hub-seed: schema ${schema} already holds a board that no seed began, so it is kept as it stands`;
  }
}
