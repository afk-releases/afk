import type { PgDb } from "./connection";
import { randomBytes, randomUUID } from "node:crypto";
import type { Actor } from "../domain/jobs";
import type {
  DesignFileRef,
  DesignMeta,
  DesignOwner,
  DesignShare,
  DesignVersion,
  DesignVersionMeta,
  Manifest,
} from "../domain/designs";
import type { Identity } from "./identity";

export const DESIGN_META_COLUMNS =
  "id, product_id, client_id, todo_id, session_id, plan, title, latest, creator_session_id, created_at, updated_at";

export interface DesignRow {
  id: string;
  product_id: string | null;
  client_id: string | null;
  todo_id: string | null;
  session_id: string | null;
  plan: number;
  title: string;
  latest: number;
  creator_session_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShareRow {
  id: string;
  token: string;
  design_id: string;
  version: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  created_by_person_id: string | null;
  created_by_person_name: string | null;
  revoked_by_person_id: string | null;
  revoked_by_person_name: string | null;
}

/** A design at its latest version, as its card is drawn from it (AFK-2118). */
export interface LatestDesignView {
  design: DesignMeta;
  version: number;
  manifest: Manifest;
  stills: string[];
}

export function toMeta(r: DesignRow): DesignMeta {
  return {
    id: r.id,
    title: r.title,
    productId: r.product_id,
    clientId: r.client_id,
    todoId: r.todo_id,
    sessionId: r.session_id,
    plan: r.plan === 1,
    latest: r.latest,
    creatorSessionId: r.creator_session_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function toShare(r: ShareRow): DesignShare {
  return {
    id: r.id,
    token: r.token,
    designId: r.design_id,
    version: r.version,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    createdAt: r.created_at,
    createdBy: r.created_by_person_id ? { id: r.created_by_person_id, name: r.created_by_person_name ?? "" } : null,
    revokedBy: r.revoked_by_person_id ? { id: r.revoked_by_person_id, name: r.revoked_by_person_name ?? "" } : null,
  };
}

/** The four owner columns, one set, and `plan`. */
export function ownerColumns(owner: DesignOwner): (string | number | null)[] {
  return [
    "productId" in owner ? owner.productId : null,
    "clientId" in owner ? owner.clientId : null,
    "todoId" in owner ? owner.todoId : null,
    "sessionId" in owner ? owner.sessionId : null,
    "sessionId" in owner && owner.plan ? 1 : 0,
  ];
}

export function ownerColumn(owner: DesignOwner): [string, string] {
  if ("productId" in owner) return ["product_id", owner.productId];
  if ("clientId" in owner) return ["client_id", owner.clientId];
  if ("todoId" in owner) return ["todo_id", owner.todoId];
  return ["session_id", owner.sessionId];
}

/** One board's still as the store holds it. */
export interface DesignStill {
  board: string;
  mediaType: string;
  bytes: Buffer;
}

/** A design a search found: what a search_docs hit needs, and where the words were. */
export interface DesignSearchHit extends DesignMeta {
  snippet: string;
}

/** The words a design is searched by: its title, its boards' titles and its notes. */
export function designSearchText(title: string, manifest: Manifest): string {
  return [title, ...manifest.boards.map((b) => b.title), ...manifest.notes.map((n) => n.text)].join("\n");
}

/**
 * Whether every term is in the text, as search_docs ANDs its terms, and the
 * line around the first one marked «so», as a document's snippet is. Null
 * where a term is missing. Whole words, case folded.
 */
export function designSnippet(text: string, query: string): string | null {
  const terms = query.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return null;
  const word = (t: string) => new RegExp(`(^|[^\\p{L}\\p{N}])(${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=$|[^\\p{L}\\p{N}])`, "iu");
  if (!terms.every((t) => word(t).test(text))) return null;
  const line = text.split("\n").find((l) => word(terms[0]).test(l)) ?? text;
  const marked = line.replace(word(terms[0]), (_m, pre: string, hit: string) => `${pre}«${hit}»`);
  const at = marked.indexOf("«");
  const start = Math.max(0, at - 60);
  return `${start > 0 ? "… " : ""}${marked.slice(start, start + 160)}${start + 160 < marked.length ? " …" : ""}`;
}

/** The owner filters a search takes, as search_docs names them. */
export interface DesignSearchOpts {
  productId?: string;
  clientId?: string;
  todoId?: string;
  sessionId?: string;
  limit?: number;
}

/** The candidates for a search: LIKE narrows on each term, `designSnippet` decides. */
export const DESIGN_SEARCH_SQL = (terms: number) =>
  `SELECT ${DESIGN_META_COLUMNS.split(", ").map((c) => `d.${c}`).join(", ")}, v.manifest
   FROM designs d JOIN design_versions v ON v.design_id = d.id AND v.version = d.latest
   WHERE ${Array.from({ length: terms }, () => "(lower(d.title) LIKE ? OR lower(v.manifest) LIKE ?)").join(" AND ")}
     AND (? IS NULL OR d.product_id = ?)
     AND (? IS NULL OR d.client_id = ?)
     AND (? IS NULL OR d.todo_id = ?)
     AND (? IS NULL OR d.session_id = ?)
   ORDER BY d.updated_at DESC`;

export function designSearchParams(terms: string[], opts: DesignSearchOpts): (string | null)[] {
  const like = (t: string) => `%${t.toLowerCase()}%`;
  return [
    ...terms.flatMap((t) => [like(t), like(t)]),
    ...[opts.productId, opts.clientId, opts.todoId, opts.sessionId].flatMap((v) => [v ?? null, v ?? null]),
  ];
}

/** Rows to hits: the snippet decides, and the limit is applied after it. */
export function designHits(rows: (DesignRow & { manifest: string })[], query: string, limit = 20): DesignSearchHit[] {
  const hits: DesignSearchHit[] = [];
  for (const r of rows) {
    const snippet = designSnippet(designSearchText(r.title, JSON.parse(r.manifest) as Manifest), query);
    if (snippet !== null) hits.push({ ...toMeta(r), snippet });
    if (hits.length >= limit) break;
  }
  return hits;
}

/** What one publish hands the store: the files already read, hashed and typed. */
export interface DesignPublish {
  /** A new version of this design; absent, a new design for `owner`. */
  designId?: string;
  owner?: DesignOwner;
  manifest: Manifest;
  files: { path: string; hash: string; mediaType: string; bytes: Buffer }[];
  note: string;
  /** The session publishing; null where a person does. */
  sessionId: string | null;
}

/**
 * Designs hosted by afk (AFK-845): a design, one owner as a document has;
 * its versions, each a manifest, a line on what changed and who published
 * it; its files, stored once per content hash and named by path in each
 * version; its stills, a 2× PNG per board rendered on publish (AFK-846); its
 * PDF, every board a page at its own size (AFK-973); and its share links, a
 * random token stored so a revoke takes effect at once.
 *
 * Listings read metadata columns only (AFK-728): a manifest, a file's bytes
 * or a still's are read by their design's id alone.
 */
export function makeDesigns(db: PgDb, identity: Identity) {
  const { uuidFor } = identity;

  async function resolveOwner(owner: DesignOwner): Promise<DesignOwner> {
    if ("todoId" in owner) return { todoId: await uuidFor("todos", owner.todoId) };
    return owner;
  }

  async function getDesign(id: string): Promise<DesignMeta | null> {
    const row = (await db.prepare(`SELECT ${DESIGN_META_COLUMNS} FROM designs WHERE id = ?`).get(id)) as
      | DesignRow
      | undefined;
    return row ? toMeta(row) : null;
  }

  async function listDesignsFor(owner: DesignOwner): Promise<DesignMeta[]> {
    const [column, value] = ownerColumn(await resolveOwner(owner));
    const rows = (await db
      .prepare(`SELECT ${DESIGN_META_COLUMNS} FROM designs WHERE ${column} = ? ORDER BY updated_at DESC, id`)
      .all(value)) as DesignRow[];
    return rows.map(toMeta);
  }

  /**
   * Session id → the designs it made plans (AFK-2118), in one query for a
   * list of sessions, each session's ordered as `listDesignsFor` orders
   * them. A session with no plan design is absent.
   */
  async function planDesignsOfSessions(sessionIds: string[]): Promise<Map<string, DesignMeta[]>> {
    const out = new Map<string, DesignMeta[]>();
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ${DESIGN_META_COLUMNS} FROM designs
          WHERE session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND plan = 1
          ORDER BY updated_at DESC, id`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as DesignRow[];
    for (const row of rows) {
      const designs = out.get(row.session_id!) ?? [];
      designs.push(toMeta(row));
      out.set(row.session_id!, designs);
    }
    return out;
  }

  /**
   * Design id → the design at its latest version, with that version's
   * manifest and the boards it has stills of (AFK-2118): what a design's
   * card is drawn from, for a list of designs in one query, where one card
   * was four. A design with no version is absent.
   */
  async function latestDesignViews(ids: string[]): Promise<Map<string, LatestDesignView>> {
    const out = new Map<string, LatestDesignView>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ${DESIGN_META_COLUMNS.split(", ").map((c) => `d.${c}`).join(", ")}, v.manifest,
                COALESCE((SELECT json_agg(s.board ORDER BY s.board) FROM design_stills s
                           WHERE s.design_id = d.id AND s.version = d.latest), '[]'::json) AS stills
           FROM designs d JOIN design_versions v ON v.design_id = d.id AND v.version = d.latest
          WHERE d.id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
      )
      .all(JSON.stringify([...new Set(ids)]))) as (DesignRow & { manifest: string; stills: string[] | string })[];
    for (const row of rows) {
      const stills = typeof row.stills === "string" ? (JSON.parse(row.stills) as string[]) : row.stills;
      out.set(row.id, { design: toMeta(row), version: row.latest, manifest: JSON.parse(row.manifest) as Manifest, stills });
    }
    return out;
  }

  async function publishDesign(input: DesignPublish): Promise<{ design: DesignMeta; version: number }> {
    return db.transaction(async () => {
      const now = new Date().toISOString();
      let id = input.designId;
      if (id) {
        if (!(await getDesign(id))) throw new Error(`no design ${id}`);
      } else {
        if (!input.owner) throw new Error("a new design needs an owner");
        id = randomUUID();
        await db.prepare(
          "INSERT INTO designs (id, product_id, client_id, todo_id, session_id, plan, title, latest, creator_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)",
        ).run(id, ...ownerColumns(await resolveOwner(input.owner)), input.manifest.title, input.sessionId, now, now);
      }
      const version =
        ((await db.prepare("SELECT latest FROM designs WHERE id = ?").get(id)) as { latest: number }).latest + 1;
      await db.prepare(
        "INSERT INTO design_versions (design_id, version, manifest, note, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, version, JSON.stringify(input.manifest), input.note, input.sessionId, now);
      const file = db.prepare(
        "INSERT INTO design_files (hash, media_type, size, bytes) VALUES (?, ?, ?, ?) ON CONFLICT (hash) DO NOTHING",
      );
      const named = db.prepare("INSERT INTO design_version_files (design_id, version, path, hash) VALUES (?, ?, ?, ?)");
      for (const f of input.files) {
        await file.run(f.hash, f.mediaType, f.bytes.length, f.bytes);
        await named.run(id, version, f.path, f.hash);
      }
      await db.prepare("UPDATE designs SET latest = ?, title = ?, updated_at = ? WHERE id = ?").run(
        version,
        input.manifest.title,
        now,
        id,
      );
      return { design: (await getDesign(id))!, version };
    })();
  }

  async function getDesignVersion(id: string, version?: number): Promise<DesignVersion | null> {
    const row = (
      version === undefined
        ? await db
            .prepare(
              "SELECT v.design_id, v.version, v.manifest, v.note, v.session_id, v.created_at FROM design_versions v JOIN designs d ON d.id = v.design_id AND v.version = d.latest WHERE d.id = ?",
            )
            .get(id)
        : await db
            .prepare(
              "SELECT design_id, version, manifest, note, session_id, created_at FROM design_versions WHERE design_id = ? AND version = ?",
            )
            .get(id, version)
    ) as
      | { design_id: string; version: number; manifest: string; note: string; session_id: string | null; created_at: string }
      | undefined;
    if (!row) return null;
    const files = (await db
      .prepare(
        "SELECT n.path, n.hash, f.media_type, f.size FROM design_version_files n JOIN design_files f ON f.hash = n.hash WHERE n.design_id = ? AND n.version = ? ORDER BY n.path",
      )
      .all(id, row.version)) as { path: string; hash: string; media_type: string; size: number }[];
    return {
      designId: row.design_id,
      version: row.version,
      manifest: JSON.parse(row.manifest) as Manifest,
      note: row.note,
      sessionId: row.session_id,
      createdAt: row.created_at,
      files: files.map((f): DesignFileRef => ({ path: f.path, hash: f.hash, mediaType: f.media_type, size: f.size })),
    };
  }

  /** Several versions' manifests of one design, in one statement (AFK-1951): a proposal's pane reads every version's boards. */
  async function designManifestsOf(id: string, versions: number[]): Promise<Map<number, Manifest>> {
    if (versions.length === 0) return new Map();
    const rows = (await db
      .prepare(
        "SELECT version, manifest FROM design_versions WHERE design_id = ? AND version IN (SELECT value::int FROM json_array_elements_text(?::json) AS value)",
      )
      .all(id, JSON.stringify([...new Set(versions)]))) as { version: number; manifest: string }[];
    return new Map(rows.map((r) => [r.version, JSON.parse(r.manifest) as Manifest]));
  }

  async function listDesignVersions(id: string): Promise<DesignVersionMeta[]> {
    const rows = (await db
      .prepare(
        "SELECT version, note, session_id, created_at FROM design_versions WHERE design_id = ? ORDER BY version DESC",
      )
      .all(id)) as { version: number; note: string; session_id: string | null; created_at: string }[];
    return rows.map((r) => ({ version: r.version, note: r.note, sessionId: r.session_id, createdAt: r.created_at }));
  }

  async function getDesignFile(
    id: string,
    version: number,
    filePath: string,
  ): Promise<{ hash: string; mediaType: string; size: number; bytes: Buffer } | null> {
    const row = (await db
      .prepare(
        "SELECT f.hash, f.media_type, f.size, f.bytes FROM design_version_files n JOIN design_files f ON f.hash = n.hash WHERE n.design_id = ? AND n.version = ? AND n.path = ?",
      )
      .get(id, version, filePath)) as { hash: string; media_type: string; size: number; bytes: Buffer } | undefined;
    return row ? { hash: row.hash, mediaType: row.media_type, size: row.size, bytes: row.bytes } : null;
  }

  async function moveDesign(id: string, owner: DesignOwner): Promise<DesignMeta | null> {
    const cols = ownerColumns(await resolveOwner(owner));
    const r = await db
      .prepare(
        "UPDATE designs SET product_id = ?, client_id = ?, todo_id = ?, session_id = ?, plan = ?, updated_at = ? WHERE id = ?",
      )
      .run(...cols, new Date().toISOString(), id);
    return r.changes > 0 ? await getDesign(id) : null;
  }

  async function deleteDesign(id: string): Promise<boolean> {
    return db.transaction(async () => {
      const hashes = (
        (await db.prepare("SELECT DISTINCT hash FROM design_version_files WHERE design_id = ?").all(id)) as {
          hash: string;
        }[]
      ).map((r) => r.hash);
      const r = await db.prepare("DELETE FROM designs WHERE id = ?").run(id);
      if (r.changes === 0) return false;
      const orphan = db.prepare(
        "DELETE FROM design_files WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM design_version_files WHERE hash = ?)",
      );
      for (const h of hashes) await orphan.run(h, h);
      return true;
    })();
  }

  async function createDesignShare(designId: string, version: number, expiresAt: string, by: Actor | null = null): Promise<DesignShare> {
    const id = randomUUID();
    const token = randomBytes(24).toString("base64url");
    await db.prepare(
      "INSERT INTO design_shares (id, token, design_id, version, expires_at, created_at, created_by_person_id, created_by_person_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, token, designId, version, expiresAt, new Date().toISOString(), by?.id ?? null, by?.name ?? null);
    return toShare((await db.prepare("SELECT * FROM design_shares WHERE id = ?").get(id)) as ShareRow);
  }

  async function listLiveDesignShares(designId: string, now = new Date().toISOString()): Promise<DesignShare[]> {
    const rows = (await db
      .prepare(
        "SELECT * FROM design_shares WHERE design_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC",
      )
      .all(designId, now)) as ShareRow[];
    return rows.map(toShare);
  }

  async function getDesignShare(by: { id: string } | { token: string }): Promise<DesignShare | null> {
    const row = (
      "id" in by
        ? await db.prepare("SELECT * FROM design_shares WHERE id = ?").get(by.id)
        : await db.prepare("SELECT * FROM design_shares WHERE token = ?").get(by.token)
    ) as ShareRow | undefined;
    return row ? toShare(row) : null;
  }

  async function revokeDesignShare(id: string, by: Actor | null = null): Promise<boolean> {
    return (
      (await db
        .prepare("UPDATE design_shares SET revoked_at = ?, revoked_by_person_id = ?, revoked_by_person_name = ? WHERE id = ? AND revoked_at IS NULL")
        .run(new Date().toISOString(), by?.id ?? null, by?.name ?? null, id)).changes > 0
    );
  }

  async function putDesignStills(id: string, version: number, stills: DesignStill[]): Promise<void> {
    const put = db.prepare(
      "INSERT INTO design_stills (design_id, version, board, media_type, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (design_id, version, board) DO UPDATE SET media_type = excluded.media_type, bytes = excluded.bytes, created_at = excluded.created_at",
    );
    const now = new Date().toISOString();
    await db.transaction(async () => {
      for (const s of stills) await put.run(id, version, s.board, s.mediaType, s.bytes, now);
    })();
  }

  async function getDesignStill(id: string, version: number, board: string): Promise<DesignStill | null> {
    const row = (await db
      .prepare("SELECT board, media_type, bytes FROM design_stills WHERE design_id = ? AND version = ? AND board = ?")
      .get(id, version, board)) as { board: string; media_type: string; bytes: Buffer } | undefined;
    return row ? { board: row.board, mediaType: row.media_type, bytes: Buffer.from(row.bytes) } : null;
  }

  async function listDesignStills(id: string, version: number): Promise<string[]> {
    return (
      (await db
        .prepare("SELECT board FROM design_stills WHERE design_id = ? AND version = ? ORDER BY board")
        .all(id, version)) as { board: string }[]
    ).map((r) => r.board);
  }

  async function putDesignPdf(id: string, version: number, bytes: Buffer): Promise<void> {
    await db
      .prepare(
        "INSERT INTO design_pdfs (design_id, version, bytes, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (design_id, version) DO UPDATE SET bytes = excluded.bytes, created_at = excluded.created_at",
      )
      .run(id, version, bytes, new Date().toISOString());
  }

  async function getDesignPdf(id: string, version: number): Promise<Buffer | null> {
    const row = (await db.prepare("SELECT bytes FROM design_pdfs WHERE design_id = ? AND version = ?").get(id, version)) as
      | { bytes: Buffer }
      | undefined;
    return row ? Buffer.from(row.bytes) : null;
  }

  async function hasDesignPdf(id: string, version: number): Promise<boolean> {
    return !!(await db.prepare("SELECT 1 FROM design_pdfs WHERE design_id = ? AND version = ?").get(id, version));
  }

  async function designVersionsWithoutPdf(limit = 50): Promise<{ designId: string; version: number }[]> {
    return (
      (await db
        .prepare(
          "SELECT v.design_id, v.version FROM design_versions v WHERE NOT EXISTS (SELECT 1 FROM design_pdfs p WHERE p.design_id = v.design_id AND p.version = v.version) ORDER BY v.created_at, v.design_id, v.version LIMIT ?",
        )
        .all(limit)) as { design_id: string; version: number }[]
    ).map((r) => ({ designId: r.design_id, version: r.version }));
  }

  async function searchDesigns(query: string, opts: DesignSearchOpts = {}): Promise<DesignSearchHit[]> {
    const terms = query.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const sql = DESIGN_SEARCH_SQL(terms.length).replace(/\(\? IS NULL/g, "(?::text IS NULL");
    const rows = (await db.prepare(sql).all(...designSearchParams(terms, opts))) as (DesignRow & { manifest: string })[];
    return designHits(rows, query, opts.limit);
  }

  async function designsDrawnBy(sessionId: string): Promise<DesignMeta[]> {
    const rows = (await db
      .prepare(
        `SELECT ${DESIGN_META_COLUMNS} FROM designs WHERE session_id = ? OR id IN (SELECT design_id FROM design_versions WHERE session_id = ?) ORDER BY updated_at DESC, id`,
      )
      .all(sessionId, sessionId)) as DesignRow[];
    return rows.map(toMeta);
  }

  return {
    getDesign,
    designsDrawnBy,
    listDesignsFor,
    planDesignsOfSessions,
    latestDesignViews,
    publishDesign,
    getDesignVersion,
    listDesignVersions,
    getDesignFile,
    moveDesign,
    designManifestsOf,
    deleteDesign,
    createDesignShare,
    listLiveDesignShares,
    getDesignShare,
    revokeDesignShare,
    putDesignStills,
    getDesignStill,
    listDesignStills,
    putDesignPdf,
    getDesignPdf,
    hasDesignPdf,
    designVersionsWithoutPdf,
    searchDesigns,
  };
}

export type Designs = ReturnType<typeof makeDesigns>;
