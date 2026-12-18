import type { Actor } from "./jobs";

/**
 * An artefact's version sent for review (AFK-14486, the Security standard's
 * *Routes*, an artefact's review link): the link that opens it on the design
 * origin, the diagrams its sender's browser drew, and each send.
 */

/** How a version was sent: a link a person hands out, or Print for review's one-hour link, which no list shows. */
export type ReviewHow = "link" | "print";

/** A link to one version of one artefact: a stored random token, so a revoke ends it at once. */
export interface ArtefactShare {
  id: string;
  token: string;
  documentId: string;
  version: number;
  purpose: ReviewHow;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  createdBy: Actor | null;
  revokedBy: Actor | null;
}

/** One send of a version for review, with the link it made. */
export interface ArtefactReview {
  id: string;
  documentId: string;
  version: number;
  how: ReviewHow;
  at: string;
  by: Actor | null;
  share: ArtefactShare;
}

/** A diagram's PNG, under the SHA-256 of its mermaid fence's source. */
export interface ReviewDiagram {
  hash: string;
  bytes: Uint8Array;
}
