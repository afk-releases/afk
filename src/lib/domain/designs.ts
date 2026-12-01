import type { Actor } from "./jobs";

/**
 * A design's shape (AFK-845): its owner, the manifest a session publishes,
 * and the versions and share links afk keeps of it, in the model (AFK-8887)
 * so the store's designs read it without reaching above themselves.
 * `designs.ts` holds the limits and the lint.
 */

/** A design has exactly one owner, as a document does. */
export type DesignOwner =
  | { productId: string }
  | { clientId: string }
  | { todoId: string }
  /** A session's own: a draft, or its plan (AFK-1315). */
  | { sessionId: string; plan?: boolean };

export type BoardFrame = "desk" | "phone" | "page";

export interface Board {
  /** The board's HTML file, relative to the folder. */
  file: string;
  title: string;
  frame: BoardFrame;
  /** Its width in CSS pixels. */
  w: number;
  /** Its real height, so a viewer sizes its frame from the manifest alone. */
  h: number;
}

export interface DesignNote {
  /** The board it is about; absent for a note on the whole design. */
  board?: string;
  text: string;
}

/** `design.json`. */
export interface Manifest {
  title: string;
  boards: Board[];
  notes: DesignNote[];
}

/** A design as a list or a page names it: no manifest, no bytes. */
export interface DesignMeta {
  id: string;
  title: string;
  productId: string | null;
  clientId: string | null;
  todoId: string | null;
  sessionId: string | null;
  /** A session-owned design its session made its plan (AFK-1315); false everywhere else. */
  plan: boolean;
  /** Its newest version. */
  latest: number;
  /** The session that first published it; null where a person did. */
  creatorSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DesignFileRef {
  path: string;
  hash: string;
  mediaType: string;
  size: number;
}

/** One version as published: what changed, by whom, and what it holds. */
export interface DesignVersion {
  designId: string;
  version: number;
  manifest: Manifest;
  note: string;
  /** The session that published it; null where a person did. */
  sessionId: string | null;
  createdAt: string;
  files: DesignFileRef[];
}

export type DesignVersionMeta = Omit<DesignVersion, "manifest" | "files" | "designId">;

/** A share link: a stored random token, so revoking it takes effect at once. */
export interface DesignShare {
  id: string;
  token: string;
  designId: string;
  version: number;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  /** The person who made it, and their name then (AFK-1036); null on a share from before. */
  createdBy: Actor | null;
  /** The person who revoked it (AFK-1036). */
  revokedBy: Actor | null;
}
