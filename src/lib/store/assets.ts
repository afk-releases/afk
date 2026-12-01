import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import type { Identity } from "./identity";

/**
 * The bytes a piece of prose points at: written once, read by id, never
 * edited. `session_attachments` is the same five columns under a session; the
 * split is in `migrations.ts` (version 5).
 *
 * Three reads rather than one, because they have genuinely different costs: a
 * page rendering ten references wants ten metadata rows and no blobs, and the
 * byte route wants exactly one blob. `getAsset` is the only one that touches
 * the BLOB column.
 */

interface AssetRow {
  id: string;
  name: string;
  media_type: string;
  size: number;
}

function refOf(row: AssetRow): AssetRef {
  return { id: row.id, name: row.name, mediaType: row.media_type, size: row.size };
}

export function makeAssets(db: PgDb, identity: Identity) {
  const { uuidFor } = identity;

  /**
   * Store one file against its owner and hand back the row without its
   * bytes. The todo may arrive as a ref (AFK-71) — ownership is stored by
   * uuid, so it is resolved here rather than left to bite a later read.
   */
  async function addAsset(
    owner: AssetOwner,
    file: { name: string; mediaType: string; bytes: Buffer },
  ): Promise<AssetRef> {
    const id = randomUUID();
    const todoId = "todoId" in owner ? await uuidFor("todos", owner.todoId) : null;
    const docId = "docId" in owner ? owner.docId : null;
    const slideId = "slideId" in owner ? owner.slideId : null;
    await db.prepare(
      "INSERT INTO assets (id, todo_id, doc_id, slide_id, name, media_type, size, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, todoId, docId, slideId, file.name, file.mediaType, file.bytes.length, file.bytes);
    return { id, name: file.name, mediaType: file.mediaType, size: file.bytes.length };
  }

  /** One asset's bytes, by id alone — a uuid is the whole address. */
  async function getAsset(id: string): Promise<(AssetRef & { bytes: Buffer }) | null> {
    const row = (await db
      .prepare("SELECT id, name, media_type, size, bytes FROM assets WHERE id = ?")
      .get(id)) as (AssetRow & { bytes: Buffer }) | undefined;
    return row ? { ...refOf(row), bytes: row.bytes } : null;
  }

  /**
   * What a reference needs to know to render: the name, the size, and above
   * all the media type, which is what decides whether it draws an image or a
   * chip. The syntax the author used decides nothing.
   */
  async function getAssetMeta(id: string): Promise<AssetRef | null> {
    const row = (await db
      .prepare("SELECT id, name, media_type, size FROM assets WHERE id = ?")
      .get(id)) as AssetRow | undefined;
    return row ? refOf(row) : null;
  }

  /** Whose an asset is, by id (AFK-1039): what a person's read of its bytes is checked against. */
  async function assetOwner(id: string): Promise<AssetOwner | null> {
    const row = (await db
      .prepare("SELECT todo_id, doc_id, slide_id FROM assets WHERE id = ?")
      .get(id)) as { todo_id: string | null; doc_id: string | null; slide_id: string | null } | undefined;
    if (!row) return null;
    if (row.todo_id) return { todoId: row.todo_id };
    if (row.doc_id) return { docId: row.doc_id };
    return row.slide_id ? { slideId: row.slide_id } : null;
  }

  /** Every asset owned by one todo, one document or one slide, newest last. */
  async function listAssetsFor(owner: AssetOwner): Promise<AssetRef[]> {
    const [column, value] =
      "todoId" in owner
        ? ["todo_id", await uuidFor("todos", owner.todoId)]
        : "docId" in owner
          ? ["doc_id", owner.docId]
          : ["slide_id", owner.slideId];
    const rows = (await db
      .prepare(
        `SELECT id, name, media_type, size FROM assets WHERE ${column} = ? ORDER BY created_at`,
      )
      .all(value)) as AssetRow[];
    return rows.map(refOf);
  }

  /** Which of these slides have a still, in one statement for a deck (AFK-728). */
  async function slidesWithAssets(slideIds: string[]): Promise<Set<string>> {
    if (slideIds.length === 0) return new Set();
    const rows = (await db
      .prepare(`SELECT DISTINCT slide_id FROM assets WHERE slide_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`)
      .all(JSON.stringify([...new Set(slideIds)]))) as { slide_id: string }[];
    return new Set(rows.map((r) => r.slide_id));
  }

  return { addAsset, getAsset, getAssetMeta,
    assetOwner, listAssetsFor, slidesWithAssets };
}

export type Assets = ReturnType<typeof makeAssets>;

/** A stored asset as everything but the byte route sees it. */
export interface AssetRef {
  id: string;
  name: string;
  mediaType: string;
  size: number;
}

/** Whose bytes these are. Exactly one, which the table's CHECK enforces. */
export type AssetOwner = { todoId: string } | { docId: string } | { slideId: string };
