import { siemQueue } from "./siem";
import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import { keptRows } from "./delivery-keep";
import { refuseUnmanagedById } from "./unmanaged";
import { APPROVERS, MOVE_TEXT_CHARS, type Delivery, type DeliveryMove, type VersionDelivery, type EvidenceItem, type ChangeItem, type DeliveryState, type DeliveryQuery } from "../domain/declared-tools";
import type { DeliveryTarget, DeliveryTargetSpec } from "../domain/releases";
import type { Actor } from "../domain/jobs";

export interface TargetRow {
  id: string;
  product_id: string;
  name: string;
  spec: string;
  created_at: string;
  updated_at: string;
}

export interface DeliveryRow {
  id: string;
  product_id: string;
  target: string;
  version: string;
  state: DeliveryState;
  changes: string;
  change_text: string;
  pins: string;
  session_id: string | null;
  job: string | null;
  what: string | null;
  judgement: string | null;
  output: string | null;
  evidence: string;
  created_at: string;
  confirmed_at: string | null;
  confirmed_by: string | null;
  accepted_at: string | null;
  accepted_by: string | null;
  accepted_by_name: string | null;
  made_on_item: string | null;
  held_at: string | null;
  finished_at: string | null;
}

/** The columns Releases by version reads of a delivery. */
const VERSION_DELIVERY_COLUMNS = `id, target, version, state, job,
              left(what, ${MOVE_TEXT_CHARS}) AS what, left(judgement, ${MOVE_TEXT_CHARS}) AS judgement, left(output, ${MOVE_TEXT_CHARS}) AS output,
              changes <> '[]' AS changed, created_at, confirmed_at, finished_at`;
/**
 * Releases by version's deliveries (AFK-6186), shared by its read and its
 * stamp: each placed target's deliveries since a time, and at least its
 * newest few whatever their age (AFK-8984); parameters `since`, `per`, the
 * product. A change set is written whole by `JSON.stringify`, so `<> '[]'`
 * tells an empty one by its length, without reading a large one out of its
 * TOAST.
 */
const versionDeliveries = `SELECT m.* FROM delivery_targets k
     CROSS JOIN LATERAL (
       SELECT ${VERSION_DELIVERY_COLUMNS} FROM deliveries
        WHERE product_id = k.product_id AND target = k.name AND created_at >= ?::timestamptz
       UNION
       (SELECT ${VERSION_DELIVERY_COLUMNS} FROM deliveries
         WHERE product_id = k.product_id AND target = k.name
         ORDER BY created_at DESC
         LIMIT ?)
     ) m
    WHERE k.product_id = ? AND jsonb_typeof(k.spec::jsonb -> 'place') = 'object'
    ORDER BY m.created_at DESC, m.id`;

export const toTarget = (r: TargetRow): DeliveryTarget => ({
  id: r.id,
  productId: r.product_id,
  name: r.name,
  spec: JSON.parse(r.spec) as DeliveryTargetSpec,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const toDelivery = (r: DeliveryRow): Delivery => ({
  id: r.id,
  productId: r.product_id,
  target: r.target,
  version: r.version,
  state: r.state,
  changes: JSON.parse(r.changes) as ChangeItem[],
  changeText: r.change_text,
  pins: JSON.parse(r.pins || "{}") as Record<string, string>,
  sessionId: r.session_id,
  job: r.job,
  what: r.what,
  judgement: r.judgement,
  output: r.output,
  evidence: JSON.parse(r.evidence || "[]") as EvidenceItem[],
  createdAt: r.created_at,
  confirmedAt: r.confirmed_at,
  confirmedBy: r.confirmed_by ?? null,
  acceptedAt: r.accepted_at ?? null,
  acceptedBy: r.accepted_by ? { id: r.accepted_by, name: r.accepted_by_name ?? "" } : null,
  madeOnItem: r.made_on_item,
  heldAt: r.held_at ?? null,
  finishedAt: r.finished_at,
});

/** What an evaluation writes: a delivery waiting on its confirming call. */
export interface EvaluatedDelivery {
  productId: string;
  target: string;
  version: string;
  changes: ChangeItem[];
  changeText: string;
  pins: Record<string, string>;
  sessionId: string | null;
  job: string | null;
  /** What its chain step's gates read at evaluation (AFK-1002); none for a target in no chain. */
  evidence?: EvidenceItem[];
}

/** What a refusal writes where nothing was evaluated: whose try at which version, and why it was refused. */
export interface RefusedDelivery extends Pick<EvaluatedDelivery, "productId" | "target" | "version" | "changeText" | "job"> {
  what: string;
  judgement: string;
}

/** How a delivery moves on: its state, and whatever the step adds. */
export interface DeliveryPatch {
  state?: DeliveryState;
  what?: string | null;
  judgement?: string | null;
  output?: string | null;
  confirmedAt?: string | null;
  /** The session whose confirming call ran it (AFK-9220). */
  confirmedBy?: string | null;
  /** When a person accepted its card (AFK-3125). */
  acceptedAt?: string | null;
  /** The person who accepted it, and their name then (AFK-9669), where a person did. */
  acceptedBy?: Actor | null;
  /** The stored Delivery item whose Accept afk's own confirming call rested on (AFK-11872). */
  madeOnItem?: string | null;
  finishedAt?: string | null;
  evidence?: EvidenceItem[];
}

const now = () => new Date().toISOString();

/**
 * The client's connection a target delivers through, which its `deliver`
 * use names: a Vercel target's team (AFK-9817), and a publish target's
 * owner on GitHub, reached through an installation of afk's GitHub App
 * (AFK-12418). Null for any other target, and for a publish target's
 * stand-in, which no connection reaches.
 */
function deliverReachOf(spec: DeliveryTargetSpec | null): { tool: "vercel" | "github-app"; reach: string } | null {
  if (spec?.kind === "vercel") return { tool: "vercel", reach: spec.team };
  if (spec?.kind === "publish" && !spec.to.startsWith("stub://")) return { tool: "github-app", reach: spec.to.split("/")[0] };
  return null;
}

/** The two writes that put a delivery on the record: an evaluation, and a try refused before one. */
function deliveryRecords(db: PgDb, deliveryRow: (id: string) => Promise<DeliveryRow | undefined>, siemDelivery: (d: Delivery) => Promise<void>) {
  const insert = async (d: EvaluatedDelivery & { state: DeliveryState; at: string; what: string | null; judgement: string | null; finishedAt: string | null }): Promise<Delivery> => {
    const id = randomUUID();
    await db.prepare(
      `INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, pins, session_id, job, evidence, created_at, what, judgement, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, d.productId, d.target, d.version, d.state, JSON.stringify(d.changes), d.changeText, JSON.stringify(d.pins), d.sessionId, d.job, JSON.stringify(d.evidence ?? []), d.at, d.what, d.judgement, d.finishedAt);
    return toDelivery((await deliveryRow(id))!);
  };
  return {
    async recordEvaluation(input: EvaluatedDelivery): Promise<Delivery> {
      const at = now();
      await db.prepare("UPDATE deliveries SET state = 'superseded', finished_at = ? WHERE product_id = ? AND target = ? AND state = 'evaluated'").run(
        at, input.productId, input.target,
      );
      return await insert({ ...input, state: "evaluated", at, what: null, judgement: null, finishedAt: null });
    },

    /**
     * A try refused before anything was evaluated, on the record as a
     * delivery already `refused` (AFK-15292). It writes that row alone: an
     * evaluation standing on the target, and the Delivery item on it, stay
     * as they were, where `recordEvaluation` would supersede it.
     */
    async recordRefusal(tried: RefusedDelivery, at: string = now()): Promise<Delivery> {
      const d = await insert({ ...tried, changes: [], pins: {}, sessionId: null, state: "refused", at, finishedAt: at });
      await siemDelivery(d);
      return d;
    },
  };
}

/**
 * Delivery targets and deliveries (AFK-636, ADR 0064). A target is one row
 * per product and name, written only once the user has accepted it on a
 * card. A delivery is one row per evaluation, carried through its confirming
 * call to how it ended: the record of who asked, the change set, the
 * judgement and the result.
 */
export function makeDeliveries(db: PgDb) {
  const siem = siemQueue(db);
  const targetRow = async (productId: string, name: string) =>
    (await db.prepare("SELECT * FROM delivery_targets WHERE product_id = ? AND name = ?").get(productId, name)) as TargetRow | undefined;
  /** A list's rows, kept for the rest of a promote sweep tick outside a transaction (`delivery-keep.ts`, AFK-13771). */
  const deliveryRows = async (sql: string, args: unknown[]): Promise<DeliveryRow[]> => {
    const read = async () => (await db.prepare(sql).all(...args)) as DeliveryRow[];
    return db.inTransaction() ? await read() : await keptRows(db.generations, JSON.stringify([sql, args]), read);
  };
  const deliveryRow = async (id: string) => (await db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id)) as DeliveryRow | undefined;
  /** A delivery's record for the SIEM export, sent as each change of its state is written (AFK-1061). */
  const siemDelivery = (d: Delivery) => siem({ stream: "delivery", sessionId: d.sessionId, productId: d.productId, record: { ...d } });
  async function putDeliveryTarget(productId: string, name: string, spec: DeliveryTargetSpec): Promise<DeliveryTarget> {
    await refuseUnmanagedById(db, productId, "delivers it anywhere");
    const at = now();
    const prior = await targetRow(productId, name);
    if (prior) await db.prepare("UPDATE delivery_targets SET spec = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(spec), at, prior.id);
    else {
      await db.prepare("INSERT INTO delivery_targets (id, product_id, name, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        randomUUID(), productId, name, JSON.stringify(spec), at, at,
      );
    }
    await syncDeliverUse(productId, name, spec);
    return toTarget((await targetRow(productId, name))!);
  }
  /**
   * A Vercel target's `deliver` use of its client's connection to its team
   * (AFK-9817), and a publish target's of its client's installation of afk's
   * GitHub App on the owner it publishes to (AFK-12418), kept in step with
   * the declaration on every write, whatever wrote it: a use through another
   * connection, or on a target that is neither or is gone, goes, and one is
   * made where a connection of the client's reaches the team or owner and
   * none stands.
   */
  async function syncDeliverUse(productId: string, name: string, spec: DeliveryTargetSpec | null): Promise<void> {
    const reach = deliverReachOf(spec);
    await db
      .prepare(
        `DELETE FROM connection_uses u USING connections c
          WHERE u.connection_id = c.id AND u.product_id = ? AND u.purpose = 'deliver' AND u.scope = ? AND (?::text IS NULL OR c.tool <> ? OR lower(c.reach) <> lower(?))`,
      )
      .run(productId, name, reach?.tool ?? null, reach?.tool ?? null, reach?.reach ?? null);
    if (!reach) return;
    await db
      .prepare(
        `INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope, public)
         SELECT ?, c.id, p.id, 'deliver', ?, false FROM connections c JOIN products p ON p.client_id = c.client_id
          WHERE p.id = ? AND c.tool = ? AND lower(c.reach) = lower(?)
            AND NOT EXISTS (SELECT 1 FROM connection_uses u WHERE u.product_id = p.id AND u.purpose = 'deliver' AND u.scope = ?)
          ORDER BY c.created_at LIMIT 1`,
      )
      .run(randomUUID(), name, productId, reach.tool, reach.reach, name);
  }
  /**
   * A target goes with its proposal (AFK-6683), inside the caller's transaction: the target row first, which waits for a
   * proposal write holding it and keeps any later one out, then the proposal, so no wake reads one for a target that is gone.
   */
  async function dropTarget(productId: string, name: string): Promise<boolean> {
    const gone = (await db.prepare("DELETE FROM delivery_targets WHERE product_id = ? AND name = ?").run(productId, name)).changes > 0;
    await db.prepare("DELETE FROM delivery_proposals WHERE product_id = ? AND target = ?").run(productId, name);
    await syncDeliverUse(productId, name, null);
    return gone;
  }
  return {
    async getDeliveryTarget(productId: string, name: string): Promise<DeliveryTarget | null> {
      const r = await targetRow(productId, name);
      return r ? toTarget(r) : null;
    },

    async listDeliveryTargets(productId: string): Promise<DeliveryTarget[]> {
      return ((await db.prepare("SELECT * FROM delivery_targets WHERE product_id = ? ORDER BY name").all(productId)) as TargetRow[]).map(toTarget);
    },

    /** A product's targets as one hash: it moves with any of theirs, and with no other product's (AFK-6186). */
    async targetsStamp(productId: string): Promise<string> {
      const r = (await db
        .prepare("SELECT md5(coalesce(string_agg(name || ':' || spec, ',' ORDER BY name), '')) AS stamp FROM delivery_targets WHERE product_id = ?")
        .get(productId)) as { stamp: string };
      return r.stamp;
    },

    /**
     * Every product's targets, by product then name, in one statement,
     * remembered until a target is written (AFK-2129): what a read across
     * products, such as Releases or the published repos, takes in place of
     * a read a product.
     */
    async listAllDeliveryTargets(): Promise<DeliveryTarget[]> {
      return db.cached(["delivery_targets"], "targets:all", async () =>
        ((await db.prepare("SELECT * FROM delivery_targets ORDER BY product_id, name").all()) as TargetRow[]).map(toTarget),
      );
    },

    putDeliveryTarget,

    /**
     * Write several targets with no card, only where each still reads as the
     * call that decided so read it (AFK-7228): in one transaction, each row
     * locked and compared with `was` (null for one that wasn't there), then
     * `still`, the decision read again on the locked rows, then every write,
     * a null spec removing that target. False, with nothing written, where
     * one moved or the decision no longer holds.
     */
    async writeTargetsIf(
      productId: string,
      writes: { name: string; was: DeliveryTargetSpec | null; spec: DeliveryTargetSpec | null }[],
      still: () => Promise<boolean> = async () => true,
    ): Promise<boolean> {
      return await db.transaction(async () => {
        for (const w of writes) {
          const row = (await db.prepare("SELECT * FROM delivery_targets WHERE product_id = ? AND name = ? FOR UPDATE").get(productId, w.name)) as TargetRow | undefined;
          if (JSON.stringify(row ? toTarget(row).spec : null) !== JSON.stringify(w.was)) return false;
        }
        if (!(await still())) return false;
        for (const w of writes) {
          if (w.spec) await putDeliveryTarget(productId, w.name, w.spec);
          else await dropTarget(productId, w.name);
        }
        return true;
      })();
    },

    async removeDeliveryTarget(productId: string, name: string): Promise<boolean> {
      return await db.transaction(async () => await dropTarget(productId, name))();
    },

    ...deliveryRecords(db, deliveryRow, siemDelivery),

    async getDelivery(id: string): Promise<Delivery | null> {
      const r = await deliveryRow(id);
      return r ? toDelivery(r) : null;
    },

    /**
     * Write a delivery's patch. With `from`, only while it is still in that
     * state (AFK-7403): null where another call moved it on first, and
     * nothing is written.
     */
    async updateDelivery(id: string, patch: DeliveryPatch, opts: { from?: Delivery["state"] } = {}): Promise<Delivery | null> {
      const r = await deliveryRow(id);
      if (!r || (opts.from && r.state !== opts.from)) return null;
      const wrote = await db.prepare(
        `UPDATE deliveries SET state = ?, what = ?, judgement = ?, output = ?, confirmed_at = ?, confirmed_by = ?, accepted_at = ?, accepted_by = ?, accepted_by_name = ?, made_on_item = ?, finished_at = ?, evidence = ? WHERE id = ?${opts.from ? " AND state = ?" : ""}`,
      ).run(
        patch.state ?? r.state,
        patch.what !== undefined ? patch.what : r.what,
        patch.judgement !== undefined ? patch.judgement : r.judgement,
        patch.output !== undefined ? patch.output : r.output,
        patch.confirmedAt !== undefined ? patch.confirmedAt : r.confirmed_at,
        patch.confirmedBy !== undefined ? patch.confirmedBy : (r.confirmed_by ?? null),
        patch.acceptedAt !== undefined ? patch.acceptedAt : r.accepted_at,
        patch.acceptedBy !== undefined ? (patch.acceptedBy?.id ?? null) : (r.accepted_by ?? null),
        patch.acceptedBy !== undefined ? (patch.acceptedBy?.name ?? null) : (r.accepted_by_name ?? null),
        patch.madeOnItem !== undefined ? patch.madeOnItem : r.made_on_item,
        patch.finishedAt !== undefined ? patch.finishedAt : r.finished_at,
        patch.evidence !== undefined ? JSON.stringify(patch.evidence) : r.evidence,
        id,
        ...(opts.from ? [opts.from] : []),
      );
      if (opts.from && wrote.changes === 0) return null;
      const d = toDelivery((await deliveryRow(id))!);
      if (patch.state && patch.state !== r.state) await siemDelivery(d);
      return d;
    },

    /**
     * A confirming call came back held on lines a wait lifts (AFK-8400): stamped on the delivery only while
     * it is still evaluated, and nothing else on its row written, so a call that moved it on meanwhile keeps its move.
     */
    async markDeliveryHeld(id: string, at: string = now()): Promise<Delivery | null> {
      await db.prepare("UPDATE deliveries SET held_at = ? WHERE id = ? AND state = 'evaluated'").run(at, id);
      const r = await deliveryRow(id);
      return r ? toDelivery(r) : null;
    },

    /** A product's deliveries still waiting on their confirming call, newest first; every product's where none is named (the replays clock's, AFK-4477). */
    async evaluatedDeliveries(productId?: string): Promise<Delivery[]> {
      const rows = await deliveryRows("SELECT * FROM deliveries WHERE state = 'evaluated' AND (?::text IS NULL OR product_id = ?) ORDER BY created_at DESC", [productId ?? null, productId ?? null]);
      return rows.map(toDelivery);
    },

    /**
     * Rewrite an evaluated delivery's evidence, only while it is still
     * evaluated (AFK-2496): a confirming call that moved it on since wrote
     * its own, and its state is never put back.
     */
    async setEvaluatedEvidence(id: string, evidence: EvidenceItem[]): Promise<boolean> {
      return (await db.prepare("UPDATE deliveries SET evidence = ? WHERE id = ? AND state = 'evaluated'").run(JSON.stringify(evidence), id)).changes > 0;
    },

    /**
     * Rewrite one line of an evaluated delivery's evidence, the one with
     * `line.key`, only while it is still evaluated (AFK-4477): one statement
     * over the evidence as it stands, so a line another writer changed
     * meanwhile is never put back. Whether it wrote it.
     */
    async setEvaluatedLine(id: string, line: EvidenceItem): Promise<boolean> {
      return (
        await db
          .prepare(
            `UPDATE deliveries SET evidence = (
               SELECT coalesce(json_agg(CASE WHEN e.value->>'key' = ? THEN ?::json ELSE e.value END ORDER BY e.n), '[]'::json)::text
                 FROM json_array_elements(deliveries.evidence::json) WITH ORDINALITY AS e(value, n))
              WHERE id = ? AND state = 'evaluated' AND EXISTS (SELECT 1 FROM json_array_elements(deliveries.evidence::json) x WHERE x.value->>'key' = ?)`,
          )
          .run(line.key, JSON.stringify(line), id, line.key)
      ).changes > 0;
    },

    /**
     * Add a line to an evaluated delivery's evidence, at its end, only while
     * it is still evaluated and has no line with `line.key` (AFK-12481): a
     * gate its chain step gained after it was evaluated. One statement, so
     * two refreshes at once add it once. Whether it added it.
     */
    async addEvaluatedLine(id: string, line: EvidenceItem): Promise<boolean> {
      return (
        await db
          .prepare(
            `UPDATE deliveries SET evidence = (
               SELECT json_agg(x.v ORDER BY x.n)::text FROM (
                 SELECT e.value AS v, e.n FROM json_array_elements(coalesce(nullif(deliveries.evidence, ''), '[]')::json) WITH ORDINALITY AS e(value, n)
                 UNION ALL SELECT ?::json, 2147483647) x)
              WHERE id = ? AND state = 'evaluated' AND NOT EXISTS (SELECT 1 FROM json_array_elements(coalesce(nullif(deliveries.evidence, ''), '[]')::json) x WHERE x.value->>'key' = ?)`,
          )
          .run(JSON.stringify(line), id, line.key)
      ).changes > 0;
    },

    /**
     * The newest `per` deliveries of each of these targets, newest first, in
     * one statement (AFK-4457): what the park sweep reads the open delivery
     * cards against. Empty where no target is named.
     */
    async recentDeliveriesOf(targets: { productId: string; target: string }[], per = 50): Promise<Delivery[]> {
      if (targets.length === 0) return [];
      const keys = JSON.stringify(targets.map((t) => `${t.productId}/${t.target}`));
      const rows = (await db
        .prepare(
          `SELECT * FROM (
             SELECT d.*, row_number() OVER (PARTITION BY product_id, target ORDER BY created_at DESC) AS n
               FROM deliveries d
              WHERE product_id || '/' || target = ANY(ARRAY(SELECT json_array_elements_text(?::json)))
           ) x WHERE n <= ? ORDER BY created_at DESC`,
        )
        .all(keys, per)) as DeliveryRow[];
      return rows.map(toDelivery);
    },

    /**
     * Deployments' moves (AFK-5512): the newest `per` deliveries of each of
     * these targets, and of those the newest `limit` across them, newest
     * first, in one statement. Each target's rows come from its own index
     * range (`idx_deliveries_target`, LATERAL … LIMIT), so the read never
     * walks a target's older history, and it selects only the columns a move
     * shows: no change set, change text or pins, and the judgement and output
     * cut to `MOVE_TEXT_CHARS`, with the roles whose approval the whole
     * judgement records read before the cut (`approvedBy`, AFK-11460). A
     * target marked `chained` also has each move say whether its chain recorded a rollback line (`rollback`, AFK-6661),
     * read after the limit and only for a delivered move afk didn't make, so
     * the statement reads no more evidence than the moves it returns. It
     * matches the stored text rather than parsing it, a sixth of the cost: the
     * store writes evidence with `JSON.stringify`, which escapes every quote
     * inside a string, so `"key":"rollback"` is only ever an item's own key.
     */
    async deliveryMovesOf(targets: { productId: string; target: string; chained?: boolean }[], per: number, limit?: number): Promise<DeliveryMove[]> {
      if (targets.length === 0) return [];
      const keys = JSON.stringify(targets.map((t) => ({ p: t.productId, t: t.target, c: !!t.chained })));
      const rows = (await db
        .prepare(
          `SELECT m.*,
                  CASE WHEN m.c AND m.state = 'delivered' AND m.job IS DISTINCT FROM 'afk'
                       THEN (SELECT strpos(d.evidence, '"key":"rollback"') > 0 FROM deliveries d WHERE d.id = m.id)
                  END AS rollback
             FROM (
               SELECT k.c, l.* FROM json_to_recordset(?::json) AS k(p text, t text, c boolean)
                 CROSS JOIN LATERAL (
                   SELECT id, product_id, target, version, state, job,
                          left(judgement, ${MOVE_TEXT_CHARS}) AS judgement, left(output, ${MOVE_TEXT_CHARS}) AS output,
                          (SELECT coalesce(json_agg(r.role ORDER BY r.n), '[]') FROM json_array_elements_text(?::json) WITH ORDINALITY AS r(role, n)
                            WHERE strpos(judgement, '; approved by ' || r.role || ': ') > 0)::text AS approved_by,
                          created_at, confirmed_at, accepted_at, accepted_by, accepted_by_name, made_on_item, finished_at
                     FROM deliveries
                    WHERE product_id = k.p AND target = k.t
                    ORDER BY created_at DESC
                    LIMIT ?
                 ) l
                ORDER BY l.created_at DESC
                LIMIT ?
             ) m
            ORDER BY m.created_at DESC`,
        )
        .all(keys, JSON.stringify(APPROVERS), per, limit ?? null)) as (Pick<DeliveryRow, "id" | "product_id" | "target" | "version" | "state" | "job" | "judgement" | "output" | "created_at" | "confirmed_at" | "accepted_at" | "accepted_by" | "accepted_by_name" | "made_on_item" | "finished_at"> & { approved_by: string; c: boolean; rollback: boolean | null })[];
      return rows.map((r) => ({
        id: r.id,
        productId: r.product_id,
        target: r.target,
        version: r.version,
        state: r.state,
        job: r.job,
        judgement: r.judgement,
        output: r.output,
        // JSON text, as an array crosses the store both ways.
        approvedBy: JSON.parse(r.approved_by) as DeliveryMove["approvedBy"],
        createdAt: r.created_at,
        confirmedAt: r.confirmed_at,
        acceptedAt: r.accepted_at ?? null,
        acceptedBy: r.accepted_by ? { id: r.accepted_by, name: r.accepted_by_name ?? "" } : null,
        madeOnItem: r.made_on_item ?? null,
        finishedAt: r.finished_at,
        ...(r.c ? { rollback: !!r.rollback } : {}),
      }));
    },

    /**
     * Releases by version's deliveries (AFK-6186): every delivery to each of
     * the product's placed targets (a `place` in its spec) since `since`, and
     * at least each one's newest `per` whatever their age (AFK-8984), newest
     * first, each from its target's own index range as Deployments' moves are. Only what a version row shows: the
     * judgement, output and `what` cut to `MOVE_TEXT_CHARS`, and whether its
     * change set is empty, never the set itself, its text or its evidence.
     */
    async versionDeliveriesOf(productId: string, since: string, per: number): Promise<VersionDelivery[]> {
      const rows = (await db.prepare(versionDeliveries).all(since, per, productId)) as (Pick<DeliveryRow, "id" | "target" | "version" | "state" | "job" | "what" | "judgement" | "output" | "created_at" | "confirmed_at" | "finished_at"> & { changed: boolean })[];
      return rows.map((r) => ({
        id: r.id,
        target: r.target,
        version: r.version,
        state: r.state,
        job: r.job,
        what: r.what,
        judgement: r.judgement,
        output: r.output,
        changed: r.changed,
        createdAt: r.created_at,
        confirmedAt: r.confirmed_at,
        finishedAt: r.finished_at,
      }));
    },

    /** What `versionDeliveriesOf` would answer, as one hash: it moves exactly when that answer does. */
    async versionDeliveriesStamp(productId: string, since: string, per: number): Promise<string> {
      const r = (await db
        .prepare(`SELECT md5(coalesce(string_agg(row_to_json(v)::text, ',' ORDER BY v.created_at DESC, v.id), '')) AS stamp FROM (${versionDeliveries}) v`)
        .get(since, per, productId)) as { stamp: string };
      return r.stamp;
    },

    /**
     * What `lastDelivered` and `listDeliveries` (every delivery since a
     * target's last delivered one, AFK-8983) answer for each
     * of the product's targets, as one hash (AFK-3378): Releases' cheap read
     * of the deliveries table, moving with any of those rows, its output and
     * evidence included, and with no other product's. With `targets`, only
     * those targets' rows: a row of Releases' own cheap read (AFK-6102).
     */
    async releasesDeliveriesStamp(productId: string, targets?: string[]): Promise<string> {
      const only = targets ? " AND k.name = ANY(ARRAY(SELECT json_array_elements_text(?::json)))" : "";
      const named = targets ? [JSON.stringify(targets)] : [];
      const r = (await db
        .prepare(
          `SELECT md5(coalesce(string_agg(d.target || ':' || d.k || ':' || d.h, ',' ORDER BY d.target, d.k, d.n), '')) AS stamp FROM (
             SELECT k.name AS target, 'r' AS k, m.n, m.h FROM delivery_targets k
               CROSS JOIN LATERAL (
                 SELECT ROW_NUMBER() OVER (ORDER BY created_at DESC) AS n, md5(row_to_json(x)::text) AS h
                   FROM (SELECT * FROM deliveries WHERE product_id = k.product_id AND target = k.name
                           AND created_at >= coalesce((SELECT coalesce(l.finished_at, l.created_at) FROM deliveries l
                                                        WHERE l.product_id = k.product_id AND l.target = k.name AND l.state = 'delivered'
                                                        ORDER BY l.finished_at DESC LIMIT 1), '-infinity'::timestamptz)) x
               ) m
              WHERE k.product_id = ?${only}
             UNION ALL
             SELECT k.name, 'd', 1, (SELECT md5(row_to_json(x)::text) FROM deliveries x
                                      WHERE x.product_id = k.product_id AND x.target = k.name AND x.state = 'delivered'
                                      ORDER BY x.finished_at DESC LIMIT 1)
               FROM delivery_targets k WHERE k.product_id = ?${only}
           ) d`,
        )
        .get(productId, ...named, productId, ...named)) as { stamp: string };
      return r.stamp;
    },

    /**
     * Newest first; with `before`, only those created before it, as a read
     * made then would have listed them (AFK-8200). The rest of the query
     * narrows the read to the rows a gate judges (AFK-8983), so the row it
     * wants is never past `limit` behind rows it doesn't: a gate asks for
     * its row with `limit: 1`, and a read whose query already names only
     * the rows it judges with `limit: null`, every one of them.
     */
    async listDeliveries(productId: string, opts: DeliveryQuery & { limit?: number | null; beforeId?: string } = {}): Promise<Delivery[]> {
      const where = ["product_id = ?"];
      const args: unknown[] = [productId];
      const is = (sql: string, v: unknown) => (where.push(sql), args.push(v));
      if (opts.target) is("target = ?", opts.target);
      if (opts.state !== undefined) is("state = ANY(ARRAY(SELECT json_array_elements_text(?::json)))", JSON.stringify(typeof opts.state === "string" ? [opts.state] : opts.state));
      if (opts.version) is("version = ?", opts.version);
      if (opts.notVersion) is("version <> ?", opts.notVersion);
      if (opts.job) is("job = ?", opts.job);
      if (opts.before) is("created_at < ?", opts.before);
      if (opts.since) is("created_at >= ?", opts.since);
      if (opts.finishedBefore) is("finished_at < ?", opts.finishedBefore);
      if (opts.finishedSince) is("finished_at >= ?", opts.finishedSince);
      if (opts.acceptedSince) is("accepted_at >= ?", opts.acceptedSince);
      // A page past an earlier answer's last delivery, in the list's own order: a tie on the time by insertion (AFK-8984).
      if (opts.beforeId) is("(created_at, seq) < (SELECT created_at, seq FROM deliveries WHERE id = ?)", opts.beforeId);
      const rows = await deliveryRows(`SELECT * FROM deliveries WHERE ${where.join(" AND ")} ORDER BY created_at DESC, seq DESC LIMIT ?`, [...args, opts.limit === undefined ? 20 : opts.limit]);
      return rows.map(toDelivery);
    },

    /** Each product's targets' newest delivery: Overview's Worth a look (AFK-979), in one statement (AFK-981). */
    async latestDeliveries(): Promise<Delivery[]> {
      const rows = (await db
        .prepare(
          "SELECT * FROM (SELECT d.*, ROW_NUMBER() OVER (PARTITION BY product_id, target ORDER BY created_at DESC) AS newest FROM deliveries d) x WHERE newest = 1",
        )
        .all()) as DeliveryRow[];
      return rows.map(toDelivery);
    },

    /**
     * What `lastDelivered` and `listDeliveries` since it (every delivery
     * since a target's last delivered one, AFK-8983) answer for each of the
     * product's targets, in one statement (AFK-10890): Releases' cold read,
     * the rows `releasesDeliveriesStamp` hashes. A target with no delivered
     * delivery lists every delivery it has, as `listDeliveries` with no
     * `since` does. Cached, so every row of one read shares one statement and
     * each notes the table it read.
     */
    async releasesDeliveries(productId: string): Promise<Map<string, { last: Delivery | null; since: Delivery[] }>> {
      const rows = await db.cached(["deliveries"], `releases-deliveries:${productId}`, async () =>
        (await db
          .prepare(
            `WITH l AS (SELECT DISTINCT ON (target) target, id, coalesce(finished_at, created_at) AS since FROM deliveries
                         WHERE product_id = ? AND state = 'delivered' ORDER BY target, finished_at DESC)
             SELECT d.*, d.id = l.id AS is_last, d.created_at >= coalesce(l.since, '-infinity'::timestamptz) AS in_since
               FROM deliveries d LEFT JOIN l ON l.target = d.target
              WHERE d.product_id = ? AND (d.id = l.id OR d.created_at >= coalesce(l.since, '-infinity'::timestamptz))
              ORDER BY d.target, d.created_at DESC, d.seq DESC`,
          )
          .all(productId, productId)) as (DeliveryRow & { is_last: boolean | null; in_since: boolean })[],
      );
      const out = new Map<string, { last: Delivery | null; since: Delivery[] }>();
      for (const r of rows) {
        const at = out.get(r.target) ?? { last: null, since: [] };
        out.set(r.target, at);
        const d = toDelivery(r);
        if (r.is_last) at.last = d;
        if (r.in_since) at.since.push(d);
      }
      return out;
    },

    /**
     * Each target's newest delivered delivery of each of `versions`
     * (AFK-10890): what `ranOn` answers, for every target and version a read
     * judges, in one statement.
     */
    async newestDeliveredOf(productId: string, versions: string[]): Promise<Delivery[]> {
      if (versions.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT DISTINCT ON (target, version) * FROM deliveries
            WHERE product_id = ? AND state = 'delivered' AND version = ANY(ARRAY(SELECT json_array_elements_text(?::json)))
            ORDER BY target, version, created_at DESC, seq DESC`,
        )
        .all(productId, JSON.stringify(versions))) as DeliveryRow[];
      return rows.map(toDelivery);
    },

    /**
     * Each of `targets`' newest delivered delivery, as `listDeliveries` with
     * `state: "delivered"` and `limit: 1` answers it for one target, in one
     * statement, each from its target's own index range (AFK-11946).
     */
    async newestDeliveredOn(productId: string, targets: string[]): Promise<Delivery[]> {
      if (targets.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT l.* FROM json_array_elements_text(?::json) AS k(t)
             CROSS JOIN LATERAL (
               SELECT * FROM deliveries WHERE product_id = ? AND target = k.t AND state = 'delivered'
                ORDER BY created_at DESC, seq DESC LIMIT 1
             ) l`,
        )
        .all(JSON.stringify(targets), productId)) as DeliveryRow[];
      return rows.map(toDelivery);
    },

    async lastDelivered(productId: string, target: string): Promise<Delivery | null> {
      const r = (await db
        .prepare("SELECT * FROM deliveries WHERE product_id = ? AND target = ? AND state = 'delivered' ORDER BY finished_at DESC LIMIT 1")
        .get(productId, target)) as DeliveryRow | undefined;
      return r ? toDelivery(r) : null;
    },

    /**
     * Every version a target has delivered, each once, oldest first
     * (AFK-2607): the releases a hub's store has run the steps of. The
     * versions alone, so a long record costs no change sets.
     */
    async deliveredVersions(productId: string, target: string): Promise<string[]> {
      const rows = (await db
        .prepare("SELECT version FROM deliveries WHERE product_id = ? AND target = ? AND state = 'delivered' GROUP BY version ORDER BY MIN(created_at)")
        .all(productId, target)) as { version: string }[];
      return rows.map((r) => r.version);
    },

    async deliveriesDeliveredSince(since: string): Promise<Delivery[]> {
      const rows = (await db
        .prepare("SELECT * FROM deliveries WHERE state = 'delivered' AND finished_at >= ? ORDER BY finished_at")
        .all(since)) as DeliveryRow[];
      return rows.map(toDelivery);
    },

    /**
     * A product's deliveries that delivered, oldest first (AFK-3776): those
     * finished since `since`, and each target's last one before then, which
     * the first of them carries its range from. The record's export.
     */
    async deliveredOfProduct(productId: string, since: string): Promise<Delivery[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM deliveries d WHERE d.product_id = ? AND d.state = 'delivered'
             AND (d.finished_at >= ? OR d.id IN (
               SELECT DISTINCT ON (target) id FROM deliveries
                WHERE product_id = ? AND state = 'delivered' AND finished_at < ?
                ORDER BY target, finished_at DESC, id DESC))
           ORDER BY d.finished_at, d.id`,
        )
        .all(productId, since, productId, since)) as DeliveryRow[];
      return rows.map(toDelivery);
    },

    async runningDeliveries(): Promise<Delivery[]> {
      const rows = (await db.prepare("SELECT * FROM deliveries WHERE state = 'running' ORDER BY confirmed_at, created_at").all()) as DeliveryRow[];
      return rows.map(toDelivery);
    },

  };
}

export type Deliveries = ReturnType<typeof makeDeliveries>;
