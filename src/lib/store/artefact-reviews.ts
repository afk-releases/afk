import type { PgDb } from "./connection";
import { randomBytes, randomUUID } from "node:crypto";
import type { Actor } from "../domain/jobs";
import type { ArtefactReview, ArtefactShare, ReviewDiagram, ReviewHow } from "../domain/artefact-reviews";

interface ShareRow {
  id: string;
  token: string;
  document_id: string;
  version: number;
  purpose: ReviewHow;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  created_by_person_id: string | null;
  created_by_person_name: string | null;
  revoked_by_person_id: string | null;
  revoked_by_person_name: string | null;
}

interface ReviewRow {
  id: string;
  document_id: string;
  version: number;
  how: ReviewHow;
  share_id: string;
  at: string;
  person_id: string | null;
  person_name: string | null;
}

const actor = (id: string | null, name: string | null): Actor | null => (id ? { id, name: name ?? "" } : null);
const iso = (v: string | Date) => new Date(v).toISOString();

function toShare(r: ShareRow): ArtefactShare {
  return {
    id: r.id,
    token: r.token,
    documentId: r.document_id,
    version: r.version,
    purpose: r.purpose,
    expiresAt: iso(r.expires_at),
    revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
    createdAt: iso(r.created_at),
    createdBy: actor(r.created_by_person_id, r.created_by_person_name),
    revokedBy: actor(r.revoked_by_person_id, r.revoked_by_person_name),
  };
}

/** A token's bytes: past the 24 the Security standard's *Routes* asks of an artefact's link. */
export const SHARE_TOKEN_BYTES = 32;

/** A send's whole write: its diagrams, its link and its record of who sent it. */
export interface ReviewSend {
  documentId: string;
  version: number;
  how: ReviewHow;
  /** How long the link lasts from the instant the send is written, which stamps its making too. */
  lastsMs: number;
  diagrams: ReviewDiagram[];
  by: Actor | null;
}

/**
 * An artefact's versions sent for review (AFK-14486): the links that open
 * them on the design origin, the PNGs of their diagrams, and each send.
 */
export function makeArtefactReviews(db: PgDb) {
  /**
   * A version's diagrams written where it holds none: how many rows went in.
   * A version's stored set is never replaced (AFK-14935, the Security
   * standard's *Routes*), so a later send or Publish press can't swap the
   * pictures a link shows or a page was written with. Two writers that both
   * find none meet on the key, and the one that comes second writes nothing.
   * Run inside the caller's transaction.
   */
  async function keepDiagrams(documentId: string, version: number, diagrams: ReviewDiagram[], now: string): Promise<number> {
    const held = (await db.prepare("SELECT count(*) AS n FROM artefact_diagrams WHERE document_id = ? AND version = ?").get(documentId, version)) as { n: number | string };
    if (Number(held.n) > 0) return 0;
    const put = db.prepare("INSERT INTO artefact_diagrams (document_id, version, hash, bytes, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (document_id, version, hash) DO NOTHING");
    let kept = 0;
    for (const d of diagrams) kept += (await put.run(documentId, version, d.hash, Buffer.from(d.bytes), now)).changes;
    return kept;
  }

  /**
   * A Publish press's diagrams for a version that holds none (AFK-14935):
   * true where this press stored the whole set, false where the version
   * held one already or another write stored it first.
   */
  async function keepArtefactDiagrams(documentId: string, version: number, diagrams: ReviewDiagram[]): Promise<boolean> {
    let kept = 0;
    await db.transaction(async () => {
      kept = await keepDiagrams(documentId, version, diagrams, new Date().toISOString());
    })();
    return kept === diagrams.length;
  }

  /**
   * One send, in one transaction with nothing slow inside it: its diagrams
   * where the version holds none, a stored set standing as it is, then the
   * link and the record of who sent it.
   */
  async function sendForReview(send: ReviewSend): Promise<ArtefactReview> {
    const id = randomUUID();
    const reviewId = randomUUID();
    const token = randomBytes(SHARE_TOKEN_BYTES).toString("base64url");
    const at = Date.now();
    const now = new Date(at).toISOString();
    const expiresAt = new Date(at + send.lastsMs).toISOString();
    const by = send.by;
    await db.transaction(async () => {
      await keepDiagrams(send.documentId, send.version, send.diagrams, now);
      await db
        .prepare(
          "INSERT INTO artefact_shares (id, token, document_id, version, purpose, expires_at, created_at, created_by_person_id, created_by_person_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, token, send.documentId, send.version, send.how, expiresAt, now, by?.id ?? null, by?.name ?? null);
      await db
        .prepare("INSERT INTO artefact_reviews (id, document_id, version, how, share_id, at, person_id, person_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(reviewId, send.documentId, send.version, send.how, id, now, by?.id ?? null, by?.name ?? null);
    })();
    const share = toShare((await db.prepare("SELECT * FROM artefact_shares WHERE id = ?").get(id)) as ShareRow);
    return { id: reviewId, documentId: send.documentId, version: send.version, how: send.how, at: now, by, share };
  }

  /** An artefact's links a person handed out that still open, newest first: never a print's. */
  async function listLiveArtefactShares(documentId: string, now = new Date().toISOString()): Promise<ArtefactShare[]> {
    const rows = (await db
      .prepare("SELECT * FROM artefact_shares WHERE document_id = ? AND purpose = 'link' AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, seq DESC")
      .all(documentId, now)) as ShareRow[];
    return rows.map(toShare);
  }

  async function getArtefactShare(by: { id: string } | { token: string }): Promise<ArtefactShare | null> {
    const row = (
      "id" in by
        ? await db.prepare("SELECT * FROM artefact_shares WHERE id = ?").get(by.id)
        : await db.prepare("SELECT * FROM artefact_shares WHERE token = ?").get(by.token)
    ) as ShareRow | undefined;
    return row ? toShare(row) : null;
  }

  /** Ends a link at once, recording who and when; false where it was revoked already. */
  async function revokeArtefactShare(id: string, by: Actor | null): Promise<boolean> {
    return (
      (await db
        .prepare("UPDATE artefact_shares SET revoked_at = ?, revoked_by_person_id = ?, revoked_by_person_name = ? WHERE id = ? AND revoked_at IS NULL")
        .run(new Date().toISOString(), by?.id ?? null, by?.name ?? null, id)).changes > 0
    );
  }

  /** The newest send of an artefact, with its link: what the Review row reads. */
  async function latestArtefactReview(documentId: string): Promise<ArtefactReview | null> {
    const row = (await db
      .prepare("SELECT * FROM artefact_reviews WHERE document_id = ? ORDER BY at DESC, seq DESC LIMIT 1")
      .get(documentId)) as ReviewRow | undefined;
    if (!row) return null;
    const share = await getArtefactShare({ id: row.share_id });
    if (!share) return null;
    return { id: row.id, documentId: row.document_id, version: row.version, how: row.how, at: iso(row.at), by: actor(row.person_id, row.person_name), share };
  }

  /** A version's stored diagram, by its fence's hash. */
  async function getArtefactDiagram(documentId: string, version: number, hash: string): Promise<Buffer | null> {
    const row = (await db.prepare("SELECT bytes FROM artefact_diagrams WHERE document_id = ? AND version = ? AND hash = ?").get(documentId, version, hash)) as
      | { bytes: Buffer }
      | undefined;
    return row ? Buffer.from(row.bytes) : null;
  }

  /** The hashes of a version's stored diagrams. */
  async function artefactDiagramHashes(documentId: string, version: number): Promise<string[]> {
    const rows = (await db.prepare("SELECT hash FROM artefact_diagrams WHERE document_id = ? AND version = ? ORDER BY hash").all(documentId, version)) as { hash: string }[];
    return rows.map((r) => r.hash);
  }

  return {
    keepArtefactDiagrams,
    sendForReview,
    listLiveArtefactShares,
    getArtefactShare,
    revokeArtefactShare,
    latestArtefactReview,
    getArtefactDiagram,
    artefactDiagramHashes,
  };
}

export type ArtefactReviews = ReturnType<typeof makeArtefactReviews>;
