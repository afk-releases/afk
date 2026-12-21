import type { PgDb } from "./connection";
import { DOC_TEXT } from "./prose";
import { randomUUID } from "node:crypto";
import type { ClientWithProducts } from "../domain/clients";
import type { Doc, DocMeta, DocEditKind, DocSearchHit, DocTouch, ProductWithDocs } from "../domain/documents";
import type { Actor, RoleJob } from "../domain/jobs";
import { type AmendedDocument } from "../domain/amendments";
import { OPS_POLICY_TITLE, QUALITY_REGISTER_TITLE, signedDocTitle } from "../domain/sessions";
import { mentionsRef } from "../refs";
import { POLICY_REFERENCES, POLICY_TITLE_KEYS, POLICY_TITLES, type PolicyDoc } from "../policy-titles";
import { likeContains } from "./connection";
import type { Identity } from "./identity";
import type { Clients } from "./clients";
import type { Products } from "./products";
import { versionedCreate, versionedDelete, versionedUpdate, type VersionBy, type VersionKind } from "./doc-versions";

interface DocRow {
  id: string;
  product_id: string | null;
  client_id: string | null;
  todo_id: string | null;
  session_id: string | null;
  role_job: string | null;
  creator_session_id: string | null;
  record: number;
  plan: number;
  artefact: number;
  title: string;
  description: string;
  folder: string;
  content: string;
  created_at: string;
  updated_at: string;
  accepted_at: string | null;
}

/**
 * A document's metadata columns, which is all a listing shows (AFK-728):
 * `SELECT *` carried every document's content, and on Postgres its
 * generated search vector, to name its title.
 */
const DOC_META_COLUMNS =
  "id, product_id, client_id, todo_id, session_id, role_job, creator_session_id, record, plan, artefact, title, description, folder, created_at, updated_at, accepted_at";

/** The same columns, qualified for a query that names `documents d`. */
const D_DOC_META_COLUMNS = DOC_META_COLUMNS.split(", ").map((c) => `d.${c}`).join(", ");

/**
 * A search term as a case-insensitive regex of its ASCII letters and digits
 * in order, with only other characters between and a word's edge at each end
 * (AFK-10964): `AFK-8127` is `\mAFK[^[:alnum:]]+8127\M`. Its runs are letters
 * and digits, so nothing in it needs escaping. Null for a term with no run,
 * which would match every row, and for one with a non-ASCII letter or digit,
 * which the hub's C locale reads as no word and PGlite's C.UTF-8 as one: such
 * a term matches as its phrase alone.
 */
export function termWords(term: string): string | null {
  if (/(?![\x00-\x7f])[\p{L}\p{N}]/u.test(term)) return null;
  const runs = term.match(/[A-Za-z0-9]+/g);
  return runs ? `\\m${runs.join("[^[:alnum:]]+")}\\M` : null;
}

/**
 * One term's match, its phrase's parameter and then its regex's (AFK-10964).
 * The tsvector misses what a long or tagged document holds: it keeps no
 * position past 16,383 and at most 256 for a word, so no phrase past either
 * matches, and its parser drops every word from a `<script>` or `<style>` to
 * its closing tag or the document's end, and every word inside any `<…>`. So
 * a term also matches as termWords's regex anywhere in the content, through
 * the trigram index on DOC_TEXT, which reads the text itself. A term with no
 * selective trigram, such as a two-letter word, reads every document's
 * content that way, a cost that grows with the store.
 */
function termMatch(regex: string | null): string {
  return regex === null
    ? "d.search @@ phraseto_tsquery('simple', ?)"
    : `(d.search @@ phraseto_tsquery('simple', ?) OR ${DOC_TEXT} ~* ?)`;
}

/**
 * A search hit's headline, about 16 words of the content around the match,
 * as FTS5's snippet(…, 1, '«', '»', ' … ', 16) gave. `OFFSET 0` keeps the
 * planner from pulling it up into each use of `h.snip`, which ran
 * ts_headline twice a hit.
 */
const SEARCH_HEADLINE = `LATERAL (SELECT ts_headline('simple', hit.content, hit.query,
                'StartSel=«, StopSel=», MaxWords=16, MinWords=8, MaxFragments=1, FragmentDelimiter=" … "') AS snip OFFSET 0) h`;

/**
 * A hit's snippet: the headline, or where the tsvector's parser can't see the
 * match and the headline marks nothing, the six words before the first
 * term's regex's first match, the match in «», and nine after. Its two
 * parameters are that regex.
 */
const SEARCH_SNIPPET = `CASE WHEN strpos(h.snip, '«') > 0 THEN h.snip
                     ELSE coalesce((
                       SELECT s.before || '«' || s.matched || '»' || substring(substr(hit.content, a.at + length(s.matched), 400) FROM '^(\\S*(?:\\s+\\S+){0,9})')
                       FROM (SELECT regexp_instr(hit.content, ?, 1, 1, 0, 'i') AS at) a,
                            LATERAL (SELECT substring(substr(hit.content, greatest(1, a.at - 300), a.at - greatest(1, a.at - 300)) FROM '((?:\\S+\\s+){0,6}\\S*)$') AS before,
                                            (regexp_match(substr(hit.content, a.at, 400), ?, 'i'))[1] AS matched) s
                       WHERE a.at > 0), h.snip)
                END`;

/** The owners a search names, each twice as its `? IS NULL OR` test takes it, then the role filter's pair. */
function scopeParams(opts: { productId?: string; clientId?: string; todoId?: string; sessionId?: string; roleJob?: RoleJob | null }): unknown[] {
  const owners = (["productId", "clientId", "todoId", "sessionId"] as const).flatMap((k) => [opts[k] ?? null, opts[k] ?? null]);
  return [...owners, ...(opts.roleJob === undefined ? ["any", null] : ["one", opts.roleJob])];
}

function toDocMeta(r: Omit<DocRow, "content">): DocMeta {
  return {
    id: r.id,
    productId: r.product_id,
    clientId: r.client_id,
    todoId: r.todo_id,
    sessionId: r.session_id,
    roleJob: (r.role_job as RoleJob | null) ?? null,
    creatorSessionId: r.creator_session_id,
    record: r.record === 1,
    plan: r.plan === 1,
    artefact: r.artefact === 1,
    title: r.title,
    description: r.description,
    folder: r.folder,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    acceptedAt: r.accepted_at,
  };
}

/** Normalise a slash-separated folder path: trim segments, drop empties. */
export function normalizeFolder(folder: string): string {
  return folder
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
    .join("/");
}

/** A description is one line: whitespace, line breaks included, folds to single spaces. */
export function normalizeDescription(description: string): string {
  return description.replace(/\s+/g, " ").trim();
}

/**
 * A doc's owner: exactly one altitude — a client, a product, a todo, or a
 * session (a product's or a client's, AFK-156). An epic owned documents from
 * AFK-206 until AFK-1315 (ADR 0089), and its column went with AFK-1358.
 *
 * The session owner holds two things, and `record` is which (AFK-100, ADR
 * 0038). A **draft** is the proposal an exploration is still iterating on,
 * written with `draft: true` (AFK-234); a **plan** is what it drew once the
 * work was committed to (AFK-1315). A **record** is an account of the pass itself — a
 * codebase review, finished when it is written — which moves nowhere and
 * is not canonical about the codebase. Migration 19 (AFK-209) had moved every
 * document an exploration owned onto an epic, when this owner was retired;
 * AFK-234 brought it back for drafts, and AFK-100 for records.
 *
 * `record` rides on the owner rather than sitting beside it because it is only
 * ever a fact about a session-owned document: every other owner already says
 * its own tense, and `ownerColumns` writes 0 for all of them, so a document
 * moved out of a session leaves the flag behind.
 *
 * `roleJob` rides on the product variant the same way `record` rides on the
 * session one (AFK-374): a role-owned document is still a product's, so the
 * owner is `{ productId, roleJob }` rather than a seventh variant —
 * `role_job` sits beside `product_id` on the row, never instead of it. No public tool argument sets it; the
 * only callers that pass it are the role surfaces built server-side from the
 * calling session's own job (`roleDocsTools` in `tools/docs.ts`), so a
 * document can never arrive at a role it does not belong to.
 *
 * `artefact` rides on the product variant too (AFK-14482): an artefact is a
 * product's own document kept apart from its tree, never a role's, so the
 * two never meet. `{ productId }` alone names the tree, which leaves every
 * artefact out, and `{ productId, artefact: true }` names the product's
 * artefacts alone.
 */
export type DocOwner =
  | { productId: string; roleJob?: RoleJob; artefact?: false }
  | { productId: string; artefact: true; roleJob?: undefined }
  | { clientId: string }
  | { todoId: string }
  | { sessionId: string; record?: boolean; plan?: boolean };

/** The owner as the four nullable columns hold it, plus `record`, `roleJob`, `plan` and `artefact`: one owner column set, the rest null. */
function ownerColumns(
  owner: DocOwner,
): [
  string | null,
  string | null,
  string | null,
  string | null,
  number,
  string | null,
  number,
  number,
] {
  return [
    "productId" in owner ? owner.productId : null,
    "clientId" in owner ? owner.clientId : null,
    "todoId" in owner ? owner.todoId : null,
    "sessionId" in owner ? owner.sessionId : null,
    "sessionId" in owner && owner.record ? 1 : 0,
    "productId" in owner && owner.roleJob ? owner.roleJob : null,
    "sessionId" in owner && owner.plan && !owner.record ? 1 : 0,
    "productId" in owner && owner.artefact ? 1 : 0,
  ];
}

/** Whether an owner names a product's artefacts rather than its tree (AFK-14482): the value its reads match `artefact` on. */
function artefactOf(owner: DocOwner): number {
  return "productId" in owner && owner.artefact ? 1 : 0;
}

/** The column and value one owner is matched on. */
function ownerColumn(owner: DocOwner): [string, string] {
  if ("productId" in owner) return ["product_id", owner.productId];
  if ("clientId" in owner) return ["client_id", owner.clientId];
  if ("todoId" in owner) return ["todo_id", owner.todoId];
  return ["session_id", owner.sessionId];
}

/** The fields an update writes, bound as its statement takes them: null for each it leaves as it was. */
function patchParams(patch: { title?: string; folder?: string; description?: string; sources?: string; confluence?: string }): Record<string, unknown> {
  return {
    title: patch.title ?? null,
    description: patch.description !== undefined ? normalizeDescription(patch.description) : null,
    folder: patch.folder !== undefined ? normalizeFolder(patch.folder) : null,
    // An artefact's sources, kept on the version this write makes (AFK-14485).
    sources: patch.sources ?? null,
    // Where an artefact's version goes in Confluence, kept on the version this write makes (AFK-14487).
    confluence: patch.confluence ?? null,
  };
}

export function makeDocs(
  db: PgDb,
  identity: Identity,
  clients: Clients,
  products: Products,
) {
  const { uuidFor } = identity;

  /** The tree, per product — excludes every role's own documents (AFK-374) and every artefact (AFK-14482), same as listDocsForProduct. */
  async function listProductsWithDocs(): Promise<ProductWithDocs[]> {
    const docs = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents WHERE role_job IS NULL AND artefact = 0 ORDER BY lower(folder), lower(title)`,
      )
      .all()) as DocRow[];
    return (await products.listProducts()).map((p) => ({
      ...p,
      docs: docs.filter((d) => d.product_id === p.id).map(toDocMeta),
    }));
  }

  /** The tree, excluding every role's own documents (AFK-374) and every artefact (AFK-14482) — see listDocsFor's doc comment. */
  async function listDocsForProduct(productId: string): Promise<DocMeta[]> {
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents WHERE product_id = ? AND role_job IS NULL AND artefact = 0 ORDER BY lower(folder), lower(title)`,
      )
      .all(productId)) as DocRow[];
    return rows.map(toDocMeta);
  }

  /** A client's tree, excluding every role's own documents (AFK-374) — see listDocsFor's doc comment. A client holds no artefact. */
  async function listDocsForClient(clientId: string): Promise<DocMeta[]> {
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents WHERE client_id = ? AND role_job IS NULL ORDER BY lower(folder), lower(title)`,
      )
      .all(clientId)) as DocRow[];
    return rows.map(toDocMeta);
  }

  async function getProductWithDocs(id: string): Promise<ProductWithDocs | null> {
    const product = await products.getProduct(id);
    return product ? { ...product, docs: await listDocsForProduct(id) } : null;
  }

  async function listClientsWithProducts(): Promise<ClientWithProducts[]> {
    const all = await products.listProductsWithContext();
    const out: ClientWithProducts[] = [];
    for (const c of await clients.listClients()) {
      out.push({
        ...c,
        products: all.filter((p) => p.clientId === c.id),
        docs: await listDocsForClient(c.id),
      });
    }
    return out;
  }

  async function getClientWithProducts(id: string): Promise<ClientWithProducts | null> {
    const client = await clients.getClient(id);
    if (!client) return null;
    return {
      ...client,
      products: (await products.listProductsWithContext()).filter((p) => p.clientId === id),
      docs: await listDocsForClient(id),
    };
  }

  async function getDoc(id: string): Promise<Doc | null> {
    const row = (await db.prepare(`SELECT ${DOC_META_COLUMNS}, content FROM documents WHERE id = ?`).get(id)) as
      | DocRow
      | undefined;
    return row ? { ...toDocMeta(row), content: row.content } : null;
  }

  /**
   * Docs attach by uuid; a todo named by ref resolves to the same row.
   * Exported so doc surfaces can normalise once at construction — a surface
   * built around a ref would otherwise refuse every write while reads worked.
   */
  async function resolveOwner(owner: DocOwner): Promise<DocOwner> {
    if ("todoId" in owner) return { todoId: await uuidFor("todos", owner.todoId) };
    return owner;
  }

  /**
   * A document write, its version and its edit row as one statement
   * (AFK-727, AFK-1969): `versionedUpdate` builds it, and the version and the
   * edit row are written only for the row it changed, so a write that lands
   * nowhere — a deleted document, a compare that failed — records nothing.
   * A human's write (no `by.writer`) records no edit row, as `recordDocEdit`
   * says, but still leaves its version, naming `by.person` where a person's
   * press wrote it.
   */
  async function writeDoc(
    id: string,
    kind: VersionKind,
    set: string,
    params: Record<string, unknown>,
    text: { base: string; next: string } | null,
    by: VersionBy,
    edit: DocEditKind | null,
  ): Promise<Doc | null> {
    const write = versionedUpdate(id, kind, set, params, text, by, { edit });
    const row = (await db.prepare(write.sql).get(write.params)) as DocRow | undefined;
    return row ? { ...toDocMeta(row), content: row.content } : null;
  }

  /**
   * `writer` is the session that wrote it; null where a human did, or nobody
   * is recorded. `sources` is what an artefact's first version drew on, as
   * JSON (AFK-14485), and `confluence` where it goes in Confluence
   * (AFK-14487), each kept on that version.
   */
  async function createDoc(
    owner: DocOwner,
    title: string,
    content: string,
    folder = "",
    writer: string | null = null,
    { description = "", sources = null, confluence = null }: { description?: string; sources?: string | null; confluence?: string | null } = {},
  ): Promise<Doc> {
    owner = await resolveOwner(owner);
    const [productId, clientId, todoId, sessionId, record, roleJob, plan, artefact] = ownerColumns(owner);
    // The document and its first version, one statement (AFK-1969).
    const write = versionedCreate(
      `INSERT INTO documents (id, product_id, client_id, todo_id, session_id, record, role_job, plan, artefact, title, description, folder, content, creator_session_id, version)
       VALUES (@id, @productId, @clientId, @todoId, @sessionId, @record, @roleJob, @plan, @artefact, @title, @description, @folder, @content, @writer, 1)
       RETURNING *`,
      { id: randomUUID(), productId, clientId, todoId, sessionId, record, roleJob, plan, artefact, title, description: normalizeDescription(description), folder: normalizeFolder(folder), content, sources, confluence },
      { writer },
    );
    const row = (await db.prepare(write.sql).get(write.params)) as DocRow;
    return { ...toDocMeta(row), content: row.content };
  }

  /**
   * One row per session edit or move (AFK-233). A human's write records
   * nothing, so a null writer is a no-op rather than a row saying nobody.
   */
  async function recordDocEdit(id: string, writer: string | null, kind: DocEditKind): Promise<void> {
    if (!writer) return;
    await db.prepare(
      "INSERT INTO document_edits (document_id, session_id, kind) VALUES (?, ?, ?)",
    ).run(id, writer, kind);
  }

  /**
   * What one session did to documents, wherever each now lives: every
   * document it wrote or edited or moved, oldest touch first, with how many of
   * each. A document since deleted is gone from this too — its edits cascade.
   */
  async function docsTouchedBy(sessionId: string): Promise<DocTouch[]> {
    const rows = (await db
      .prepare(
        `SELECT ${D_DOC_META_COLUMNS},
                (d.creator_session_id = @s)::int AS written,
                (SELECT count(*) FROM document_edits e
                  WHERE e.document_id = d.id AND e.session_id = @s AND e.kind = 'edit') AS edits,
                (SELECT count(*) FROM document_edits e
                  WHERE e.document_id = d.id AND e.session_id = @s AND e.kind = 'move') AS moves,
                COALESCE(
                  CASE WHEN d.creator_session_id = @s THEN d.created_at END,
                  (SELECT min(e.at) FROM document_edits e
                    WHERE e.document_id = d.id AND e.session_id = @s)
                ) AS first_at,
                GREATEST(
                  CASE WHEN d.creator_session_id = @s THEN d.created_at END,
                  (SELECT max(e.at) FROM document_edits e
                    WHERE e.document_id = d.id AND e.session_id = @s)
                ) AS last_at
           FROM documents d
          WHERE d.creator_session_id = @s
             OR d.id IN (SELECT document_id FROM document_edits WHERE session_id = @s)
          ORDER BY first_at, d.rowid`,
      )
      .all({ s: sessionId })) as (DocRow & {
      written: number;
      edits: number;
      moves: number;
      last_at: string;
    })[];
    return rows.map((r) => ({
      doc: toDocMeta(r),
      written: r.written === 1,
      edits: r.edits,
      moves: r.moves,
      lastAt: r.last_at,
    }));
  }

  /**
   * List docs owned at one altitude, e.g. listDocsFor({ todoId }).
   *
   * A product or a client owner names the tree, and the tree excludes every
   * role's own documents (AFK-374) — `{ productId }` alone matches
   * `role_job IS NULL`, the same exclusion `listDocsForProduct` applies.
   * Naming `roleJob` alongside it is how a role reaches its own instead:
   * `{ productId, roleJob }` matches that role's documents on that product,
   * and only that role's own session ever passes it (`roleDocsTools`).
   * Todo- and session-owned documents never carry a role, so the
   * clause is a no-op for them.
   *
   * The tree leaves artefacts out the same way (AFK-14482): `{ productId }`
   * matches `artefact = 0`, and `{ productId, artefact: true }` lists the
   * product's artefacts alone, which no other owner holds.
   */
  async function listDocsFor(owner: DocOwner): Promise<DocMeta[]> {
    const resolved = await resolveOwner(owner);
    const [column, value] = ownerColumn(resolved);
    const roleJob = "roleJob" in resolved ? (resolved.roleJob ?? null) : null;
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents WHERE ${column} = ? AND role_job IS NOT DISTINCT FROM ?::text AND artefact = ?
          ORDER BY lower(folder), lower(title)`,
      )
      .all(value, roleJob, artefactOf(resolved))) as DocRow[];
    return rows.map(toDocMeta);
  }

  /**
   * A product's tree and its artefacts apart (AFK-14482), in the one
   * statement the Docs page read for its tree alone before artefacts, each
   * ordered as `listDocsFor` orders them.
   */
  async function treeAndArtefactsFor(productId: string): Promise<{ docs: DocMeta[]; artefacts: DocMeta[] }> {
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents WHERE product_id = ? AND role_job IS NULL
          ORDER BY lower(folder), lower(title)`,
      )
      .all(productId)) as DocRow[];
    return { docs: rows.filter((r) => r.artefact !== 1).map(toDocMeta), artefacts: rows.filter((r) => r.artefact === 1).map(toDocMeta) };
  }

  /**
   * Each named role's own documents on a product, content and all, in one
   * statement (AFK-2566), each role's ordered as `listDocsFor` orders them.
   * A role with none is absent. Listed then read one at a time, a role's
   * tab paid a statement per document on every nudge.
   */
  async function roleDocsFor(productId: string, roles: readonly string[]): Promise<Map<string, Doc[]>> {
    const out = new Map<string, Doc[]>();
    if (roles.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS}, content FROM documents
          WHERE product_id = ? AND role_job IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY lower(folder), lower(title)`,
      )
      .all(productId, JSON.stringify(roles))) as DocRow[];
    for (const row of rows) {
      const list = out.get(row.role_job!) ?? [];
      list.push({ ...toDocMeta(row), content: row.content });
      out.set(row.role_job!, list);
    }
    return out;
  }

  /**
   * The first `limit` of `listDocsFor(owner)`, metadata only, and how many
   * there are in all, in one statement (AFK-728): what a briefing names
   * before it says how many more `list_docs` would show.
   */
  async function docPageFor(owner: DocOwner, limit: number): Promise<{ docs: DocMeta[]; total: number }> {
    const resolved = await resolveOwner(owner);
    const [column, value] = ownerColumn(resolved);
    const roleJob = "roleJob" in resolved ? (resolved.roleJob ?? null) : null;
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS}, COUNT(*) OVER () AS total FROM documents
          WHERE ${column} = ? AND role_job IS NOT DISTINCT FROM ?::text AND artefact = ?
          ORDER BY lower(folder), lower(title)
          LIMIT ?`,
      )
      .all(value, roleJob, artefactOf(resolved), limit)) as (Omit<DocRow, "content"> & { total: number | string })[];
    return { docs: rows.map(toDocMeta), total: rows.length > 0 ? Number(rows[0].total) : 0 };
  }

  /**
   * Todo id → its own documents (no role's), in one query for a list of
   * todos, ordered as `listDocsFor` orders them (AFK-653). A todo that owns
   * nothing is absent. Per todo, the product page's map was a round trip
   * for each of its todos.
   */
  async function docsOwnedByTodos(todoIds: string[]): Promise<Record<string, DocMeta[]>> {
    const out: Record<string, DocMeta[]> = {};
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents
          WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND role_job IS NULL
          ORDER BY lower(folder), lower(title)`,
      )
      .all(JSON.stringify(todoIds))) as DocRow[];
    for (const row of rows) (out[row.todo_id!] ??= []).push(toDocMeta(row));
    return out;
  }

  /**
   * Session id → the documents it made its plans (AFK-2118), in one query
   * for a list of sessions, each session's ordered as `listDocsFor` orders
   * them. A session with no plan is absent. Per session, an epic's pane was
   * a round trip for each session that filed a member.
   */
  async function planDocsOfSessions(sessionIds: string[]): Promise<Map<string, DocMeta[]>> {
    const out = new Map<string, DocMeta[]>();
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents
          WHERE session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND role_job IS NULL AND plan = 1
          ORDER BY lower(folder), lower(title)`,
      )
      .all(JSON.stringify([...new Set(sessionIds)]))) as DocRow[];
    for (const row of rows) {
      const docs = out.get(row.session_id!) ?? [];
      docs.push(toDocMeta(row));
      out.set(row.session_id!, docs);
    }
    return out;
  }

  async function updateDoc(
    id: string,
    patch: { title?: string; content?: string; folder?: string; description?: string; sources?: string; confluence?: string },
    writer: string | null = null,
    { ifContent, read, person = null }: { ifContent?: string; read?: string; person?: Actor | null } = {},
  ): Promise<Doc | null> {
    // One statement (AFK-727), versioned (AFK-1969). The write always lands
    // only while the content is the text it is versioned against, so its
    // delta is taken against the text it replaces. `ifContent` makes that the
    // caller's compare-and-swap, as `updateTodo`'s `ifBody` is: null comes
    // back when the content has moved on — an `edit_doc` applied to content
    // read earlier and written back whole would otherwise undo an edit landed
    // in between. `read` is only the text the caller last read: where it has
    // moved on, the write reads it again and lands anyway, as a rewrite
    // always did. Given neither, the write reads it first. `person` names a
    // person whose press wrote it, as taking an edit made in Confluence into
    // an artefact does (AFK-14492).
    let base = ifContent ?? read;
    for (let tries = 0; tries < 5; tries++) {
      if (base === undefined) {
        const current = await getDoc(id);
        if (!current) return null;
        base = current.content;
      }
      const written = await writeDoc(
        id,
        "edit",
        `title = COALESCE(@title::text, title),
         description = COALESCE(@description::text, description),
         content = @next::text,
         folder = COALESCE(@folder::text, folder),
         updated_at = statement_timestamp()`,
        patchParams(patch),
        { base, next: patch.content ?? base },
        { writer, person },
        "edit",
      );
      if (written || ifContent !== undefined) return written;
      base = undefined;
    }
    return null;
  }

  /**
   * Stamp a document's body as accepted by the user, now, or clear the stamp
   * (AFK-437, adr/0046). Stamped by the write the user's card let through —
   * the only route by which the ops manager's Ops policy changes — so the
   * stamp always dates the body that stands; cleared on a document that has
   * just stopped being the policy, by a rename or a move. The person whose
   * yes let the write through is written with the date (AFK-2050), so an
   * earlier acceptor never stands beside a later one's date: null where no
   * person answered (a seed, a test), and cleared with the stamp.
   */
  async function setDocAccepted(
    id: string,
    accepted: boolean,
    by: Actor | null = null,
    writer: string | null = null,
  ): Promise<Doc | null> {
    // Each stamp is a version of its own (AFK-1969), naming the person, and
    // `accepted_version` names it: which text an acceptance accepted reads
    // back from there, however the document is written after.
    const person = accepted ? by : null;
    const write = versionedUpdate(
      id,
      accepted ? "accept" : "unaccept",
      `accepted_at = ${accepted ? "statement_timestamp()" : "NULL"}, accepted_by_person_id = @personId::text, accepted_by_person_name = @personName::text${accepted ? "" : ", accepted_version = NULL"}`,
      {},
      null,
      { writer, person },
      { accepted },
    );
    const row = (await db.prepare(write.sql).get(write.params)) as DocRow | undefined;
    return row ? { ...toDocMeta(row), content: row.content } : null;
  }

  /**
   * A product's Ops policy, accepted or not: the ops manager's own document
   * under `OPS_POLICY_TITLE`. The oldest wins where a role has made two, the
   * same order a listing gives.
   */
  async function opsPolicyFor(productId: string): Promise<DocMeta | null> {
    return await signedDocFor(productId, "ops_manager");
  }

  /** Each Ops policy's parse, by id, beside the `updated_at` it was parsed at: kept across misses (AFK-2129). */
  const policyParses = new Map<string, { updatedAt: string; parsed: unknown }>();

  /**
   * Every product's Ops policy, the one `opsPolicyFor` picks, by product,
   * each with its body parsed by `parse` (AFK-2129): what a read across
   * products, such as Releases, takes in place of two reads a product.
   * Remembered until a document is written, and the remembered value holds
   * the parses, never the text, since every hit is a copy of it. A miss
   * reads every policy's metadata, then the text only of a policy whose
   * `updated_at` moved since its last parse, in one statement for those.
   * One parse is kept for the process, so give the same `parse` every time.
   */
  /** Forgets every kept parse, so the next miss reads every policy's text: the route budgets' cold look. */
  function forgetOpsPolicyParses(): void {
    policyParses.clear();
    codeHealthParses.clear();
  }

  async function opsPolicyReadings<T>(parse: (content: string) => T): Promise<Record<string, { meta: DocMeta; parsed: T }>> {
    return db.cached(["documents"], "ops-policy-readings", async () => {
      const metas = ((await db
        .prepare(
          `SELECT DISTINCT ON (product_id) ${DOC_META_COLUMNS} FROM documents
            WHERE product_id IS NOT NULL AND role_job = 'ops_manager' AND title = ?
            ORDER BY product_id, created_at`,
        )
        .all(OPS_POLICY_TITLE)) as DocRow[]).map(toDocMeta);
      await parseStale(policyParses, metas, parse);
      const out: Record<string, { meta: DocMeta; parsed: T }> = {};
      for (const meta of metas) {
        const kept = policyParses.get(meta.id);
        if (kept) out[meta.productId!] = { meta, parsed: kept.parsed as T };
      }
      return out;
    });
  }

  /** Parse into `parses` the text of each of `metas` whose `updated_at` moved since its last parse, read in one statement for all of them. */
  async function parseStale<T>(parses: Map<string, { updatedAt: string; parsed: unknown }>, metas: DocMeta[], parse: (content: string) => T): Promise<void> {
    const stale = metas.filter((m) => parses.get(m.id)?.updatedAt !== m.updatedAt);
    if (stale.length === 0) return;
    const rows = (await db
      .prepare("SELECT id, updated_at, content FROM documents WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
      .all(JSON.stringify(stale.map((m) => m.id)))) as { id: string; updated_at: string; content: string }[];
    for (const r of rows) parses.set(r.id, { updatedAt: r.updated_at, parsed: parse(r.content) });
  }

  /** Each Verification standard's and Quality register's parse for Metrics' Code health section, by id (AFK-11279), as `policyParses` keeps the Ops policy's. */
  const codeHealthParses = new Map<string, { updatedAt: string; parsed: unknown }>();

  /**
   * Every product's Verification standard, as `policyDocsFor` picks it (a
   * role's own ahead of a tree copy, then the oldest), and its Quality
   * register, as `signedDocFor` picks it, with the register's acceptance,
   * each parsed by its own function (AFK-11279): what Metrics' Code health
   * section reads whether each product has adopted Code health, and its
   * target, from. Read as `opsPolicyReadings` reads, the text only where it
   * moved since its last parse; give the same functions every time. An
   * artefact titled as either is never read as it (AFK-14638).
   */
  async function codeHealthPolicyReadings<S, R>(
    standard: (content: string) => S,
    register: (content: string) => R,
  ): Promise<Record<string, { standard: S | null; register: { parsed: R; accepted: boolean } | null }>> {
    return db.cached(["documents"], "code-health-policy-readings", async () => {
      const metas = ((await db
        .prepare(
          `SELECT DISTINCT ON (product_id, lower(title)) ${DOC_META_COLUMNS} FROM documents
            WHERE product_id IS NOT NULL AND artefact = 0
              AND (lower(title) = 'verification standard' OR (role_job = 'tech_lead' AND title = ?))
            ORDER BY product_id, lower(title), role_job IS NULL, created_at`,
        )
        .all(QUALITY_REGISTER_TITLE)) as DocRow[]).map(toDocMeta);
      const isRegister = (m: DocMeta) => m.roleJob === "tech_lead" && m.title === QUALITY_REGISTER_TITLE;
      await parseStale(codeHealthParses, metas.filter((m) => !isRegister(m)), standard);
      await parseStale(codeHealthParses, metas.filter(isRegister), register);
      const out: Record<string, { standard: S | null; register: { parsed: R; accepted: boolean } | null }> = {};
      for (const meta of metas) {
        const kept = codeHealthParses.get(meta.id);
        if (!kept) continue;
        const row = (out[meta.productId!] ??= { standard: null, register: null });
        if (isRegister(meta)) row.register = { parsed: kept.parsed as R, accepted: meta.acceptedAt !== null };
        else row.standard = kept.parsed as S;
      }
      return out;
    });
  }

  /** The title a role's signed document has on this product (`signedDocTitle`): the ops manager's is its Working agreement on an unmanaged one (AFK-2654). */
  async function signedTitleOn(productId: string, role: AmendedDocument): Promise<string> {
    const row = (await db.prepare("SELECT managed FROM products WHERE id = ?").get(productId)) as { managed: boolean | null } | undefined;
    return signedDocTitle(role, row?.managed !== false) ?? OPS_POLICY_TITLE;
  }

  /** Who accepted the body a signed document stands at, by the name they had then, or null where nobody has (AFK-2658). */
  async function acceptedByName(docId: string): Promise<string | null> {
    const row = (await db.prepare("SELECT accepted_by_person_name FROM documents WHERE id = ? AND accepted_at IS NOT NULL").get(docId)) as
      | { accepted_by_person_name: string | null }
      | undefined;
    return row?.accepted_by_person_name ?? null;
  }

  /** A signed role document (AFK-1004): the Ops policy, the Security standard, the Balance standard or the Quality register, as `opsPolicyFor` reads the first. */
  async function signedDocFor(productId: string, role: AmendedDocument): Promise<DocMeta | null> {
    const row = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents
          WHERE product_id = ? AND role_job = ? AND title = ?
          ORDER BY created_at LIMIT 1`,
      )
      .get(productId, role, await signedTitleOn(productId, role))) as DocRow | undefined;
    return row ? toDocMeta(row) : null;
  }

  /**
   * A product's policies (AFK-1742): each of `POLICY_TITLES` the product has,
   * role-owned or in the tree, in that order, one per title — a role's own
   * ahead of a tree copy, then the oldest. Each comes with its content, from
   * which the briefing reads its shape or its headings, and a Verify the
   * rules it quotes (AFK-3345): still one statement. An artefact is never
   * one, whatever its title (AFK-14638).
   */
  async function policyDocsFor(productId: string): Promise<PolicyDoc[]> {
    // A role's reference rides in the same statement, its content left out (AFK-7225).
    const references = POLICY_REFERENCES.map((r) => r.title.toLowerCase());
    const rows = (await db
      .prepare(
        `SELECT id, title, role_job, CASE WHEN lower(title) IN (SELECT value FROM json_array_elements_text(?::json) AS value) THEN content ELSE '' END AS content
           FROM documents
          WHERE product_id = ? AND artefact = 0 AND lower(title) IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY role_job IS NULL, created_at`,
      )
      .all(JSON.stringify(POLICY_TITLE_KEYS), productId, JSON.stringify([...POLICY_TITLE_KEYS, ...references]))) as {
      id: string;
      title: string;
      role_job: string | null;
      content: string;
    }[];
    const out: PolicyDoc[] = [];
    for (const titles of POLICY_TITLES) {
      const keys = titles.map((t) => t.toLowerCase());
      const row = rows.find((r) => keys.includes(r.title.toLowerCase()));
      if (!row) continue;
      const kept = POLICY_REFERENCES.find((r) => r.policy.toLowerCase() === row.title.toLowerCase() && r.role === row.role_job);
      const ref = kept && rows.find((r) => r.role_job === kept.role && r.title === kept.title);
      out.push({ id: row.id, title: row.title, roleJob: row.role_job, content: row.content, ...(ref ? { reference: { id: ref.id, title: ref.title } } : {}) });
    }
    return out;
  }

  /**
   * Move a document to another owner — a client's tree, a product's, a
   * todo's attachments, or a session's (AFK-100). One UPDATE of the
   * four owner columns, because the CHECK constraint already models them as
   * mutually exclusive: setting the new one and nulling the other three in the
   * same statement is the only shape that ever satisfies it, in every
   * direction — onto and off the session owner included.
   *
   * `record` goes with them, so a document arriving on a session says which
   * kind it is and one leaving is left with the 0 every other owner writes.
   *
   * Folder rides along optionally, so a document arriving in a tree can be
   * filed on the way in rather than in a second call. The id does not change,
   * so every `doc:` link pointing at this document survives the move, and the
   * generated `search` column follows the UPDATE by itself.
   */
  async function moveDoc(
    id: string,
    owner: DocOwner,
    folder?: string,
    writer: string | null = null,
  ): Promise<Doc | null> {
    // One statement, as updateDoc (AFK-727). An owner named by ref costs a
    // read first; one named by id, nothing.
    // The move's version carries the new owner; every version before it
    // keeps the owner it was written under (AFK-1969).
    const [productId, clientId, todoId, sessionId, record, roleJob, plan, artefact] = ownerColumns(await resolveOwner(owner));
    return writeDoc(
      id,
      "move",
      `product_id = @productId,
         client_id = @clientId,
         todo_id = @todoId,
         session_id = @sessionId,
         record = @record,
         role_job = @roleJob,
         plan = @plan,
         artefact = @artefact,
         folder = COALESCE(@folder::text, folder),
         updated_at = statement_timestamp()`,
      {
        productId,
        clientId,
        todoId,
        sessionId,
        record,
        roleJob,
        plan,
        artefact,
        folder: folder !== undefined ? normalizeFolder(folder) : null,
      },
      null,
      { writer },
      "move",
    );
  }

  /**
   * Documents whose body carries a `doc:` link to this one. Deleting leaves
   * those links pointing at nothing — markdown link targets are plain text, so
   * nothing else would notice. Read this before the delete, not after.
   */
  async function listDocsLinkingTo(docId: string): Promise<DocMeta[]> {
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS} FROM documents WHERE id <> ? AND ${DOC_TEXT} ILIKE ? ORDER BY lower(title)`,
      )
      .all(docId, `%doc:${docId}%`)) as DocRow[];
    return rows.map(toDocMeta);
  }

  /**
   * Which of these ids name a document, at any altitude (AFK-1973): what a
   * `doc:` link's warning at write and the lint read, so a link to a todo's
   * attachment or a session's record counts as sound whoever reads it.
   */
  async function existingDocIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = (await db
      .prepare(`SELECT id FROM documents WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`)
      .all(JSON.stringify(ids))) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  /** A product's tree with each document's text, for the lint (AFK-1973): the rows listDocsForProduct lists, artefacts left out (AFK-14482). */
  async function treeDocsWithContent(productId: string): Promise<Doc[]> {
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS}, content FROM documents WHERE product_id = ? AND role_job IS NULL AND artefact = 0 ORDER BY lower(folder), lower(title)`,
      )
      .all(productId)) as DocRow[];
    return rows.map((r) => ({ ...toDocMeta(r), content: r.content }));
  }

  /**
   * The documents of a product, its roles' among them, and of its client's
   * tree whose text matches any of `patterns`, Postgres regexes (AFK-12959):
   * what a Verify's notice of removed names reads, so only the documents that
   * hit leave the store. A todo's attachments and a session's documents are
   * left out, as are other products' and the product's artefacts
   * (AFK-14482), which say nothing true of the product.
   */
  async function docsMatchingAny(patterns: string[], owners: { productId: string; clientId: string | null }): Promise<Doc[]> {
    if (patterns.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS}, content FROM documents
          WHERE (product_id = ? OR client_id = ?) AND todo_id IS NULL AND session_id IS NULL AND artefact = 0
            AND ${DOC_TEXT} ~ ANY (ARRAY(SELECT json_array_elements_text(?::json)))
          ORDER BY lower(folder), lower(title)`,
      )
      .all(owners.productId, owners.clientId, JSON.stringify(patterns))) as DocRow[];
    return rows.map((r) => ({ ...toDocMeta(r), content: r.content }));
  }

  /**
   * Every document whose content names this ref, at any altitude — a client's
   * tree, a product's, another todo's attachments.
   *
   * Docs attached to the todo itself are excluded: they are already listed as
   * its attachments, six pixels above, and a document appearing twice in one
   * card says the two lists mean different things when they do not.
   *
   * The shape listDocsLinkingTo already has, with the boundary filter on top —
   * ILIKE narrows to `%AFK-7%`, which also catches AFK-70, and mentionsRef
   * decides. Ordered as listDocsFor orders: folder, then title.
   */
  async function listDocsMentioning(ref: string, excludeTodoId: string): Promise<DocMeta[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM documents
          WHERE (todo_id IS NULL OR todo_id <> ?) AND ${DOC_TEXT} ILIKE ? ESCAPE '\\'
          ORDER BY lower(folder), lower(title)`,
      )
      .all(excludeTodoId, likeContains(ref))) as DocRow[];
    return rows.filter((r) => mentionsRef(r.content, ref)).map(toDocMeta);
  }

  /**
   * Delete a document. Its versions stay, the last a `delete` under the
   * owner it had, and go only when that owner goes (AFK-1969). Returns false
   * when there was nothing to delete.
   */
  async function deleteDoc(id: string, writer: string | null = null): Promise<boolean> {
    const write = versionedDelete(id, { writer });
    return (await db.prepare(write.sql).get(write.params)) !== undefined;
  }

  async function searchDocs(
    queryText: string,
    opts: {
      productId?: string;
      clientId?: string;
      todoId?: string;
      sessionId?: string;
      /** A role's own documents by its job, or null for none of any role's; left out, any. */
      roleJob?: RoleJob | null;
      limit?: number;
    } = {},
  ): Promise<DocSearchHit[]> {
    // Each term is its own phrase, so user input can't break tsquery syntax
    // and a hyphenated term matches its words side by side, as FTS5's quoted
    // terms did; terms AND. No prefix matching, as FTS5 had none here.
    const terms = queryText.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const words = terms.map(termWords);
    const first = words.find((w) => w !== null) ?? null;
    const rows = (await db
      .prepare(
        `SELECT ${DOC_META_COLUMNS}, ${SEARCH_SNIPPET} AS snip
         FROM (SELECT ${D_DOC_META_COLUMNS}, d.content, d.rowid, q.query, ts_rank(d.search, q.query) AS rank
               FROM documents d, (SELECT ${terms.map(() => "phraseto_tsquery('simple', ?)").join(" && ")} AS query) q
               WHERE ${words.map(termMatch).join(" AND ")}
                 AND (?::text IS NULL OR d.product_id = ?)
                 AND (?::text IS NULL OR d.client_id = ?)
                 AND (?::text IS NULL OR d.todo_id = ?)
                 AND (?::text IS NULL OR d.session_id = ?)
                 AND (?::text = 'any' OR d.role_job IS NOT DISTINCT FROM ?::text)
               ORDER BY rank DESC, d.rowid
               LIMIT ?) hit,
              ${SEARCH_HEADLINE}
         ORDER BY rank DESC, rowid`,
      )
      .all(
        first,
        first,
        ...terms,
        ...terms.flatMap((t, i) => (words[i] === null ? [t] : [t, words[i]])),
        ...scopeParams(opts),
        opts.limit ?? 20,
      )) as (DocRow & { snip: string })[];
    return rows.map((r) => ({ ...toDocMeta(r), snippet: r.snip }));
  }

  return {
    listClientsWithProducts,
    getClientWithProducts,
    listProductsWithDocs,
    listDocsForProduct,
    listDocsForClient,
    getProductWithDocs,
    getDoc,
    resolveOwner,
    createDoc,
    docsTouchedBy,
    listDocsFor,
    docPageFor,
    treeAndArtefactsFor,
    roleDocsFor,
    docsOwnedByTodos,
    planDocsOfSessions,
    updateDoc,
    setDocAccepted,
    opsPolicyFor,
    opsPolicyReadings,
    forgetOpsPolicyParses,
    signedDocFor,
    acceptedByName,
    policyDocsFor,
    codeHealthPolicyReadings,
    moveDoc,
    listDocsLinkingTo,
    existingDocIds,
    treeDocsWithContent,
    docsMatchingAny,
    listDocsMentioning,
    deleteDoc,
    searchDocs,
  };
}

export type Docs = ReturnType<typeof makeDocs>;
