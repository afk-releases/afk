import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import type { Actor } from "../domain/jobs";
import type { ArtefactPlace } from "../domain/documents";
import type { ArtefactPage, ArtefactPublish, PublishState } from "../domain/artefact-publishes";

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

const iso = (v: string | Date) => new Date(v).toISOString();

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
  };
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

  /** Ends a claim, published or refused, with the page it wrote and the words of a refusal. */
  async function endPublish(id: string, end: { state: "published" | "refused"; pageId?: string | null; pageVersion?: number | null; words?: string | null }): Promise<ArtefactPublish | null> {
    const row = (await db
      .prepare(
        `UPDATE artefact_publishes SET state = ?, page_id = COALESCE(?, page_id), page_version = COALESCE(?, page_version), words = ?, ended_at = ?
          WHERE id = ? AND state = 'publishing' RETURNING *`,
      )
      .get(end.state, end.pageId ?? null, end.pageVersion ?? null, end.words ?? null, new Date().toISOString(), id)) as PublishRow | undefined;
    return row ? toPublish(row) : null;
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
   * has lapsed, which a later press may hold now, is refused.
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
      await db
        .prepare(
          `INSERT INTO wiki_pages (id, product_id, tool, place, page_id, url, parent, parent_title, title, document_id, document_version, page_version)
           VALUES (?, ?, 'confluence', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), w.productId, w.place, w.pageId, w.url, w.parent, w.parentTitle, w.title, w.documentId, w.documentVersion, w.pageVersion);
    })();
  }

  /** The newest version of an artefact sent for review, by a link or a print, or null where none was. */
  async function newestSentVersion(documentId: string): Promise<number | null> {
    const row = (await db.prepare("SELECT max(version) AS version FROM artefact_reviews WHERE document_id = ?").get(documentId)) as { version: number | null } | undefined;
    return row?.version ?? null;
  }

  return { claimPublish, endPublish, artefactPublishes, artefactPageOf, putArtefactPage, newestSentVersion };
}

export type ArtefactPublishes = ReturnType<typeof makeArtefactPublishes>;
