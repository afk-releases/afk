import { ALTITUDE_JOBS, plansEpics } from "../domain/jobs";
import type { PgDb } from "./connection";
import type { TodoActor } from "../domain/todos";
import { BY_SET, byParam } from "./todo-history";
import type { Driver } from "./driver-types";

/**
 * The found work already in epics, offered once to each epic's creator
 * (AFK-2929, Decided 8 and D3 of AFK-2908's plan).
 *
 * Since AFK-2929 only an exploration or the product manager puts a todo into
 * an epic, and found work goes to upkeep. What Dos and roles had already
 * filed into epics stays there only where the session that made the epic
 * claims it: everything else is released to upkeep (`epic_id = NULL`).
 *
 * The offer is columns on the epic (`claim_*`, migration
 * 20261026135439), so it needs no table of its own. Two of them keep the
 * sweep idempotent, as the review's stamp does: when its creator was told,
 * and how the offer settled. Nothing is held in memory, so a restart
 * carries on.
 */

/** The jobs whose filings are found work: every session job above a todo that doesn't plan into epics (`plansEpics`). */
export const FINDER_JOBS: readonly string[] = ALTITUDE_JOBS.filter((j) => !plansEpics(j));

/**
 * The offer, as one statement: for every epic homed on a product whose
 * Delivery lead is on (the scope Laurence ruled on 26 Oct 2026, read from
 * `product_roles` rather than named), the open todos in it that a finder
 * filed and nothing has started — no Do session ever, not on Activity.
 * A finder is a Do (a todo-altitude session) or a product session whose job
 * is one of `FINDER_JOBS`. A todo a person filed, or one with no filer
 * recorded, is never found work: a person's epic choice stands. An iced todo
 * is offered too, and released it stays iced.
 *
 * Written so it runs once, on the first boot that carries it (the migration's
 * seed): an epic already offered is passed over.
 */
const OFFER = `
  WITH found AS (
    SELECT e.id AS epic_id, t.id AS todo_id
      FROM epics e
      JOIN todos t ON t.epic_id = e.id
      JOIN sessions s ON s.id = t.creator_session_id
     WHERE EXISTS (SELECT 1 FROM product_roles pr WHERE pr.product_id = e.product_id AND pr.role = 'delivery_lead')
       AND e.claim_offered IS NULL
       AND t.state = 'open'
       AND t.on_activity_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM sessions d WHERE d.altitude = 'todo' AND d.attach_id = t.id)
       AND (s.altitude = 'todo'
            OR (s.altitude IN ('product', 'client') AND s.mode IN (${FINDER_JOBS.map((j) => `'${j}'`).join(", ")})))
  )
  UPDATE epics e
     SET claim_offered = o.ids, claim_creator = e.creator_session_id
    FROM (SELECT epic_id, jsonb_agg(todo_id ORDER BY todo_id) AS ids FROM found GROUP BY epic_id) o
   WHERE e.id = o.epic_id`;

/** The migration's seed (STEP_CODE): the offer, on the store as the step finds it. */
export async function offerFoundWork(driver: Pick<Driver, "query">): Promise<void> {
  await driver.query(OFFER, []);
}

/** One epic's offer, as the sweep and the settling tool read it. */
export interface EpicClaim {
  epicId: string;
  epicRef: string;
  epicTitle: string;
  productId: string;
  creatorSessionId: string | null;
  toldAt: string | null;
  settledAt: string | null;
  settledHow: "claimed" | "silent" | "unreachable" | null;
  /** What was offered: each todo, who filed it, and what came of it once settled. */
  todos: { id: string; ref: string; title: string; filer: string; claimed: boolean | null }[];
}

interface ClaimRow {
  epic_id: string;
  epic_ref: string;
  epic_title: string;
  product_id: string;
  creator_session_id: string | null;
  told_at: string | null;
  settled_at: string | null;
  settled_how: EpicClaim["settledHow"];
  todos_json: string | null;
}

export function makeEpicClaims(db: PgDb) {
  const SELECT = `
    SELECT e.id AS epic_id, e.ref AS epic_ref, e.title AS epic_title, e.product_id, e.claim_creator AS creator_session_id,
           e.claim_told_at AS told_at, e.claim_settled_at AS settled_at, e.claim_settled_how AS settled_how,
           (SELECT json_agg(json_build_object('id', t.id, 'ref', t.ref, 'title', t.title,
                                              'filer', coalesce(s.ref, s.title, 'a session'),
                                              'claimed', CASE WHEN e.claim_settled_at IS NULL THEN NULL
                                                              ELSE coalesce(e.claim_kept, '[]'::jsonb) @> to_jsonb(t.id) END)
                            ORDER BY t.ref)
              FROM todos t
              LEFT JOIN sessions s ON s.id = t.creator_session_id
             WHERE t.id IN (SELECT jsonb_array_elements_text(e.claim_offered))) AS todos_json
      FROM epics e`;

  function toClaim(r: ClaimRow): EpicClaim {
    const todos = (typeof r.todos_json === "string" ? JSON.parse(r.todos_json) : r.todos_json) ?? [];
    return {
      epicId: r.epic_id,
      epicRef: r.epic_ref,
      epicTitle: r.epic_title,
      productId: r.product_id,
      creatorSessionId: r.creator_session_id,
      toldAt: r.told_at,
      settledAt: r.settled_at,
      settledHow: r.settled_how,
      todos,
    };
  }

  /** Re-run the offer: passes over every epic already offered, so only a test's fresh seed adds anything. */
  async function offerFoundWorkNow(): Promise<void> {
    await db.prepare(OFFER).run();
  }

  /** One epic's offer, by the epic's id, or null where it was never offered. */
  async function getEpicClaim(epicId: string): Promise<EpicClaim | null> {
    const row = (await db.prepare(`${SELECT} WHERE e.id = ? AND e.claim_offered IS NOT NULL`).get(epicId)) as ClaimRow | undefined;
    return row ? toClaim(row) : null;
  }

  /** Every offer still to tell its creator, oldest first. */
  async function epicClaimsToTell(): Promise<EpicClaim[]> {
    const rows = (await db
      .prepare(`${SELECT} WHERE e.claim_offered IS NOT NULL AND e.claim_settled_at IS NULL AND e.claim_told_at IS NULL ORDER BY e.ref`)
      .all()) as ClaimRow[];
    return rows.map(toClaim);
  }

  /** Every offer told before `before` and still unsettled: a creator that stayed silent. */
  async function epicClaimsSilentSince(before: string): Promise<EpicClaim[]> {
    const rows = (await db
      .prepare(`${SELECT} WHERE e.claim_offered IS NOT NULL AND e.claim_settled_at IS NULL AND e.claim_told_at < ? ORDER BY e.claim_told_at`)
      .all(before)) as ClaimRow[];
    return rows.map(toClaim);
  }

  /** Every offer, settled or not: what the closing body lists. */
  async function listEpicClaims(): Promise<EpicClaim[]> {
    return ((await db.prepare(`${SELECT} WHERE e.claim_offered IS NOT NULL ORDER BY e.ref`).all()) as ClaimRow[]).map(toClaim);
  }

  /** Stamp an offer told, now, before the reach; false where it already was, or has settled. */
  async function markEpicClaimTold(epicId: string): Promise<boolean> {
    const r = await db
      .prepare(
        `UPDATE epics SET claim_told_at = statement_timestamp()
          WHERE id = ? AND claim_offered IS NOT NULL AND claim_told_at IS NULL AND claim_settled_at IS NULL`,
      )
      .run(epicId);
    return r.changes > 0;
  }

  /** Take the stamp back: the start that would have told the creator failed (AFK-548), so the next tick tries again. */
  async function unmarkEpicClaimTold(epicId: string): Promise<void> {
    await db.prepare("UPDATE epics SET claim_told_at = NULL WHERE id = ? AND claim_settled_at IS NULL").run(epicId);
  }

  /**
   * Settle an offer: each listed todo whose id is in `claimed` stays in the
   * epic, and every other is released to upkeep — taken out of the epic where
   * it is still in it and still unstarted, so one a Do picked up meanwhile
   * finishes where it is. Null where the offer had already settled, or never
   * existed: an offer settles once.
   */
  async function settleEpicClaim(
    actor: TodoActor | null,
    epicId: string,
    how: "claimed" | "silent" | "unreachable",
    claimed: readonly string[],
    by: string | null,
  ): Promise<EpicClaim | null> {
    return await db.transaction(async () => {
      const done = await db
        .prepare(
          `UPDATE epics SET claim_settled_at = statement_timestamp(), claim_settled_how = ?, claim_settled_by = ?,
                  claim_told_at = coalesce(claim_told_at, statement_timestamp()),
                  claim_kept = (SELECT coalesce(jsonb_agg(value), '[]'::jsonb) FROM jsonb_array_elements_text(claim_offered) AS value
                                 WHERE value IN (SELECT json_array_elements_text(?::json)))
            WHERE id = ? AND claim_offered IS NOT NULL AND claim_settled_at IS NULL`,
        )
        .run(how, by, JSON.stringify(claimed), epicId);
      if (done.changes === 0) return null;
      await db
        .prepare(
          `UPDATE todos SET epic_id = NULL
            WHERE epic_id = ? AND state = 'open' AND on_activity_at IS NULL
              AND id IN (SELECT jsonb_array_elements_text(claim_offered) FROM epics WHERE id = ?)
              AND id NOT IN (SELECT jsonb_array_elements_text(claim_kept) FROM epics WHERE id = ?)
              AND ${BY_SET}`,
        )
        .run(epicId, epicId, epicId, byParam(actor));
      return await getEpicClaim(epicId);
    })();
  }

  return {
    offerFoundWorkNow,
    getEpicClaim,
    epicClaimsToTell,
    epicClaimsSilentSince,
    listEpicClaims,
    markEpicClaimTold,
    unmarkEpicClaimTold,
    settleEpicClaim,
  };
}
