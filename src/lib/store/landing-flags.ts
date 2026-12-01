import type { PgDb } from "./connection";
import { type LandingBasis, type LandingDecision, type LandingFlag, type LandingMeasure } from "../domain/delivery-chains";
import { QUALITY_REGISTER_TITLE } from "../domain/sessions";
import { findingStatements, newSpellSql, spellSetSql } from "./findings";

interface FlagRow {
  product_id: string;
  repo: string;
  measure: string;
  check_name: string;
  basis: string;
  now_value: number | string;
  basis_value: number | string;
  since: string;
  seen_at: string;
  cleared_at: string | null;
  woken_role: string | null;
  woken_at: string | null;
  told_value: number | string | null;
  told_before_at: string | null;
  told_before_value: number | string | null;
  decision: string | LandingDecision["files"] | null;
  back_by: string | null;
  decided_by: string | null;
  decided_at: string | null;
}

/** The decision a row holds (AFK-3329): its files, read back as jsonb or as its text. */
const decisionOf = (r: FlagRow): LandingDecision | null =>
  r.decision === null || r.decided_by === null || r.decided_at === null
    ? null
    : { files: typeof r.decision === "string" ? JSON.parse(r.decision) : r.decision, backBy: r.back_by, decidedBy: r.decided_by, decidedAt: iso(r.decided_at)! };

const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);
const num = (v: number | string | null | undefined) => (v === null || v === undefined ? null : Number(v));

/** The decision's columns, which a new spell drops as it drops the told stamp (AFK-3329). */
const DECISION_COLUMNS = ["decision", "back_by", "decided_by", "decided_at"] as const;

/** A flag's place in `openLandingFlags`' order. */
const flagOrder = (f: LandingFlagKey) => [f.productId, f.repo, f.measure, f.check, f.basis].join("\u0000");

const toFlag = (r: FlagRow): LandingFlag => ({
  productId: r.product_id,
  repo: r.repo,
  measure: r.measure as LandingMeasure,
  check: r.check_name,
  basis: r.basis as LandingBasis,
  now: Number(r.now_value),
  than: Number(r.basis_value),
  since: iso(r.since)!,
  seenAt: iso(r.seen_at)!,
  clearedAt: iso(r.cleared_at),
  wokenRole: r.woken_role,
  wokenAt: iso(r.woken_at),
  toldValue: num(r.told_value),
  toldBeforeAt: iso(r.told_before_at),
  toldBeforeValue: num(r.told_before_value),
  decision: decisionOf(r),
});

/** What names a flag: its product, repo, measure, check and basis. */
export type LandingFlagKey = Pick<LandingFlag, "productId" | "repo" | "measure" | "check" | "basis">;

/** A finding as the reading notes it: its key and this week's figure beside its basis. */
export type LandingFinding = LandingFlagKey & Pick<LandingFlag, "now" | "than">;

const keysOf = (keys: readonly LandingFlagKey[]) =>
  keys.map((k) => ({ product_id: k.productId, repo: k.repo, measure: k.measure, check_name: k.check, basis: k.basis }));

/**
 * The landing-speed reading's store (AFK-2359): its flags, one row per
 * product, repo, measure, check and basis, each write one statement whatever
 * the flags, and the accepted Quality registers' `targets:` lines for the
 * products it reads, in one statement whatever the products.
 */
export function makeLandingFlags(db: PgDb) {
  const note = db.prepare(
    `INSERT INTO landing_flags (product_id, repo, measure, check_name, basis, now_value, basis_value, since, seen_at)
     SELECT x ->> 'p', x ->> 'r', x ->> 'm', x ->> 'c', x ->> 'b', (x ->> 'now')::float8, (x ->> 'than')::float8, ?::timestamptz, ?::timestamptz
       FROM json_array_elements(?::json) AS x
     ON CONFLICT (product_id, repo, measure, check_name, basis) DO UPDATE SET
       now_value = excluded.now_value,
       basis_value = excluded.basis_value,
       seen_at = excluded.seen_at,
       ${spellSetSql("landing")},
       ${DECISION_COLUMNS.map((c) => `${c} = CASE WHEN ${newSpellSql("landing")} THEN NULL ELSE landing_flags.${c} END`).join(",\n       ")},
       cleared_at = NULL`,
  );
  // The tech lead's decision, on its own product's standing check-time flag only (AFK-3329).
  const decide = db.prepare(
    `UPDATE landing_flags SET decision = ?::jsonb, back_by = ?, decided_by = ?, decided_at = ?::timestamptz
      WHERE product_id = ? AND repo = ? AND measure = 'check' AND check_name = ? AND basis = ? AND cleared_at IS NULL
      RETURNING *`,
  );
  // A product's Test shape section: a heading in its Verification standard whose text begins so (AFK-3329).
  const testShape = db.prepare(
    `SELECT id, substring(content from '(?n)^#{1,6}[ \t]+(Test shape[^\n]*?)[ \t]*$') AS heading
       FROM documents
      WHERE role_job = 'tech_lead' AND lower(title) = 'verification standard' AND product_id = ?
      ORDER BY created_at
      LIMIT 1`,
  );
  const open = db.prepare(
    "SELECT * FROM landing_flags WHERE cleared_at IS NULL ORDER BY product_id, repo, measure, check_name, basis",
  );
  // One product's open flags, and beside them only whether the place's stands, wherever it is kept.
  const openOf = db.prepare(
    `SELECT f.*, EXISTS (SELECT 1 FROM landing_flags p WHERE p.measure = 'place' AND p.cleared_at IS NULL) AS place_open
       FROM (SELECT 1) AS one
       LEFT JOIN landing_flags f ON f.product_id = ? AND f.cleared_at IS NULL
      ORDER BY f.repo, f.measure, f.check_name, f.basis`,
  );
  const found = findingStatements(db, "landing");
  const targets = db.prepare(
    `SELECT DISTINCT ON (product_id) product_id, accepted_at,
            substring(content from '(?n)^[ \\t]*\`?targets:.*$') AS line
       FROM documents
      WHERE role_job = 'tech_lead' AND title = ? AND product_id IN (SELECT value FROM json_array_elements_text(?::json))
      ORDER BY product_id, created_at`,
  );

  return {
    /** Findings this tick: new, seen again with this week's figure, or back after a clear (past its hold, `READINGS.landing`, as new). */
    async noteLandingFlags(found: readonly LandingFinding[], at: string): Promise<void> {
      if (found.length === 0) return;
      const rows = found.map((f) => ({ p: f.productId, r: f.repo, m: f.measure, c: f.check, b: f.basis, now: f.now, than: f.than }));
      await note.run(at, at, JSON.stringify(rows));
    },

    /** The flags standing now. */
    async openLandingFlags(): Promise<LandingFlag[]> {
      return ((await open.all()) as FlagRow[]).map(toFlag);
    },

    /**
     * One product's open flags, and whether the place's flag stands, in one
     * statement (AFK-2478): what `read_landing_speed` hands a product's own
     * manager, with no other product's row among them.
     */
    async openLandingFlagsOf(productId: string): Promise<{ flags: LandingFlag[]; placeSlowed: boolean }> {
      const rows = (await openOf.all(productId)) as (FlagRow & { place_open: boolean })[];
      return { flags: rows.filter((r) => r.product_id !== null).map(toFlag), placeSlowed: rows.some((r) => r.place_open) };
    },

    /**
     * Record the tech lead's decision on one of its own product's standing
     * check-time flags (AFK-3329), replacing any before it: the flag, or null
     * where the product has no such flag standing.
     */
    async decideLandingFlag(key: Omit<LandingFlagKey, "measure">, decision: LandingDecision): Promise<LandingFlag | null> {
      const row = (await decide.get(JSON.stringify(decision.files), decision.backBy, decision.decidedBy, decision.decidedAt, key.productId, key.repo, key.check, key.basis)) as FlagRow | undefined;
      return row ? toFlag(row) : null;
    },

    /** The product's Test shape section, where its Verification standard has one: the document and the heading's text. */
    async testShapeSection(productId: string): Promise<{ docId: string; heading: string } | null> {
      const row = (await testShape.get(productId)) as { id: string; heading: string | null } | undefined;
      return row?.heading ? { docId: row.id, heading: row.heading } : null;
    },

    /** Measures back within, or no longer judged. */
    async clearLandingFlags(keys: readonly LandingFlagKey[], at: string): Promise<void> {
      await found.clear(keysOf(keys), at);
    },

    /**
     * Stamp these flags told to `role` at `at`, where standing and never
     * told, or told at or before `again` (AFK-3287): those claimed, a
     * re-told one with the tell it replaced.
     */
    async claimLandingFlags(keys: readonly LandingFlagKey[], role: string, at: string, again?: string): Promise<LandingFlag[]> {
      return ((await found.claim(keysOf(keys), role, at, again)) as FlagRow[]).map(toFlag).sort((a, b) => flagOrder(a).localeCompare(flagOrder(b)));
    },

    /** Undo `claimLandingFlags` for words that never arrived, where the stamp is still that claim's: back to the tell before, or none. */
    async unclaimLandingFlags(keys: readonly LandingFlagKey[], role: string, at: string): Promise<void> {
      await found.unclaim(keysOf(keys), role, at);
    },

    /** Drop flags cleared before `beforeIso`. */
    async pruneLandingFlags(beforeIso: string): Promise<void> {
      await found.prune(beforeIso);
    },

    /** Each product's accepted Quality register's `targets:` line, where it has one. */
    async acceptedTargetsLines(productIds: readonly string[]): Promise<Map<string, string>> {
      const out = new Map<string, string>();
      if (productIds.length === 0) return out;
      const rows = (await targets.all(QUALITY_REGISTER_TITLE, JSON.stringify(productIds))) as {
        product_id: string;
        accepted_at: string | null;
        line: string | null;
      }[];
      for (const r of rows) if (r.accepted_at && r.line) out.set(r.product_id, r.line);
      return out;
    },
  };
}

export type LandingFlags = ReturnType<typeof makeLandingFlags>;
