import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import type { PlaceNext, PlaceNextRedirect, PlaceNextRow, PlaceNextState } from "../domain/activity";
import type { Actor } from "../domain/jobs";

/**
 * What to place next (AFK-1952, P3 of AFK-1909's plan): one record per
 * run-out. The sweep asks for it (`requestPlaceNext`, 'preparing'), the
 * product manager's list opens it (`preparePlaceNext`), and a person's Place
 * in this order settles it (`settlePlaceNext`). A Redirect is written on it
 * and keeps it open until the product manager prepares it again. At most one
 * is preparing or open per product (`idx_place_nexts_one_open`). A row is
 * never deleted: History reads the settled ones, and a placed one opens
 * `place_epic`'s gate (`roadmapReachedUser`).
 */

interface PlaceNextRowDb {
  id: string;
  product_id: string;
  state: PlaceNextState;
  requested_at: string;
  run_out_at: string | null;
  per_day: number | null;
  version: number;
  prepared_at: string | null;
  rows: string;
  design_id: string | null;
  design_version: number | null;
  redirects: string;
  placed: string;
  waiting: string;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
  settled_note: string | null;
  settled_by_person_id: string | null;
  settled_by_person_name: string | null;
}

const NOW = "statement_timestamp()";

function placeNextOf(r: PlaceNextRowDb): PlaceNext {
  return {
    id: r.id,
    productId: r.product_id,
    state: r.state,
    requestedAt: r.requested_at,
    runOutAt: r.run_out_at,
    perDay: r.per_day,
    version: r.version,
    preparedAt: r.prepared_at,
    rows: JSON.parse(r.rows) as PlaceNextRow[],
    designId: r.design_id,
    designVersion: r.design_version,
    redirects: JSON.parse(r.redirects) as PlaceNextRedirect[],
    placed: JSON.parse(r.placed) as string[],
    waiting: JSON.parse(r.waiting) as string[],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    settledAt: r.settled_at,
    settledBy: r.settled_by_person_id ? { id: r.settled_by_person_id, name: r.settled_by_person_name ?? "" } : null,
    settledNote: r.settled_note,
  };
}

export function makePlaceNexts(db: PgDb) {
  const getStmt = db.prepare("SELECT * FROM place_nexts WHERE id = ?");
  const currentStmt = db.prepare("SELECT * FROM place_nexts WHERE product_id = ? AND state IN ('preparing','open')");
  const lastDrawnStmt = db.prepare(
    "SELECT * FROM place_nexts WHERE product_id = ? AND design_id IS NOT NULL ORDER BY COALESCE(prepared_at, created_at) DESC, rowid DESC LIMIT 1",
  );
  const placedStmt = db.prepare("SELECT 1 FROM place_nexts WHERE product_id = ? AND state = 'placed' LIMIT 1");
  const insertStmt = db.prepare(
    `INSERT INTO place_nexts (id, product_id, run_out_at, per_day, requested_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  const reaskStmt = db.prepare("UPDATE place_nexts SET requested_at = ?, run_out_at = COALESCE(?, run_out_at), per_day = COALESCE(?, per_day) WHERE id = ? AND state IN ('preparing','open')");
  const prepareStmt = db.prepare(
    `UPDATE place_nexts SET state = 'open', version = version + 1, prepared_at = ${NOW}, updated_at = ${NOW},
        rows = ?, design_id = ?, design_version = ?, run_out_at = ?, per_day = ?, creator_session_id = COALESCE(creator_session_id, ?)
      WHERE id = ? AND state IN ('preparing','open')`,
  );
  const redirectStmt = db.prepare("UPDATE place_nexts SET redirects = ? WHERE id = ? AND state = 'open'");
  const settleStmt = db.prepare(
    `UPDATE place_nexts SET state = ?, settled_at = ${NOW}, settled_note = ?, settled_by_person_id = ?, settled_by_person_name = ?, placed = ?, waiting = ?
      WHERE id = ? AND state IN ('preparing','open')`,
  );

  async function getPlaceNext(id: string): Promise<PlaceNext | null> {
    const row = (await getStmt.get(id)) as PlaceNextRowDb | undefined;
    return row ? placeNextOf(row) : null;
  }

  /** The product's one still preparing or open, if any: what the sweep and the product manager's tool ask after. */
  async function currentPlaceNext(productId: string): Promise<PlaceNext | null> {
    const row = (await currentStmt.get(productId)) as PlaceNextRowDb | undefined;
    return row ? placeNextOf(row) : null;
  }

  /** The newest one that carried a drawing of the Roadmap: a fresh one shows it until the Roadmap changes. */
  async function lastDrawnPlaceNext(productId: string): Promise<PlaceNext | null> {
    const row = (await lastDrawnStmt.get(productId)) as PlaceNextRowDb | undefined;
    return row ? placeNextOf(row) : null;
  }

  /** Whether a person has ever placed from one on this product: it opens `place_epic`'s gate. */
  async function hasPlacedPlaceNext(productId: string): Promise<boolean> {
    return (await placedStmt.get(productId)) !== undefined;
  }

  /** Every one open on these products, prepared at least once: the Inbox's items. */
  async function listOpenPlaceNextsIn(productIds: string[]): Promise<PlaceNext[]> {
    if (productIds.length === 0) return [];
    const rows = (await db
      .prepare(
        "SELECT * FROM place_nexts WHERE product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND state = 'open' ORDER BY created_at, rowid",
      )
      .all(JSON.stringify([...new Set(productIds)]))) as PlaceNextRowDb[];
    return rows.map(placeNextOf);
  }

  /** Every one on a product that listed this proposal, newest first: where its Accept places its epic. */
  async function placeNextsListing(productId: string, proposalId: string): Promise<PlaceNext[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM place_nexts WHERE product_id = ? AND state IN ('open','placed')
           AND EXISTS (SELECT 1 FROM json_array_elements(rows::json) AS r WHERE r->>'proposalId' = ?)
         ORDER BY COALESCE(prepared_at, created_at) DESC, rowid DESC`,
      )
      .all(productId, proposalId)) as PlaceNextRowDb[];
    return rows.map(placeNextOf);
  }

  /**
   * The sweep's ask for one: a fresh record, preparing, with the run-out it
   * saw, stamped at the sweep's own `at`, so the re-ask it decides later
   * reads one clock. Null where one is already preparing or open on the product.
   */
  async function requestPlaceNext(productId: string, runOutAt: string | null, perDay: number | null, at: Date = new Date()): Promise<PlaceNext | null> {
    const id = randomUUID();
    if ((await insertStmt.run(id, productId, runOutAt, perDay, at.toISOString())).changes === 0) return null;
    return getPlaceNext(id);
  }

  /**
   * Asked again, at the sweep's `at`: a preparing one the product manager
   * never prepared, or an open one whose Redirect it never redrew.
   */
  async function reaskPlaceNext(id: string, at: Date, runOutAt: string | null = null, perDay: number | null = null): Promise<boolean> {
    return (await reaskStmt.run(at.toISOString(), runOutAt, perDay, id)).changes > 0;
  }

  /** The product manager's list, in order, and its drawing: the item opens, or refreshes in place, unread again. */
  async function preparePlaceNext(
    id: string,
    input: { rows: PlaceNextRow[]; designId: string | null; designVersion: number | null; runOutAt: string | null; perDay: number | null; sessionId: string | null },
  ): Promise<PlaceNext | null> {
    const changed = await prepareStmt.run(
      JSON.stringify(input.rows),
      input.designId,
      input.designVersion,
      input.runOutAt,
      input.perDay,
      input.sessionId,
      id,
    );
    return changed.changes > 0 ? getPlaceNext(id) : null;
  }

  /** A person's Redirect on the version shown: false where it is not open, or that version was already redirected. */
  async function redirectPlaceNext(id: string, note: string, by: Actor | null): Promise<PlaceNext | null> {
    return db.transaction(async () => {
      const p = await getPlaceNext(id);
      if (!p || p.state !== "open" || p.redirects.at(-1)?.version === p.version) return null;
      const redirects: PlaceNextRedirect[] = [...p.redirects, { note, at: new Date().toISOString(), version: p.version, by }];
      await redirectStmt.run(JSON.stringify(redirects), id);
      return getPlaceNext(id);
    })();
  }

  /** Settled: placed by a person's press, with what it placed and left waiting, or withdrawn by the product manager. Null where already settled. */
  async function settlePlaceNext(
    id: string,
    state: "placed" | "withdrawn",
    opts: { note?: string | null; by?: Actor | null; placed?: string[]; waiting?: string[] } = {},
  ): Promise<PlaceNext | null> {
    const changed = await settleStmt.run(
      state,
      opts.note ?? null,
      opts.by?.id ?? null,
      opts.by?.name ?? null,
      JSON.stringify(opts.placed ?? []),
      JSON.stringify(opts.waiting ?? []),
      id,
    );
    return changed.changes > 0 ? getPlaceNext(id) : null;
  }

  return {
    getPlaceNext,
    currentPlaceNext,
    lastDrawnPlaceNext,
    hasPlacedPlaceNext,
    listOpenPlaceNextsIn,
    placeNextsListing,
    requestPlaceNext,
    reaskPlaceNext,
    preparePlaceNext,
    redirectPlaceNext,
    settlePlaceNext,
  };
}

export type PlaceNexts = ReturnType<typeof makePlaceNexts>;
