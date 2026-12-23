import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import type { Actor } from "../domain/jobs";
import type { ArtefactPlace } from "../domain/documents";
import type { ArtefactPage, ArtefactPublish, ConfluenceEdit, EditDecision, HandPage, PageRead, PublishState } from "../domain/artefact-publishes";
import { PageHeld } from "../domain/artefact-publishes";

interface PublishRow {
  id: string;
  document_id: string;
  version: number;
  space: string;
  parent: string;
  state: PublishState;
  page_id: string | null;
  page_version: number | null;
  words: string | null;
  person_id: string | null;
  person_name: string | null;
  at: string | Date;
  ended_at: string | Date | null;
  edit_page_version: number | null;
  edit_by: string | null;
  edit_at: string | Date | null;
  edit_base: number | null;
  edit_body: string | null;
  decision: "taken" | "turned_down" | null;
  decided_by_id: string | null;
  decided_by_name: string | null;
  decided_at: string | Date | null;
  taken_version: number | null;
  replaced_page_version: number | null;
}

interface ReadRow {
  page_id: string;
  page_version: number;
  title: string;
  created_by: string | null;
  edited_by: string | null;
  edited_at: string | Date | null;
  body: string;
  person_id: string | null;
  person_name: string | null;
  at: string | Date;
}

interface PageRow {
  page_id: string;
  url: string;
  place: string;
  parent: string;
  parent_title: string | null;
  title: string;
  document_version: number | null;
  page_version: number | null;
}

/** A published artefact as afk's artefact check reads it (AFK-14943): the version it last published. */
export interface PublishedArtefact {
  documentId: string;
  productId: string;
  title: string;
  version: number;
}

/** A redraft todo afk's artefact check filed (AFK-14943). */
export interface RedraftTodo {
  id: string;
  ref: string;
  open: boolean;
  body: string;
}

const iso = (v: string | Date) => new Date(v).toISOString();

function readOf(r: ReadRow): PageRead {
  return {
    pageId: r.page_id,
    pageVersion: r.page_version,
    title: r.title,
    createdBy: r.created_by,
    editedBy: r.edited_by,
    editedAt: r.edited_at ? iso(r.edited_at) : null,
    body: r.body,
    by: r.person_id ? { id: r.person_id, name: r.person_name ?? "" } : null,
    at: iso(r.at),
  };
}

function toPublish(r: PublishRow): ArtefactPublish {
  return {
    id: r.id,
    documentId: r.document_id,
    version: r.version,
    place: { space: r.space, parent: r.parent },
    state: r.state,
    pageId: r.page_id,
    pageVersion: r.page_version,
    words: r.words,
    by: r.person_id ? { id: r.person_id, name: r.person_name ?? "" } : null,
    at: iso(r.at),
    endedAt: r.ended_at ? iso(r.ended_at) : null,
    edit: editOf(r),
    replacedPageVersion: r.replaced_page_version ?? null,
  };
}

/** The edit in Confluence a refused press read, with how a person decided it. */
function editOf(r: PublishRow): ConfluenceEdit | null {
  if (r.edit_page_version === null) return null;
  return {
    publishId: r.id,
    pageVersion: r.edit_page_version,
    by: r.edit_by,
    at: r.edit_at ? iso(r.edit_at) : null,
    base: r.edit_base,
    body: r.edit_body,
    decision: decisionOf(r),
  };
}

function decisionOf(r: PublishRow): EditDecision | null {
  if (!r.decision || !r.decided_at) return null;
  const by = { id: r.decided_by_id ?? "", name: r.decided_by_name ?? "" };
  // A take whose version isn't written yet is still being taken in: it reads as undecided, and holds the row against a second press.
  if (r.decision === "taken") return r.taken_version === null ? null : { kind: "taken", version: r.taken_version, by, at: iso(r.decided_at) };
  return { kind: "turned_down", by, at: iso(r.decided_at) };
}

/**
 * How long a claim stands before a later press takes it as a publish that
 * stopped without ending, as a hub restart mid-publish leaves one. It must
 * outlast the longest publish it covers: at most 55 calls to Confluence
 * (the space and the parent, the page read, its create or update, a file
 * for each of at most 50 diagrams, and the page read again), each held to
 * `ATLASSIAN_BOUND_MS`, 3 s, about 165 s. A publish whose claim has lapsed
 * writes no page record (`putArtefactPage`).
 */
export const CLAIM_LAPSE_MS = 10 * 60_000;

/** The words a lapsed claim ends with. */
export const LAPSED_WORDS = "afk stopped before this publish ended, so whether Confluence took all of it is unknown. Publish again to finish it.";

/** What a claim records: the version, the place its dialog showed, and the person pressing. */
export interface PublishClaim {
  documentId: string;
  version: number;
  place: ArtefactPlace;
  by: Actor | null;
}

/** What a refused press read of an edit made in Confluence (AFK-14492). */
export interface EditRead {
  pageVersion: number;
  by: string | null;
  at: string | null;
  base: number | null;
  body: string | null;
}

/** An edit read as its columns are written, in order: all null where the press read none. */
function editColumns(e: EditRead | undefined): (string | number | null)[] {
  return e ? [e.pageVersion, e.by, e.at, e.base, e.body] : [null, null, null, null, null];
}

/** The page afk made for an artefact, as a publish records it. */
export interface PageWrite {
  /** The publish writing it, whose claim must still stand. */
  claimId: string;
  documentId: string;
  productId: string;
  /** `<site>/<space>`, as afk's wiki pages record their place. */
  place: string;
  pageId: string;
  url: string;
  parent: string;
  /** The parent page's title, as the publish's check of the parent read it. */
  parentTitle: string;
  title: string;
  documentVersion: number | null;
  pageVersion: number;
}

/**
 * An artefact's publishes to Confluence (AFK-14487): each press, the claim
 * one holds while it writes, and the page afk made for the artefact.
 */
export function makeArtefactPublishes(db: PgDb) {
  /**
   * Takes the artefact's one claim, or null where another press holds it.
   * A claim older than `CLAIM_LAPSE_MS` ends refused first, in words that
   * say so. The partial unique index decides between two presses at once.
   */
  async function claimPublish(claim: PublishClaim, now = Date.now()): Promise<ArtefactPublish | null> {
    const at = new Date(now).toISOString();
    return db.transaction(async () => {
      await db
        .prepare("UPDATE artefact_publishes SET state = 'refused', words = ?, ended_at = ? WHERE document_id = ? AND state = 'publishing' AND at < ?")
        .run(LAPSED_WORDS, at, claim.documentId, new Date(now - CLAIM_LAPSE_MS).toISOString());
      const row = (await db
        .prepare(
          `INSERT INTO artefact_publishes (id, document_id, version, space, parent, state, person_id, person_name, at)
           VALUES (?, ?, ?, ?, ?, 'publishing', ?, ?, ?)
           ON CONFLICT (document_id) WHERE state = 'publishing' DO NOTHING RETURNING *`,
        )
        .get(randomUUID(), claim.documentId, claim.version, claim.place.space, claim.place.parent, claim.by?.id ?? null, claim.by?.name ?? null, at)) as PublishRow | undefined;
      return row ? toPublish(row) : null;
    })();
  }

  /** Ends a claim, published or refused, with the page it wrote, the words of a refusal, and an edit in Confluence that refused it (AFK-14492). */
  async function endPublish(
    id: string,
    end: { state: "published" | "refused"; pageId?: string | null; pageVersion?: number | null; words?: string | null; edit?: EditRead; replacedPageVersion?: number | null },
  ): Promise<ArtefactPublish | null> {
    const row = (await db
      .prepare(
        `UPDATE artefact_publishes SET state = ?, page_id = COALESCE(?, page_id), page_version = COALESCE(?, page_version), words = ?, ended_at = ?,
                edit_page_version = ?, edit_by = ?, edit_at = ?, edit_base = ?, edit_body = ?, replaced_page_version = ?
          WHERE id = ? AND state = 'publishing' RETURNING *`,
      )
      .get(end.state, end.pageId ?? null, end.pageVersion ?? null, end.words ?? null, new Date().toISOString(), ...editColumns(end.edit), end.replacedPageVersion ?? null, id)) as
      | PublishRow
      | undefined;
    return row ? toPublish(row) : null;
  }

  /**
   * The newest edit in Confluence a refused press of the artefact read,
   * decided or not, while no publish has written the page since (AFK-14492):
   * once one has, the edit is history.
   */
  async function confluenceEditOf(documentId: string): Promise<ConfluenceEdit | null> {
    const row = (await db
      .prepare(
        `SELECT * FROM artefact_publishes e WHERE e.document_id = ? AND e.edit_page_version IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM artefact_publishes p WHERE p.document_id = e.document_id AND p.state = 'published' AND (p.at, p.seq) > (e.at, e.seq))
          ORDER BY e.at DESC, e.seq DESC LIMIT 1`,
      )
      .get(documentId)) as PublishRow | undefined;
    return row ? editOf(row) : null;
  }

  /**
   * How a person decided an edit that stands at the page's Confluence
   * version `pageVersion` (AFK-14492): turned down, or taken in as a version
   * of the artefact; null where nobody has, or a take is still writing its
   * version. Only once decided may a publish write over a page that moved
   * on from afk's version, and only while it stands there.
   */
  async function decidedEditAt(documentId: string, pageVersion: number): Promise<{ kind: "turned_down" } | { kind: "taken"; version: number } | null> {
    const row = (await db
      .prepare(
        `SELECT decision, taken_version FROM artefact_publishes WHERE document_id = ? AND edit_page_version = ?
            AND (decision = 'turned_down' OR (decision = 'taken' AND taken_version IS NOT NULL))
          ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(documentId, pageVersion)) as { decision: "taken" | "turned_down"; taken_version: number | null } | undefined;
    if (!row) return null;
    return row.decision === "taken" ? { kind: "taken", version: row.taken_version! } : { kind: "turned_down" };
  }

  /**
   * Records a person's decision on the edit a press read, while nobody has
   * decided it: false where somebody has, or a take is under way. A take is
   * recorded first with no version, holding the row while the version is
   * written; `tookEdit` ends it with the version, `untakeEdit` puts it back.
   */
  async function decideEdit(publishId: string, kind: "taken" | "turned_down", by: Actor): Promise<boolean> {
    const done = await db
      .prepare(
        `UPDATE artefact_publishes SET decision = ?, decided_by_id = ?, decided_by_name = ?, decided_at = ?
          WHERE id = ? AND edit_page_version IS NOT NULL AND decision IS NULL`,
      )
      .run(kind, by.id, by.name, new Date().toISOString(), publishId);
    return done.changes > 0;
  }

  /** Ends a take with the artefact's version that took the edit in. */
  async function tookEdit(publishId: string, version: number): Promise<void> {
    await db.prepare("UPDATE artefact_publishes SET taken_version = ? WHERE id = ? AND decision = 'taken' AND taken_version IS NULL").run(version, publishId);
  }

  /** Puts back a take that wrote no version, so the edit stands undecided. */
  async function untakeEdit(publishId: string): Promise<void> {
    await db
      .prepare("UPDATE artefact_publishes SET decision = NULL, decided_by_id = NULL, decided_by_name = NULL, decided_at = NULL WHERE id = ? AND decision = 'taken' AND taken_version IS NULL")
      .run(publishId);
  }

  /** An artefact's newest press, and its newest that published: what its Confluence row and its refusal read. */
  async function artefactPublishes(documentId: string): Promise<{ latest: ArtefactPublish | null; published: ArtefactPublish | null }> {
    const [latest, published] = await Promise.all([
      db.prepare("SELECT * FROM artefact_publishes WHERE document_id = ? ORDER BY at DESC, seq DESC LIMIT 1").get(documentId) as Promise<PublishRow | undefined>,
      db.prepare("SELECT * FROM artefact_publishes WHERE document_id = ? AND state = 'published' ORDER BY at DESC, seq DESC LIMIT 1").get(documentId) as Promise<PublishRow | undefined>,
    ]);
    return { latest: latest ? toPublish(latest) : null, published: published ? toPublish(published) : null };
  }

  /** The page afk made for an artefact, by the artefact. */
  async function artefactPageOf(documentId: string): Promise<ArtefactPage | null> {
    const row = (await db
      .prepare("SELECT page_id, url, place, parent, parent_title, title, document_version, page_version FROM wiki_pages WHERE document_id = ?")
      .get(documentId)) as PageRow | undefined;
    return row
      ? { pageId: row.page_id, url: row.url, place: row.place, parent: row.parent, parentTitle: row.parent_title, title: row.title, documentVersion: row.document_version, pageVersion: row.page_version }
      : null;
  }

  /**
   * Records the page afk made or wrote for an artefact, by the artefact: the
   * moment Confluence hands back a new page's id, and again once a publish
   * ends with the version it wrote. A null `documentVersion` keeps the one
   * recorded. Only the publish holding the artefact's claim writes it, so
   * the update or the insert is the only write of that row; one whose claim
   * has lapsed, which a later press may hold now, is refused, and so is an
   * insert of a page another document of the client holds (`PageHeld`).
   */
  async function putArtefactPage(w: PageWrite): Promise<void> {
    await db.transaction(async () => {
      const claim = (await db.prepare("SELECT state FROM artefact_publishes WHERE id = ? FOR UPDATE").get(w.claimId)) as { state: PublishState } | undefined;
      if (claim?.state !== "publishing") throw new Error(LAPSED_WORDS);
      const updated = await db
        .prepare(
          `UPDATE wiki_pages SET page_id = ?, url = ?, title = ?, place = ?, parent = ?, parent_title = ?, document_version = COALESCE(?, document_version), page_version = ?, updated_at = statement_timestamp()
            WHERE document_id = ?`,
        )
        .run(w.pageId, w.url, w.title, w.place, w.parent, w.parentTitle, w.documentVersion, w.pageVersion, w.documentId);
      if (updated.changes > 0) return;
      // A page someone made by hand that two artefacts named (AFK-14937): transactions never interleave, so the first to record it holds it.
      const held = (await db
        .prepare(
          `SELECT w.document_id FROM wiki_pages w JOIN products p ON p.id = w.product_id
            WHERE w.tool = 'confluence' AND w.page_id = ? AND p.client_id = (SELECT client_id FROM products WHERE id = ?)
            LIMIT 1`,
        )
        .get(w.pageId, w.productId)) as { document_id: string | null } | undefined;
      if (held) throw new PageHeld(w.pageId, held.document_id);
      await db
        .prepare(
          `INSERT INTO wiki_pages (id, product_id, tool, place, page_id, url, parent, parent_title, title, document_id, document_version, page_version)
           VALUES (?, ?, 'confluence', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), w.productId, w.place, w.pageId, w.url, w.parent, w.parentTitle, w.title, w.documentId, w.documentVersion, w.pageVersion);
    })();
  }

  /**
   * Every artefact still in the store with the version it last published
   * (AFK-14943), what afk's artefact check reads each tick: one row an
   * artefact, its newest `published` press, by `artefact_publishes`' own
   * order. A handful on any board, since only a person's press publishes.
   */
  async function publishedArtefacts(): Promise<PublishedArtefact[]> {
    const rows = (await db
      .prepare(
        `SELECT DISTINCT ON (p.document_id) p.document_id, p.version, d.product_id, d.title
           FROM artefact_publishes p JOIN documents d ON d.id = p.document_id AND d.artefact = 1
          WHERE p.state = 'published' AND d.product_id IS NOT NULL
          ORDER BY p.document_id, p.at DESC, p.seq DESC`,
      )
      .all()) as { document_id: string; version: number; product_id: string; title: string }[];
    return rows.map((r) => ({ documentId: r.document_id, version: r.version, productId: r.product_id, title: r.title }));
  }

  /**
   * The redraft todos afk's artefact check filed (AFK-14943), newest first:
   * every one open, so one whose artefact has gone is found too, and every
   * one closed on the products named, where the check finds an artefact's
   * newest by the line naming it. Seeks `idx_todos_artefact_check`, which
   * holds the check's rows alone.
   */
  async function redraftTodos(productIds: string[]): Promise<RedraftTodo[]> {
    const rows = (await db
      .prepare(
        `SELECT id, ref, state, body FROM todos
          WHERE creator_part = 'artefact_check' AND (state = 'open' OR product_id IN (SELECT value FROM json_array_elements_text(?::json)))
          ORDER BY created_at DESC, id DESC`,
      )
      .all(JSON.stringify(productIds))) as { id: string; ref: string; state: "open" | "closed"; body: string }[];
    return rows.map((r) => ({ id: r.id, ref: r.ref, open: r.state === "open", body: r.body }));
  }

  /** Which of `ids` name an artefact still in the store (AFK-14943): an open redraft todo of one deleted since closes. */
  async function artefactsKept(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = (await db
      .prepare("SELECT id FROM documents WHERE id IN (SELECT value FROM json_array_elements_text(?::json)) AND artefact = 1")
      .all(JSON.stringify(ids))) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Which document of the product's client afk already records Confluence
   * page `pageId` for (AFK-14937): an artefact's id, or null for a page afk's
   * own wiki writes; undefined where none. Only an artefact with no page of
   * its own asks, so a page found is always another's. A page of another
   * client's is never named, since its id says nothing here.
   */
  async function pageRecordedFor(pageId: string, productId: string): Promise<{ documentId: string | null } | undefined> {
    const row = (await db
      .prepare(
        `SELECT w.document_id FROM wiki_pages w JOIN products p ON p.id = w.product_id
          WHERE w.tool = 'confluence' AND w.page_id = ? AND p.client_id = (SELECT client_id FROM products WHERE id = ?)
          LIMIT 1`,
      )
      .get(pageId, productId)) as { document_id: string | null } | undefined;
    return row ? { documentId: row.document_id } : undefined;
  }

  /** Records a person's Merge first (AFK-14937): the page someone made by hand, as afk read it, with its body as markdown. */
  async function putPageRead(documentId: string, page: HandPage, body: string, by: Actor | null): Promise<PageRead> {
    const row = (await db
      .prepare(
        `INSERT INTO artefact_page_reads (id, document_id, page_id, page_version, title, created_by, edited_by, edited_at, body, person_id, person_name, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(randomUUID(), documentId, page.pageId, page.version, page.title, page.createdBy, page.editedBy, page.editedAt, body, by?.id ?? null, by?.name ?? null, new Date().toISOString())) as ReadRow;
    return readOf(row);
  }

  /** An artefact's newest Merge first read of page `pageId` (AFK-14937), or null where none was pressed. */
  async function pageReadOf(documentId: string, pageId: string): Promise<PageRead | null> {
    const row = (await db.prepare("SELECT * FROM artefact_page_reads WHERE document_id = ? AND page_id = ? ORDER BY at DESC, seq DESC LIMIT 1").get(documentId, pageId)) as ReadRow | undefined;
    return row ? readOf(row) : null;
  }

  return { claimPublish, endPublish, artefactPublishes, artefactPageOf, putArtefactPage, pageRecordedFor, putPageRead, pageReadOf, confluenceEditOf, decidedEditAt, decideEdit, tookEdit, untakeEdit, publishedArtefacts, redraftTodos, artefactsKept };
}

export type ArtefactPublishes = ReturnType<typeof makeArtefactPublishes>;
