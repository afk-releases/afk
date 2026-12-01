import type { PgDb } from "./connection";
import { OPS_REFERENCE_TITLE } from "../domain/sessions";

/**
 * Where the Security lead's read of a product's Ops reference stands
 * (AFK-6984): the reference, the version the last wake carried up to, the
 * version before the first it carried, and when it went.
 */
export interface OpsReferenceRead {
  productId: string;
  documentId: string;
  fromVersion: number;
  readVersion: number;
  wokenAt: string;
}

/** Each product's Ops reference: the ops manager's own document under the title, the oldest where it made two. */
export interface OpsReferenceDoc {
  productId: string;
  documentId: string;
}

type ReadRow = { product_id: string; document_id: string; from_version: number; read_version: number; woken_at: string };

const toRead = (r: ReadRow): OpsReferenceRead => ({
  productId: r.product_id,
  documentId: r.document_id,
  fromVersion: Number(r.from_version),
  readVersion: Number(r.read_version),
  wokenAt: new Date(r.woken_at).toISOString(),
});

export function makeOpsReference(db: PgDb) {
  return {
    /** Every product's Ops reference, by the ops manager's own document under `OPS_REFERENCE_TITLE`, in one statement. */
    async listOpsReferences(): Promise<OpsReferenceDoc[]> {
      const rows = (await db
        .prepare(
          `SELECT DISTINCT ON (product_id) product_id, id FROM documents
            WHERE product_id IS NOT NULL AND role_job = 'ops_manager' AND title = ?
            ORDER BY product_id, created_at, id`,
        )
        .all(OPS_REFERENCE_TITLE)) as { product_id: string; id: string }[];
      return rows.map((r) => ({ productId: r.product_id, documentId: r.id }));
    },

    async getOpsReferenceRead(productId: string): Promise<OpsReferenceRead | null> {
      const r = (await db.prepare("SELECT * FROM ops_reference_reads WHERE product_id = ?").get(productId)) as ReadRow | undefined;
      return r ? toRead(r) : null;
    },

    /** Record a wake that carried the versions after `fromVersion` up to `readVersion`, at `at`. */
    async stampOpsReferenceRead(read: OpsReferenceRead): Promise<void> {
      await db
        .prepare(
          `INSERT INTO ops_reference_reads (product_id, document_id, from_version, read_version, woken_at)
           VALUES (@productId, @documentId, @fromVersion, @readVersion, @wokenAt::timestamptz)
           ON CONFLICT (product_id) DO UPDATE SET document_id = excluded.document_id, from_version = excluded.from_version,
             read_version = excluded.read_version, woken_at = excluded.woken_at`,
        )
        .run({ ...read });
    },

    /**
     * Put a wake's record back to what stood before it (`before`, or no row),
     * where the row still reads that wake's `at`: a later wake's, or one
     * already put back, is left alone. How many rows it changed.
     */
    async unstampOpsReferenceRead(productId: string, at: string, before: Omit<OpsReferenceRead, "productId"> | null): Promise<number> {
      if (!before) {
        const { changes } = await db
          .prepare("DELETE FROM ops_reference_reads WHERE product_id = ? AND woken_at = ?::timestamptz")
          .run(productId, at);
        return changes;
      }
      const { changes } = await db
        .prepare(
          `UPDATE ops_reference_reads SET document_id = @documentId, from_version = @fromVersion, read_version = @readVersion,
             woken_at = @wokenAt::timestamptz
           WHERE product_id = @productId AND woken_at = @at::timestamptz`,
        )
        .run({ productId, at, ...before });
      return changes;
    },
  };
}

export type OpsReference = ReturnType<typeof makeOpsReference>;
