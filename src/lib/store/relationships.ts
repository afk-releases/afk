import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { type Actor, type RoleJob } from "../domain/jobs";
import { ARCHITECTURE_TITLE } from "../domain/sessions";
import { RELATIONSHIP_KINDS, type Relationship, type RelationshipKind, type RelationshipPin, type RelationshipRelease, type RelationshipReleaseRead, type RelationshipWatch, type RelationshipWrite } from "../domain/relationships";

/**
 * Relationships between products of one client (AFK-2428, P3 of AFK-2399's
 * plan), `product_relationships`: what a provider gives a consumer. Written
 * only by `applyRelationshipWrites`, which an Architecture change's Accept
 * calls inside its own transaction, so a relationship and the text that
 * draws it are accepted together or not at all. Who may read one is
 * `relationships.ts`'s: these reads filter nothing.
 */

type RelationshipRow = {
  id: string;
  provider_id: string;
  consumer_id: string;
  kind: string;
  crosses: string;
  contract: string;
  evidence: string;
  roles: string;
  recorded_by: string;
  amendment_id: string | null;
  accepted_at: string | Date;
  accepted_by_person_id: string | null;
  accepted_by_person_name: string | null;
  release?: string | null;
  pin?: string | null;
  watch?: string | null;
  release_read?: string | null;
};

/** A JSON column's value, or null where it is empty or can't be read. */
function json<T>(v: string | null | undefined): T | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

/** A release ref as the store holds it, or null for one this release can't read. */
function releaseOf(v: string | null | undefined): RelationshipRelease | null {
  const r = json<RelationshipRelease>(v);
  if (!r || typeof r.repo !== "string") return null;
  if (r.ref === "main") return { repo: r.repo, ref: "main" };
  return r.ref === "tags" && typeof r.pattern === "string" ? { repo: r.repo, ref: "tags", pattern: r.pattern } : null;
}

const sameRelease = (a: RelationshipRelease | null, b: RelationshipRelease | null) => JSON.stringify(a) === JSON.stringify(b);

const iso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : v);

/** A kind the store holds, or `other` for one a later release wrote. */
function kindOf(kind: string): RelationshipKind {
  return (RELATIONSHIP_KINDS as readonly string[]).includes(kind) ? (kind as RelationshipKind) : "other";
}

function toRelationship(r: RelationshipRow): Relationship {
  return {
    id: r.id,
    providerId: r.provider_id,
    consumerId: r.consumer_id,
    kind: kindOf(r.kind),
    crosses: r.crosses,
    contract: r.contract,
    evidence: JSON.parse(r.evidence) as string[],
    roles: JSON.parse(r.roles) as RoleJob[],
    recordedBy: r.recorded_by,
    amendmentId: r.amendment_id,
    acceptedAt: iso(r.accepted_at),
    acceptedBy: r.accepted_by_person_id ? { id: r.accepted_by_person_id, name: r.accepted_by_person_name ?? "" } : null,
    release: releaseOf(r.release),
    pin: json<RelationshipPin>(r.pin),
    watch: json<RelationshipWatch>(r.watch),
    releaseRead: json<RelationshipReleaseRead>(r.release_read),
  };
}

export function makeRelationships(db: PgDb) {
  const ofStmt = db.prepare(
    `SELECT * FROM product_relationships WHERE provider_id = ? OR consumer_id = ? ORDER BY accepted_at, id`,
  );
  const byKeyStmt = db.prepare(
    `SELECT * FROM product_relationships WHERE provider_id = ? AND consumer_id = ? AND kind = ?`,
  );
  const upsertStmt = db.prepare(
    `INSERT INTO product_relationships
       (id, provider_id, consumer_id, kind, crosses, contract, evidence, roles, recorded_by, amendment_id, accepted_by_person_id, accepted_by_person_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider_id, consumer_id, kind) DO UPDATE SET
       crosses = EXCLUDED.crosses, contract = EXCLUDED.contract, evidence = EXCLUDED.evidence, roles = EXCLUDED.roles,
       recorded_by = EXCLUDED.recorded_by, amendment_id = EXCLUDED.amendment_id, accepted_at = statement_timestamp(),
       accepted_by_person_id = EXCLUDED.accepted_by_person_id, accepted_by_person_name = EXCLUDED.accepted_by_person_name`,
  );
  const removeStmt = db.prepare(`DELETE FROM product_relationships WHERE provider_id = ? AND consumer_id = ? AND kind = ?`);
  // A changed release ref starts its watch afresh: what was read under the old one says nothing of the new.
  const setReleaseStmt = db.prepare(
    `UPDATE product_relationships SET release = ?, watch = NULL, release_read = NULL WHERE provider_id = ? AND consumer_id = ? AND kind = ?`,
  );
  const setPinStmt = db.prepare(`UPDATE product_relationships SET pin = ? WHERE provider_id = ? AND consumer_id = ? AND kind = ?`);
  const byIdStmt = db.prepare(`SELECT * FROM product_relationships WHERE id = ?`);
  const watchedStmt = db.prepare(`SELECT * FROM product_relationships WHERE release IS NOT NULL ORDER BY accepted_at, id`);
  // Only while the release ref is still the one the sweep read: a ref an Accept changed meanwhile has its watch started afresh.
  const setWatchStmt = db.prepare(`UPDATE product_relationships SET watch = ? WHERE id = ? AND release::jsonb = ?::jsonb`);
  // Put back only the stamp a lost tell wrote: a later tick's, or one already put back, stays.
  const unstampStmt = db.prepare(`UPDATE product_relationships SET watch = ? WHERE id = ? AND watch = ?`);
  const readReleaseStmt = db.prepare(`UPDATE product_relationships SET release_read = ? WHERE id = ?`);
  // Whether a provider has an architect taking questions, as `rolesTakingQuestions` reads it: on, and
  // its Architecture (the oldest, as `signedDocFor` finds it) accepted.
  const providerArchitectStmt = db.prepare(
    `SELECT p.name,
            EXISTS (SELECT 1 FROM product_roles r WHERE r.product_id = p.id AND r.role = 'architect')
            AND COALESCE((SELECT d.accepted_at IS NOT NULL FROM documents d
                           WHERE d.product_id = p.id AND d.role_job = 'architect' AND d.title = ?
                           ORDER BY d.created_at LIMIT 1), false) AS takes
       FROM products p WHERE p.id = ?`,
  );

  /** Every relationship this product gives or uses, oldest first. */
  async function relationshipsOf(productId: string): Promise<Relationship[]> {
    return ((await ofStmt.all(productId, productId)) as RelationshipRow[]).map(toRelationship);
  }

  /** Every relationship touching any of these products, in one statement, oldest first. */
  async function relationshipsAmong(productIds: string[]): Promise<Relationship[]> {
    if (productIds.length === 0) return [];
    const ids = JSON.stringify([...new Set(productIds)]);
    return ((await db
      .prepare(
        `SELECT * FROM product_relationships
          WHERE provider_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
             OR consumer_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY accepted_at, id`,
      )
      .all(ids, ids)) as RelationshipRow[]).map(toRelationship);
  }

  /** The relationship recorded for this provider, consumer and kind, if one is. */
  async function relationshipByKey(providerId: string, consumerId: string, kind: RelationshipKind): Promise<Relationship | null> {
    const row = (await byKeyStmt.get(providerId, consumerId, kind)) as RelationshipRow | undefined;
    return row ? toRelationship(row) : null;
  }

  /**
   * Why an Architecture change of `recordedBy`'s can no longer record these
   * writes, decided again at its Accept, inside the accept's transaction:
   * a write whose provider isn't `recordedBy` stands only while that
   * provider has no architect taking questions. Null where every one stands.
   */
  async function relationshipWritesRefusal(writes: readonly RelationshipWrite[], recordedBy: string): Promise<string | null> {
    for (const providerId of new Set(writes.filter((w) => w.providerId !== recordedBy).map((w) => w.providerId))) {
      const row = (await providerArchitectStmt.get(ARCHITECTURE_TITLE, providerId)) as { name: string; takes: boolean } | undefined;
      if (row?.takes) {
        return `${row.name}'s architect now takes questions, and records what ${row.name} gives, so this change no longer records it — ask that architect instead`;
      }
    }
    return null;
  }

  /**
   * Apply an accepted Architecture change's relationship writes, recorded as
   * `recordedBy`'s architect's under the amendment and the person who
   * accepted it. Called inside the accept's transaction; a removal of one no
   * longer recorded removes nothing.
   */
  async function applyRelationshipWrites(writes: readonly RelationshipWrite[], recordedBy: string, amendmentId: string, by: Actor | null): Promise<void> {
    for (const w of writes) {
      if (w.action === "remove") {
        await removeStmt.run(w.providerId, w.consumerId, w.kind);
        continue;
      }
      await upsertStmt.run(
        randomUUID(),
        w.providerId,
        w.consumerId,
        w.kind,
        w.crosses,
        w.contract,
        JSON.stringify(w.evidence),
        JSON.stringify(w.roles),
        recordedBy,
        amendmentId,
        by?.id ?? null,
        by?.name ?? null,
      );
      // A write drafted before AFK-2660 names neither, and leaves what is recorded.
      if (w.release !== undefined) {
        const current = (await byKeyStmt.get(w.providerId, w.consumerId, w.kind)) as RelationshipRow | undefined;
        if (!sameRelease(releaseOf(current?.release), w.release)) await setReleaseStmt.run(w.release ? JSON.stringify(w.release) : null, w.providerId, w.consumerId, w.kind);
        if (!w.release) await setPinStmt.run(null, w.providerId, w.consumerId, w.kind);
      }
      if (w.pin !== undefined && w.release !== null) {
        const pin: RelationshipPin = { release: w.pin, commit: null, file: null, at: new Date().toISOString() };
        await setPinStmt.run(JSON.stringify(pin), w.providerId, w.consumerId, w.kind);
      }
    }
  }

  /** One relationship by its id. */
  async function relationshipById(id: string): Promise<Relationship | null> {
    const row = (await byIdStmt.get(id)) as RelationshipRow | undefined;
    return row ? toRelationship(row) : null;
  }

  /** Every relationship naming a release ref: the contract sweep's work (AFK-2660). */
  async function watchedRelationships(): Promise<Relationship[]> {
    return ((await watchedStmt.all()) as RelationshipRow[]).map(toRelationship);
  }

  /** What the contract sweep read under `release`, and whom it woke: how many rows it changed, none where the ref has changed since. */
  async function setRelationshipWatch(id: string, watch: RelationshipWatch, release: RelationshipRelease): Promise<number> {
    return (await setWatchStmt.run(JSON.stringify(watch), id, JSON.stringify(release))).changes;
  }

  /** Put back a wake's stamp that no session heard (`lost-tells.ts`), where the watch still reads it: how many rows it changed. */
  async function forgetReleaseWake(id: string, release: string, at: string): Promise<number> {
    const row = (await byIdStmt.get(id)) as RelationshipRow | undefined;
    const watch = json<RelationshipWatch>(row?.watch);
    if (!row?.watch || !watch || watch.wokeFor !== release || watch.wokeAt !== at) return 0;
    return (await unstampStmt.run(JSON.stringify({ ...watch, wokeFor: null, wokeAt: null }), id, row.watch)).changes;
  }

  /** The consumer's architect's word on a release, and where it moved the pin, the pin. */
  async function recordReleaseRead(id: string, read: RelationshipReleaseRead | null, pin: RelationshipPin | null): Promise<void> {
    if (read) await readReleaseStmt.run(JSON.stringify(read), id);
    if (pin) {
      const row = (await byIdStmt.get(id)) as RelationshipRow | undefined;
      if (row) await setPinStmt.run(JSON.stringify(pin), row.provider_id, row.consumer_id, row.kind);
    }
  }

  return {
    relationshipsOf,
    relationshipsAmong,
    relationshipByKey,
    relationshipWritesRefusal,
    applyRelationshipWrites,
    relationshipById,
    watchedRelationships,
    setRelationshipWatch,
    forgetReleaseWake,
    recordReleaseRead,
  };
}
