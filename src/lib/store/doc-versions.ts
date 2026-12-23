import type { PgDb } from "./connection";
import type { ArtefactPlace, ArtefactSource, DocEditKind, DocVersion, DocVersionMeta } from "../domain/documents";
import type { Actor } from "../domain/jobs";
import { applyDelta, deltaLength, deltaSize, makeDelta, type Delta } from "../doc-delta";

/**
 * A document's versions (AFK-1969): one row for every write it takes, in the
 * same statement as the write, so a write never lands without its version.
 *
 * Version n is the document as it stood after write n. Each row holds its
 * text as a delta from the one before, or a snapshot (`content`) once the
 * deltas since the last snapshot add up to the text's length, so a read
 * rebuilds from at most about twice the text. `sha` is the md5 of the text
 * the version rebuilds to: a write whose text before doesn't hash to the
 * newest version's (a document from before versions, or one the release
 * before wrote during a roll) first keeps that text as a `found` version, so
 * nothing a write replaces is lost.
 *
 * The owner columns are the document's at that write: a move's version
 * carries the new owner, and every earlier version keeps the owner it was
 * written under, which is the reach it is read with (`tools/docs.ts`).
 */

/**
 * The delta of a write that keeps the text: a move, an accept, a delete.
 * A marker rather than a keep of the text's length, since Postgres counts a
 * text's length in code points and `applyDelta` in UTF-16 units, so a keep
 * written in SQL falls one short for every character past U+FFFF. Never
 * valid JSON for a `Delta`, which is always an array.
 */
export const UNCHANGED = "=";

/** The owner and identity columns a version copies from the document row. */
const OWNER = "product_id, client_id, todo_id, session_id, role_job, record, plan, artefact";
const W_OWNER = OWNER.split(", ").map((c) => `w.${c}`).join(", ");

/** The columns a version row is written with, in order. */
const VERSION_COLUMNS = `document_id, version, kind, title, description, folder, content, delta, chain, sha, added, removed, writer_session_id, person_id, person_name, ${OWNER}`;

/**
 * The columns a write's own version is written with: the sources an
 * artefact's write named (AFK-14485) and the place in Confluence it named
 * (AFK-14487), each as JSON, or NULL where it named none. A `found` or
 * `purge` version names neither.
 */
const KEPT_COLUMNS = `${VERSION_COLUMNS}, sources, confluence`;

/** A version's kept place as JSON: `{"space", "parent"}`, with `"page"` where it takes over a page (AFK-14937), or `{}` where its write cleared it. */
export function placeOfJson(json: string): ArtefactPlace | null {
  const p = JSON.parse(json) as Partial<ArtefactPlace>;
  if (typeof p.space !== "string" || typeof p.parent !== "string") return null;
  return typeof p.page === "string" ? { space: p.space, parent: p.parent, page: p.page } : { space: p.space, parent: p.parent };
}

/** What a listing reads of a version: everything but the text. */
const META_COLUMNS = `document_id, version, kind, title, description, folder, added, removed, writer_session_id, person_id, person_name, ${OWNER}, at`;

/** Who a version names: the session that wrote it, and the person whose yes an accept carries. */
export interface VersionBy {
  writer: string | null;
  person?: Actor | null;
}

/**
 * The text a content-changing write puts in, with the text it read: the
 * write lands only while the document still holds `base` (compare-and-swap),
 * so the delta is always taken against the text it replaces.
 */
export interface VersionText {
  base: string;
  next: string;
}

/** The kinds a write records. A reader takes any other string as it comes. */
export type VersionKind = "create" | "edit" | "move" | "accept" | "unaccept" | "delete" | "purge" | "notice" | "undo";

/**
 * The text parameters of a write: the delta from `base`, its stored length
 * and the characters it adds and takes out. A write that keeps the text has
 * no `VersionText`, and SQL keeps it whole.
 */
function textParams(text: VersionText | null): Record<string, unknown> {
  if (!text) return { base: null, next: null, delta: null, deltaLen: null, added: 0, removed: 0 };
  const delta: Delta = makeDelta(text.base, text.next);
  const { added, removed } = deltaSize(delta);
  return { base: text.base, next: text.next, delta: JSON.stringify(delta), deltaLen: deltaLength(delta), added, removed };
}

/**
 * The CTEs that version a write to one document, given `written`, the
 * write's own CTE returning the document's row as it now stands, with
 * `version` already bumped by `bump` (below). `before` is how the text
 * before the write is named in SQL: the base the caller read, or the row's
 * own content where the write keeps the text.
 *
 * - `last` is the newest version's hash and chain;
 * - `known` says whether the text before is that version's;
 * - `found` keeps the text before where it isn't, at the version before the write's;
 * - `kept` is the write's own version: a delta, or a snapshot once the chain
 *   would reach the text's length.
 */
function versionCtes(kind: VersionKind, before: string, prevRow: string): string {
  return `
    found AS (
      INSERT INTO document_versions (${VERSION_COLUMNS})
      SELECT w.id, w.version - 1, 'found', p.title, p.description, p.folder, ${before}, NULL, 0, md5(${before}), 0, 0, NULL, NULL, NULL,
             p.product_id, p.client_id, p.todo_id, p.session_id, p.role_job, p.record, p.plan, p.artefact
        FROM written w, ${prevRow} p, known
       WHERE NOT known.ok
    ),
    step AS (
      SELECT w.*,
             COALESCE(@delta::text, '${UNCHANGED}') AS d,
             COALESCE(@deltaLen::int, ${UNCHANGED.length}) AS dl,
             CASE WHEN known.ok THEN COALESCE((SELECT chain FROM last), 0) ELSE 0 END AS c
        FROM written w, known
    ),
    kept AS (
      INSERT INTO document_versions (${KEPT_COLUMNS})
      SELECT s.id, s.version, '${kind}', s.title, s.description, s.folder,
             CASE WHEN s.snap THEN s.content END,
             CASE WHEN s.snap THEN NULL ELSE s.d END,
             CASE WHEN s.snap THEN 0 ELSE s.c + s.dl END,
             md5(s.content), @added::int, @removed::int, @writer::text, @personId::text, @personName::text,
             ${OWNER.split(", ").map((c) => `s.${c}`).join(", ")}, @sources::text, @confluence::text
        FROM (SELECT *, d <> '${UNCHANGED}' AND c + dl >= length(content) AS snap FROM step) s
    )`;
}

/**
 * `last` and `known` for a write: whether the text before it, `before`, is
 * the newest version's.
 */
function knownCtes(before: string): string {
  return `
    last AS (
      SELECT sha, chain FROM document_versions WHERE document_id = @id ORDER BY version DESC LIMIT 1
    ),
    known AS (
      SELECT EXISTS (SELECT 1 FROM last) AND (SELECT sha FROM last) = md5(${before}) AS ok
    )`;
}

/** How much `documents.version` moves: one, or two where a `found` version goes first. */
const BUMP = "version + CASE WHEN (SELECT ok FROM known) THEN 1 ELSE 2 END";

export interface VersionedWrite {
  sql: string;
  params: Record<string, unknown>;
}

/**
 * An UPDATE of one document, versioned, as one statement. `set` is the SET
 * list without `version`, which this adds; with `text` the write lands only
 * while the content is still `text.base`, and `set` should write `content`
 * from `@next`. Returns the document row as it stands, or nothing where the
 * write landed nowhere.
 *
 * `accepted` stamps `accepted_version` with the new version, and `edit`
 * records the write in `document_edits` too, as AFK-233's rows have it.
 */
export function versionedUpdate(
  id: string,
  kind: VersionKind,
  set: string,
  setParams: Record<string, unknown>,
  text: VersionText | null,
  by: VersionBy,
  { accepted = false, edit = null }: { accepted?: boolean; edit?: DocEditKind | null } = {},
): VersionedWrite {
  const before = text ? "@base::text" : "p.content";
  const knownBefore = text ? "@base::text" : "(SELECT content FROM prev)";
  return {
    sql: `WITH prev AS (SELECT * FROM documents WHERE id = @id),
          ${knownCtes(knownBefore)},
          written AS (
            UPDATE documents SET ${set}, version = ${BUMP}${accepted ? `, accepted_version = ${BUMP}` : ""}
             WHERE id = @id ${text ? "AND content = @base::text" : ""}
             RETURNING *
          ),
          ${versionCtes(kind, before, "prev")}${edit ? `,
          edits AS (
            INSERT INTO document_edits (document_id, session_id, kind)
            SELECT id, @writer::text, '${edit}' FROM written WHERE @writer::text IS NOT NULL
          )` : ""}
          SELECT * FROM written`,
    params: {
      sources: null,
      confluence: null,
      ...setParams,
      id,
      ...textParams(text),
      writer: by.writer,
      personId: by.person?.id ?? null,
      personName: by.person?.name ?? null,
    },
  };
}

/**
 * An INSERT of a new document and its first version, as one statement.
 * `insert` is the INSERT … RETURNING * itself, which must write `version` 1.
 */
export function versionedCreate(insert: string, insertParams: Record<string, unknown>, by: VersionBy, kind: VersionKind = "create"): VersionedWrite {
  return {
    sql: `WITH written AS (${insert}),
          kept AS (
            INSERT INTO document_versions (${KEPT_COLUMNS})
            SELECT w.id, 1, '${kind}', w.title, w.description, w.folder, w.content, NULL, 0, md5(w.content), length(w.content), 0,
                   @writer::text, @personId::text, @personName::text, ${W_OWNER}, @sources::text, @confluence::text
              FROM written w
          )
          SELECT * FROM written`,
    params: { sources: null, confluence: null, ...insertParams, writer: by.writer, personId: by.person?.id ?? null, personName: by.person?.name ?? null },
  };
}

/**
 * A DELETE of one document, versioned, as one statement: its last version
 * is a `delete` under the owner it had, keeping the text, so a deleted
 * document's history still reads.
 */
export function versionedDelete(id: string, by: VersionBy): VersionedWrite {
  return {
    sql: `WITH prev AS (SELECT * FROM documents WHERE id = @id),
          ${knownCtes("(SELECT content FROM prev)")},
          gone AS (DELETE FROM documents WHERE id = @id RETURNING *),
          written AS (
            SELECT g.id, g.${BUMP} AS version, g.title, g.description, g.folder, g.content, ${OWNER.split(", ").map((c) => `g.${c}`).join(", ")}
              FROM gone g
          ),
          ${versionCtes("delete", "p.content", "prev")}
          SELECT * FROM gone`,
    params: { id, sources: null, confluence: null, ...textParams(null), writer: by.writer, personId: by.person?.id ?? null, personName: by.person?.name ?? null },
  };
}

/**
 * The most sources one version of an artefact keeps (AFK-14485): it bounds
 * the documents one write looks up and the list every read of the artefact
 * reads whole, which its plan is told. A design draws on a handful.
 */
export const SOURCES_KEPT = 20;

/** A document a write may name as an artefact's source, as `sourceCandidates` reads it (AFK-14485). */
export interface SourceCandidate {
  id: string;
  title: string;
  version: number;
  productId: string | null;
  clientId: string | null;
  todoId: string | null;
  sessionId: string | null;
  roleJob: string | null;
  record: boolean;
  plan: boolean;
  artefact: boolean;
}

interface CandidateRow {
  id: string;
  title: string;
  version: number;
  product_id: string | null;
  client_id: string | null;
  todo_id: string | null;
  session_id: string | null;
  role_job: string | null;
  record: number;
  plan: number;
  artefact: number;
}

interface SourceRow {
  document_id: string;
  source_id: string;
  drew: number;
  now: number | null;
  product_id: string | null;
  client_id: string | null;
  title: string;
}

interface VersionRow {
  document_id: string;
  version: number;
  kind: string;
  title: string;
  description: string;
  folder: string;
  content?: string | null;
  delta?: string | null;
  added: number;
  removed: number;
  writer_session_id: string | null;
  person_id: string | null;
  person_name: string | null;
  product_id: string | null;
  client_id: string | null;
  todo_id: string | null;
  session_id: string | null;
  role_job: string | null;
  record: number;
  plan: number;
  artefact: number;
  at: string;
}

function toMeta(r: VersionRow): DocVersionMeta {
  return {
    documentId: r.document_id,
    version: r.version,
    kind: r.kind,
    title: r.title,
    description: r.description,
    folder: r.folder,
    added: r.added,
    removed: r.removed,
    writerSessionId: r.writer_session_id,
    personId: r.person_id,
    personName: r.person_name,
    productId: r.product_id,
    clientId: r.client_id,
    todoId: r.todo_id,
    sessionId: r.session_id,
    roleJob: r.role_job,
    record: r.record === 1,
    plan: r.plan === 1,
    artefact: r.artefact === 1,
    at: r.at,
  };
}

/** A page of versions, newest first, and the cursor for the page before where there is one. */
export interface VersionPage {
  versions: DocVersionMeta[];
  more: boolean;
  /** Where a listing across documents goes on from: the last version's time, document and number. */
  next?: string;
}

/** A page of a product's versions, each naming the trust todo of the amendment whose Accept wrote it, where one did. */
export interface ProductVersionPage extends Omit<VersionPage, "versions"> {
  versions: (DocVersionMeta & { trustTodo: string | null })[];
}

/** The cursor after a version, in a listing across documents: its time, document and number. */
const cursorAfter = (r: VersionRow) => `${r.at}|${r.document_id}|${r.version}`;

/**
 * A listing's cursor as the parameters of its row comparison. A bare time,
 * the cursor before AFK-10238, reads as every version before that time,
 * since no document id sorts below the empty string.
 */
function cursorOf(before: string | undefined): { at: string | null; doc: string; version: number } {
  if (!before) return { at: null, doc: "", version: 0 };
  const [at, doc, version] = before.split("|");
  if (doc === undefined) return { at, doc: "", version: 0 };
  return { at, doc, version: Number(version) };
}

/** The page a listing across documents read one row past, with the cursor after its last row. */
function pageOf(rows: VersionRow[], limit: number): VersionPage {
  const page = rows.slice(0, limit);
  return { versions: page.map(toMeta), more: rows.length > limit, ...(rows.length > limit ? { next: cursorAfter(page[page.length - 1]) } : {}) };
}

export function makeDocVersions(db: PgDb) {
  /** A document's versions, newest first: `before` a version number for the page before. */
  async function listDocVersions(documentId: string, { before, limit = 20 }: { before?: number; limit?: number } = {}): Promise<VersionPage> {
    const rows = (await db
      .prepare(
        `SELECT ${META_COLUMNS} FROM document_versions
          WHERE document_id = ? AND (?::int IS NULL OR version < ?::int)
          ORDER BY version DESC LIMIT ?`,
      )
      .all(documentId, before ?? null, before ?? null, limit + 1)) as VersionRow[];
    return { versions: rows.slice(0, limit).map(toMeta), more: rows.length > limit };
  }

  /**
   * The versions a todo's sessions wrote, newest first, whatever document
   * each is of: what a Verify reads to see what a Do did to the documents.
   * `before` is a `next` this gave, for the page before.
   */
  async function listTodoVersions(todoId: string, { before, limit = 20 }: { before?: string; limit?: number } = {}): Promise<VersionPage> {
    const from = cursorOf(before);
    const rows = (await db
      .prepare(
        `SELECT ${META_COLUMNS} FROM document_versions
          WHERE writer_session_id IN (SELECT id FROM sessions WHERE altitude = 'todo' AND attach_id = @todo)
            AND (@at::timestamptz IS NULL OR (at, document_id, version) < (@at::timestamptz, @doc::text, @version::int))
          ORDER BY at DESC, document_id DESC, version DESC LIMIT @limit`,
      )
      .all({ todo: todoId, ...from, limit: limit + 1 })) as VersionRow[];
    return pageOf(rows, limit);
  }

  /**
   * The versions written to a product's own documents in a window (AFK-10238),
   * newest first: every write `at` or after `since` and before `until`, to a
   * document the product owned at that write, its role documents included.
   * A todo's and a session's documents are owned by those, never the
   * product, so neither is listed. `before` is a `next` this gave, for the
   * page before. Each version written as an amendment's Accept names that
   * amendment's trust todo.
   *
   * The page seeks `idx_document_versions_product_at` on the row value
   * (at, document_id, version), all three descending, so paging neither
   * skips nor repeats a version. Versions of two documents written in one
   * millisecond come by document id, not by which was written first.
   */
  async function listProductVersions(
    productId: string,
    { since, until, before, limit = 20 }: { since: string; until?: string; before?: string; limit?: number },
  ): Promise<ProductVersionPage> {
    const from = cursorOf(before);
    const rows = (await db
      .prepare(
        `SELECT ${META_COLUMNS.split(", ").map((c) => `v.${c}`).join(", ")},
                CASE WHEN v.kind IN ('accept', 'notice') AND v.role_job IS NOT NULL THEN
                  (SELECT t.ref FROM policy_amendments a JOIN todos t ON t.id = a.trust_todo_id
                    WHERE a.product_id = v.product_id AND a.document_role = v.role_job AND a.wrote_version = v.version
                    ORDER BY a.answered_at DESC LIMIT 1)
                END AS trust_todo
           FROM document_versions v
          WHERE v.product_id = @product
            AND v.at >= @since::timestamptz
            AND (@until::timestamptz IS NULL OR v.at < @until::timestamptz)
            AND (@at::timestamptz IS NULL OR (v.at, v.document_id, v.version) < (@at::timestamptz, @doc::text, @version::int))
          ORDER BY v.at DESC, v.document_id DESC, v.version DESC LIMIT @limit`,
      )
      .all({ product: productId, since, until: until ?? null, ...from, limit: limit + 1 })) as (VersionRow & { trust_todo: string | null })[];
    const page = rows.slice(0, limit);
    return {
      versions: page.map((r) => ({ ...toMeta(r), trustTodo: r.trust_todo })),
      more: rows.length > limit,
      ...(rows.length > limit ? { next: cursorAfter(page[page.length - 1]) } : {}),
    };
  }

  /**
   * One version as it stood, its text rebuilt from the newest snapshot at or
   * before it: one statement, whatever the chain. Null where there is no
   * such version.
   */
  async function getDocVersion(documentId: string, version: number): Promise<DocVersion | null> {
    const rows = (await db
      .prepare(
        `SELECT ${META_COLUMNS}, content, delta FROM document_versions
          WHERE document_id = @id AND version <= @v
            AND version >= COALESCE((SELECT max(version) FROM document_versions
                                      WHERE document_id = @id AND version <= @v AND content IS NOT NULL), 0)
          ORDER BY version`,
      )
      .all({ id: documentId, v: version })) as VersionRow[];
    const last = rows[rows.length - 1];
    if (!last || last.version !== version) return null;
    let text = "";
    for (const r of rows) {
      if (r.content != null) text = r.content;
      else if (r.delta !== UNCHANGED) text = applyDelta(text, JSON.parse(r.delta!) as Delta);
    }
    return { ...toMeta(last), content: text };
  }

  /**
   * A document as it stood at an instant, its text rebuilt (AFK-6573): the
   * newest version written at or before `at`, or, where `at` comes before
   * every version, the first, marked `first`. Null where it has no versions.
   */
  async function docVersionAt(documentId: string, at: string): Promise<(DocVersion & { first: boolean }) | null> {
    const row = (await db
      .prepare(
        `SELECT COALESCE(
                  (SELECT max(version) FROM document_versions WHERE document_id = @id AND at <= @at::timestamptz),
                  (SELECT min(version) FROM document_versions WHERE document_id = @id)
                ) AS version,
                (NOT EXISTS (SELECT 1 FROM document_versions WHERE document_id = @id AND at <= @at::timestamptz))::int AS first`,
      )
      .get({ id: documentId, at })) as { version: number | null; first: number };
    if (row.version == null) return null;
    const got = await getDocVersion(documentId, row.version);
    return got ? { ...got, first: row.first === 1 } : null;
  }

  /** The newest version of a document, without its text: where a deleted one's history is read from. */
  async function latestDocVersion(documentId: string): Promise<DocVersionMeta | null> {
    const row = (await db
      .prepare(`SELECT ${META_COLUMNS} FROM document_versions WHERE document_id = ? ORDER BY version DESC LIMIT 1`)
      .get(documentId)) as VersionRow | undefined;
    return row ? toMeta(row) : null;
  }

  /**
   * Purge a deleted document's versions (AFK-6802): every version goes, and
   * one `purge` version takes the next number, under the owner the last one
   * had, with no text, naming the person who purged it. That tombstone is
   * what `read_doc` and `doc_history` name in their refusal. One statement,
   * landing nowhere while the document still exists or was purged already;
   * null where it landed nowhere, else the tombstone and how many went.
   */
  async function purgeDocVersions(documentId: string, person: Actor): Promise<{ tombstone: DocVersionMeta; purged: number } | null> {
    const row = (await db
      .prepare(
        `WITH last AS (
           SELECT * FROM document_versions WHERE document_id = @id ORDER BY version DESC LIMIT 1
         ),
         gone AS (
           DELETE FROM document_versions
            WHERE document_id = @id
              AND NOT EXISTS (SELECT 1 FROM documents WHERE id = @id)
              AND (SELECT kind FROM last) <> 'purge'
           RETURNING version
         ),
         kept AS (
           INSERT INTO document_versions (${VERSION_COLUMNS})
           SELECT l.document_id, l.version + 1, 'purge', l.title, l.description, l.folder, '', NULL, 0, md5(''), 0, 0,
                  NULL, @personId::text, @personName::text, ${OWNER.split(", ").map((c) => `l.${c}`).join(", ")}
             FROM last l
            WHERE EXISTS (SELECT 1 FROM gone)
           RETURNING ${META_COLUMNS}
         )
         SELECT kept.*, (SELECT count(*) FROM gone)::int AS purged FROM kept`,
      )
      .get({ id: documentId, personId: person.id, personName: person.name })) as (VersionRow & { purged: number }) | undefined;
    return row ? { tombstone: toMeta(row), purged: row.purged } : null;
  }

  /**
   * Each document `ids` names as a source can be (AFK-14485): its owner and
   * kind, which a write's check reads, and the version it stands at, which
   * the write records. An id with no document is left out.
   */
  async function sourceCandidates(ids: string[]): Promise<SourceCandidate[]> {
    if (ids.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT id, title, version, product_id, client_id, todo_id, session_id, role_job, record, plan, artefact
           FROM documents WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
      )
      .all(JSON.stringify(ids))) as CandidateRow[];
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      version: r.version,
      productId: r.product_id,
      clientId: r.client_id,
      todoId: r.todo_id,
      sessionId: r.session_id,
      roleJob: r.role_job,
      record: r.record === 1,
      plan: r.plan === 1,
      artefact: r.artefact === 1,
    }));
  }

  /**
   * The sources of each artefact `ids` names (AFK-14485), at version `at`
   * where it is given and at the newest otherwise: those of the newest
   * version at or before it whose write named them, a `[]` included, which
   * names none. One backward seek per artefact on the versions' key, stopping
   * at the first such version, and one seek on the documents' key per source.
   * Both lists are LATERALs with a LIMIT: Postgres guesses 100 rows for a
   * JSON function, so without them the planner hashed every document and,
   * past `jit_above_cost`, compiled the statement (25 ms on a copy, against
   * 0.25 ms with them). Each source comes in the order the write
   * named it, with the version it drew on, and its title and version now,
   * or, deleted since, the title its last version had and no version now.
   * An artefact whose versions name none is left out.
   */
  async function artefactSourcesOf(ids: string[], at?: number): Promise<Map<string, ArtefactSource[]>> {
    const out = new Map<string, ArtefactSource[]>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare(
        `WITH named AS (
           SELECT i.value AS document_id, l.sources
             FROM json_array_elements_text(@ids::json) AS i(value)
             CROSS JOIN LATERAL (
               SELECT v.sources FROM document_versions v
                WHERE v.document_id = i.value AND v.sources IS NOT NULL AND (@at::int IS NULL OR v.version <= @at::int)
                ORDER BY v.version DESC LIMIT 1
             ) l
         ),
         each AS (
           SELECT n.document_id, s.n, s.value->>'id' AS source_id, (s.value->>'version')::int AS drew
             FROM named n
             CROSS JOIN LATERAL (SELECT value, n FROM json_array_elements(n.sources::json) WITH ORDINALITY AS j(value, n) LIMIT ${SOURCES_KEPT}) s
         )
         SELECT e.document_id, e.source_id, e.drew, d.version AS now, d.product_id, d.client_id,
                COALESCE(d.title, (SELECT lv.title FROM document_versions lv WHERE lv.document_id = e.source_id ORDER BY lv.version DESC LIMIT 1), '') AS title
           FROM each e
           LEFT JOIN LATERAL (SELECT title, version, product_id, client_id FROM documents WHERE id = e.source_id LIMIT 1) d ON true
          ORDER BY e.document_id, e.n`,
      )
      .all({ ids: JSON.stringify(ids), at: at ?? null })) as SourceRow[];
    for (const r of rows) {
      const list = out.get(r.document_id) ?? [];
      list.push({ id: r.source_id, title: r.title, version: r.drew, now: r.now, productId: r.product_id, clientId: r.client_id });
      out.set(r.document_id, list);
    }
    return out;
  }

  /**
   * Where an artefact's version goes in Confluence (AFK-14487), at version
   * `at` where given and at the newest otherwise: the place of the newest
   * version at or before it whose write named one, by one backward seek on
   * the versions' key. Null where none names one, or the newest that does
   * cleared it (`{}`).
   */
  async function artefactPlaceOf(id: string, at?: number): Promise<ArtefactPlace | null> {
    const row = (await db
      .prepare(
        `SELECT confluence FROM document_versions
          WHERE document_id = @id AND confluence IS NOT NULL AND (@at::int IS NULL OR version <= @at::int)
          ORDER BY version DESC LIMIT 1`,
      )
      .get({ id, at: at ?? null })) as { confluence: string } | undefined;
    return row ? placeOfJson(row.confluence) : null;
  }

  return { listDocVersions, listTodoVersions, listProductVersions, getDocVersion, docVersionAt, latestDocVersion, purgeDocVersions, sourceCandidates, artefactSourcesOf, artefactPlaceOf };
}

export type DocVersions = ReturnType<typeof makeDocVersions>;
