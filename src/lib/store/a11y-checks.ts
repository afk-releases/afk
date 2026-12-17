import type { PgDb } from "./connection";
import { type A11yCheck, type A11yFinding, type A11yPlace, type A11yThings, type A11yUndrawn } from "../domain/delivery-chains";
import { ROLE_JOBS } from "../domain/jobs";
import { findingStatements } from "./findings";

interface CheckRow {
  version: string;
  checked_at: string;
  outcome: string;
  detail: string | null;
  findings: A11yFinding[] | string;
  unsettled: A11yPlace[] | string;
  undrawn: A11yUndrawn[] | string;
  places_left: A11yPlace[] | string;
  woken_role: string | null;
  woken_at: string | null;
  tries: number;
}

const toCheck = (r: CheckRow): A11yCheck => ({
  version: r.version,
  checkedAt: new Date(r.checked_at).toISOString(),
  outcome: r.outcome,
  detail: r.detail,
  findings: typeof r.findings === "string" ? JSON.parse(r.findings) : r.findings,
  unsettled: typeof r.unsettled === "string" ? JSON.parse(r.unsettled) : r.unsettled,
  undrawn: typeof r.undrawn === "string" ? JSON.parse(r.undrawn) : r.undrawn,
  left: typeof r.places_left === "string" ? JSON.parse(r.places_left) : (r.places_left ?? []),
  wokenRole: r.woken_role,
  wokenAt: r.woken_at ? new Date(r.woken_at).toISOString() : null,
  tries: Number(r.tries),
});

// An exploration on afk: a session at its altitude that no standing role runs (AFK-2794).
const EXPLORATION = `s.altitude = 'product' AND s.attach_id = @product AND (s.mode IS NULL OR s.mode NOT IN (${ROLE_JOBS.map((j) => `'${j}'`).join(", ")}))`;
// The oldest document attached to one of afk's todos, and the oldest an exploration on afk keeps.
const ATTACHED = `(SELECT d.id FROM documents d JOIN todos t ON t.id = d.todo_id WHERE t.product_id = @product AND t.ref IS NOT NULL ORDER BY d.created_at, d.id LIMIT 1)`;
const KEPT = `(SELECT d.id FROM documents d JOIN sessions s ON s.id = d.session_id WHERE ${EXPLORATION} ORDER BY d.created_at, d.id LIMIT 1)`;

/**
 * What the accessibility check read of afk's pages, one row per install
 * (AFK-2045): kept for Overview's *Worth a look*, for the UX manager's
 * `read_accessibility_check`, and to tell an install's new failures from the
 * last one's.
 */
export function makeA11yChecks(db: PgDb) {
  const record = db.prepare(
    `INSERT INTO a11y_checks (version, checked_at, outcome, detail, findings, unsettled, undrawn, places_left, tries)
     VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?)
     ON CONFLICT (version) DO UPDATE SET
       checked_at = excluded.checked_at, outcome = excluded.outcome, detail = excluded.detail, findings = excluded.findings,
       unsettled = excluded.unsettled, undrawn = excluded.undrawn, places_left = excluded.places_left, tries = excluded.tries`,
  );
  const one = db.prepare("SELECT * FROM a11y_checks WHERE version = ?");
  const latest = db.prepare("SELECT * FROM a11y_checks ORDER BY checked_at DESC LIMIT ?");
  const found = findingStatements(db, "a11y");
  // The oldest of each, so every install reads the same one (AFK-2573).
  const things = db.prepare(
    `SELECT
       (SELECT COALESCE(c.slug, c.id) FROM products p JOIN clients c ON c.id = p.client_id WHERE p.id = @product) AS client,
       (SELECT ref FROM todos WHERE product_id = @product AND ref IS NOT NULL ORDER BY created_at, id LIMIT 1) AS todo,
       (SELECT s.id FROM sessions s JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
         WHERE t.product_id = @product AND s.mode = 'do' ORDER BY s.rowid LIMIT 1) AS session,
       (SELECT d.id FROM designs d LEFT JOIN todos t ON t.id = d.todo_id
         WHERE d.product_id = @product OR t.product_id = @product ORDER BY d.created_at, d.id LIMIT 1) AS design,
       (SELECT v.manifest::jsonb -> 'boards' -> 0 ->> 'file' FROM designs d
          JOIN design_versions v ON v.design_id = d.id AND v.version = d.latest
          LEFT JOIN todos t ON t.id = d.todo_id
         WHERE d.product_id = @product OR t.product_id = @product ORDER BY d.created_at, d.id LIMIT 1) AS design_board,
       (SELECT id FROM landings WHERE product_id = @product ORDER BY created_at, id LIMIT 1) AS landing,
       (SELECT id FROM documents WHERE product_id = @product AND role_job IS NULL ORDER BY created_at, id LIMIT 1) AS doc,
       (SELECT ref FROM epics WHERE product_id = @product ORDER BY created_at, rowid LIMIT 1) AS epic,
       (SELECT ref FROM todos WHERE product_id = @product AND ref IS NOT NULL AND on_activity_at IS NOT NULL
         ORDER BY on_activity_at, id LIMIT 1) AS card,
       ${ATTACHED} AS attached,
       ${ATTACHED.replace("d.id", "t.ref")} AS attached_to,
       (SELECT ref FROM journeys WHERE product_id = @product ORDER BY created_at, ref LIMIT 1) AS journey,
       (SELECT s.id FROM sessions s WHERE ${EXPLORATION} ORDER BY s.created_at, s.id LIMIT 1) AS exploration,
       ${KEPT} AS kept,
       ${KEPT.replace("d.id", "d.session_id")} AS kept_by,
       (SELECT slug FROM products WHERE managed = false AND status = 'active'
            AND client_id = (SELECT client_id FROM products WHERE id = @product)
         ORDER BY created_at, id LIMIT 1) AS unmanaged,
       (SELECT id FROM teams WHERE client_id = (SELECT client_id FROM products WHERE id = @product)
         ORDER BY lower(name), id LIMIT 1) AS team`,
  );

  return {
    /** What the check made of an install, after its `tries`th leg. */
    async recordA11yCheck(c: Pick<A11yCheck, "version" | "checkedAt" | "outcome" | "detail" | "findings" | "unsettled" | "undrawn" | "left" | "tries">): Promise<void> {
      await record.run(c.version, c.checkedAt, c.outcome, c.detail, JSON.stringify(c.findings), JSON.stringify(c.unsettled), JSON.stringify(c.undrawn), JSON.stringify(c.left), c.tries);
    },

    /** One install's check, or null where it hasn't been read. */
    async a11yCheckOf(version: string): Promise<A11yCheck | null> {
      const row = (await one.get(version)) as CheckRow | undefined;
      return row ? toCheck(row) : null;
    },

    /** The newest checks, newest first. */
    async latestA11yChecks(limit: number): Promise<A11yCheck[]> {
      return ((await latest.all(limit)) as CheckRow[]).map(toCheck);
    },

    /** Stamp an install's check told to `role` at `at`, where never told: whether it was claimed. */
    async claimA11yCheck(version: string, role: string, at: string): Promise<boolean> {
      return (await found.claim([{ version }], role, at)).length > 0;
    },

    /** Undo `claimA11yCheck` for words that never arrived, where the stamp is still that claim's. */
    async unclaimA11yCheck(version: string, role: string, at: string): Promise<void> {
      await found.unclaim([{ version }], role, at);
    },

    /** What afk's pages of one thing are read at: the oldest of each on `productId`. */
    async a11yThingsOf(productId: string): Promise<A11yThings> {
      const row = (await things.get({ product: productId })) as Record<string, string | null>;
      return {
        client: row.client,
        todo: row.todo,
        session: row.session,
        design: row.design,
        designBoard: row.design_board,
        landing: row.landing,
        doc: row.doc,
        epic: row.epic,
        card: row.card,
        attached: row.attached,
        attachedTo: row.attached_to,
        journey: row.journey,
        exploration: row.exploration,
        kept: row.kept,
        keptBy: row.kept_by,
        unmanaged: row.unmanaged,
        team: row.team,
        inbox: {},
      };
    },

    /** Drop checks made before `beforeIso`. */
    async pruneA11yChecks(beforeIso: string): Promise<void> {
      await found.prune(beforeIso);
    },
  };
}

export type A11yChecks = ReturnType<typeof makeA11yChecks>;
