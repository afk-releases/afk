import type { PgDb } from "./connection";

/**
 * The expiry register (AFK-440, reshaped by AFK-1139): what lapses on a
 * date, per product — certificates, keys, tokens, domains, program
 * renewals, SDK deadlines and sent invitations' lapses — kept by the
 * product's ops manager, whose expiry sweep wakes it inside an entry's lead
 * time. A null `expiresAt` is an entry whose date is still owed.
 *
 * It began as AFK-349's limits register, which was also to hold quotas and
 * a never-cross flag; neither took, and migration 83 dropped both. A quota
 * is a fact for the product's documents, not an entry. Ids survive from
 * that register, since docs cite entries by number.
 */

/** One entry, as the register holds it. */
export interface ExpiryRow {
  id: number;
  service: string;
  whatLapses: string;
  productId: string;
  /** Null while the date is owed. */
  expiresAt: string | null;
  /** Days ahead of `expiresAt` the expiry sweep wakes the ops manager — null means the Ops policy's `expiry_lead`. */
  leadDays: number | null;
  createdAt: string;
  updatedAt: string;
}

/** What `upsertExpiry` writes. Fields left out of a repeat call keep their stored value. */
export interface ExpiryEntry {
  service: string;
  whatLapses: string;
  productId: string;
  expiresAt?: string | null;
  leadDays?: number | null;
}

type Raw = {
  id: number;
  service: string;
  what_lapses: string;
  product_id: string;
  expires_at: string | null;
  lead_days: number | null;
  created_at: string;
  updated_at: string;
};

function toRow(r: Raw): ExpiryRow {
  return {
    id: r.id,
    service: r.service,
    whatLapses: r.what_lapses,
    productId: r.product_id,
    expiresAt: r.expires_at,
    leadDays: r.lead_days,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function makeExpiries(db: PgDb) {
  const findByKey = db.prepare(`
    SELECT * FROM expiries WHERE product_id = @productId AND service = @service AND what_lapses = @whatLapses
  `);
  const getById = db.prepare(`SELECT * FROM expiries WHERE id = ?`);

  /** Every entry, or one product's. Order is the caller's. */
  async function listExpiries(productId?: string): Promise<ExpiryRow[]> {
    const rows = productId
      ? await db.prepare(`SELECT * FROM expiries WHERE product_id = ? ORDER BY service, what_lapses`).all(productId)
      : await db.prepare(`SELECT * FROM expiries ORDER BY service, what_lapses`).all();
    return (rows as Raw[]).map(toRow);
  }

  async function getExpiry(id: number): Promise<ExpiryRow | null> {
    const row = (await getById.get(id)) as Raw | undefined;
    return row ? toRow(row) : null;
  }

  /**
   * Create or update an entry by its natural key (product, service, what
   * lapses). A field left out of `entry` keeps whatever the row held, so a
   * renewal that writes only the new date keeps the lead time.
   */
  async function upsertExpiry(entry: ExpiryEntry): Promise<ExpiryRow> {
    // One transaction: the read that decides insert-or-update must not
    // interleave with another upsert of the same key.
    return db.transaction(async () => {
      const existing = (await findByKey.get({
        productId: entry.productId,
        service: entry.service,
        whatLapses: entry.whatLapses,
      })) as Raw | undefined;
      if (!existing) {
        const row = (await db
          .prepare(
            `INSERT INTO expiries (service, what_lapses, product_id, expires_at, lead_days)
             VALUES (@service, @whatLapses, @productId, @expiresAt, @leadDays) RETURNING *`,
          )
          .get({
            service: entry.service,
            whatLapses: entry.whatLapses,
            productId: entry.productId,
            expiresAt: entry.expiresAt ?? null,
            leadDays: entry.leadDays ?? null,
          })) as Raw;
        return toRow(row);
      }
      const row = (await db
        .prepare(
          `UPDATE expiries SET expires_at = @expiresAt, lead_days = @leadDays, updated_at = statement_timestamp()
           WHERE id = @id RETURNING *`,
        )
        .get({
          id: existing.id,
          expiresAt: entry.expiresAt !== undefined ? entry.expiresAt : existing.expires_at,
          leadDays: entry.leadDays !== undefined ? entry.leadDays : existing.lead_days,
        })) as Raw;
      return toRow(row);
    })();
  }

  /**
   * Remove an entry for good (AFK-1087): once what it tracked is gone —
   * revoked, replaced, retired. The ids of the rest never move, since docs
   * cite entries by number. False where no such row was there.
   */
  async function deleteExpiry(id: number): Promise<boolean> {
    const result = await db.prepare(`DELETE FROM expiries WHERE id = @id`).run({ id });
    return result.changes > 0;
  }

  /**
   * Bring many entries in step at once (AFK-9810): delete these, set these
   * dates, and add these, in one transaction of at most three statements
   * whatever their number, since a client's connection keeps an entry on
   * every product it serves. An entry another write added meanwhile is
   * never added twice.
   */
  async function writeExpiries(w: { deletes: number[]; dates: { id: number; expiresAt: string | null }[]; adds: (ExpiryEntry & { expiresAt: string | null })[] }): Promise<void> {
    if (w.deletes.length + w.dates.length + w.adds.length === 0) return;
    await db.transaction(async () => {
      if (w.deletes.length > 0) {
        await db.prepare(`DELETE FROM expiries WHERE id IN (SELECT (value)::int FROM json_array_elements_text(?::json))`).run(JSON.stringify(w.deletes));
      }
      if (w.dates.length > 0) {
        await db
          .prepare(
            `UPDATE expiries e SET expires_at = d.expires_at, updated_at = statement_timestamp()
               FROM json_to_recordset(?::json) AS d(id int, expires_at timestamptz) WHERE e.id = d.id`,
          )
          .run(JSON.stringify(w.dates.map((d) => ({ id: d.id, expires_at: d.expiresAt }))));
      }
      if (w.adds.length > 0) {
        await db
          .prepare(
            `INSERT INTO expiries (service, what_lapses, product_id, expires_at, lead_days)
             SELECT a.service, a.what_lapses, a.product_id, a.expires_at, a.lead_days FROM json_to_recordset(?::json) AS a(service text, what_lapses text, product_id text, expires_at timestamptz, lead_days int)
              WHERE NOT EXISTS (SELECT 1 FROM expiries e WHERE e.product_id = a.product_id AND e.service = a.service AND e.what_lapses = a.what_lapses)`,
          )
          .run(JSON.stringify(w.adds.map((a) => ({ service: a.service, what_lapses: a.whatLapses, product_id: a.productId, expires_at: a.expiresAt, lead_days: a.leadDays ?? null }))));
      }
    })();
  }

  /** Products owed their one review of the register (AFK-1139), set by migration 83. */
  async function expiryReviewsOwed(): Promise<string[]> {
    const rows = (await db.prepare(`SELECT id FROM products WHERE expiry_review_owed_at IS NOT NULL ORDER BY id`).all()) as {
      id: string;
    }[];
    return rows.map((r) => r.id);
  }

  /** The review has gone out: it is never owed again. */
  async function clearExpiryReview(productId: string): Promise<void> {
    await db.prepare(`UPDATE products SET expiry_review_owed_at = NULL WHERE id = ?`).run(productId);
  }

  /**
   * The review's wake never reached its session (AFK-5305): owed again from
   * `at`, where nothing has owed it since.
   */
  async function oweExpiryReview(productId: string, at: string): Promise<number> {
    return (await db.prepare(`UPDATE products SET expiry_review_owed_at = ? WHERE id = ? AND expiry_review_owed_at IS NULL`).run(at, productId)).changes;
  }

  return { listExpiries, getExpiry, upsertExpiry, deleteExpiry, writeExpiries, expiryReviewsOwed, clearExpiryReview, oweExpiryReview };
}
