export type { DesignCard } from "./domain/todos";

/**
 * A `design:` link (AFK-846): `design:<id>` for the latest version,
 * `design:<id>@<n>` pinning version n, and a `#<board file>` suffix naming
 * the board whose still a card shows. Written in prose as a `doc:` or an
 * `asset:` link is, and read the same way on both sides — the markdown card
 * and `read_design` — so it lives here, with no node import.
 */
export interface DesignLink {
  id: string;
  version?: number;
  board?: string;
}

const LINK = /^design:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:@(\d+))?(?:#(.+))?$/i;

/** The link's parts, or null where it is not a design: link. */
export function parseDesignLink(href: string | null | undefined): DesignLink | null {
  const m = href ? LINK.exec(href.trim()) : null;
  if (!m) return null;
  const version = m[2] ? Number(m[2]) : undefined;
  let board: string | undefined;
  try {
    board = m[3] ? decodeURIComponent(m[3]) : undefined;
  } catch {
    board = m[3];
  }
  return { id: m[1].toLowerCase(), ...(version && version > 0 ? { version } : {}), ...(board ? { board } : {}) };
}

/**
 * A design's page on the board, at a version where one is named, and at a
 * board where one is named: the page gives each board's section the board's
 * file as its id, so `#<file>` opens the page there (AFK-11927).
 */
export function designPagePath(id: string, version?: number, board?: string): string {
  return `/designs/${encodeURIComponent(id)}${version ? `?v=${version}` : ""}${board ? boardFragment(board) : ""}`;
}

/** `#<board file>`, each segment encoded, which a browser decodes back to the section's id. */
export function boardFragment(file: string): string {
  return `#${file.split("/").map(encodeURIComponent).join("/")}`;
}

/** Where one board's still is served on the board. */
export function stillPath(id: string, version: number, board: string): string {
  return `/api/designs/${encodeURIComponent(id)}/stills/${version}/${board.split("/").map(encodeURIComponent).join("/")}`;
}

