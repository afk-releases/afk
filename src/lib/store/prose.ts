/**
 * The text a ref is searched for in, spelled once for the queries and the
 * trigram indexes that serve them (AFK-784): an index serves an `ILIKE` only
 * where its expression is the query's exactly.
 *
 * Each is wrapped in `afk_prose`, an identity with a cost. The planner prices
 * reading a text column at nothing, though a long one is read out of TOAST
 * and decompressed row by row: on a board at the real board's scale it chose
 * to scan every todo (30 ms) over the index (1 ms), costing the scan at a
 * tenth of the index. The cost is what reading the text actually costs, so
 * a scan is priced as one and the index wins wherever it serves.
 */
export const TODO_TEXT = "afk_prose(title || ' ' || body)";
export const DOC_TEXT = "afk_prose(content)";

/** `afk_prose`, made by migration 18. PL/pgSQL, so the planner never inlines the cost away. */
export const AFK_PROSE = `CREATE OR REPLACE FUNCTION afk_prose(t text) RETURNS text
  LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE COST 1000
  AS $$ BEGIN RETURN t; END $$`;
