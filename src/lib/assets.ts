/**
 * A file that lives in the store beside the prose pointing at it.
 *
 * This module is the part both sides share: the reference's spelling, the row
 * shape, and the two refusals a file can meet on the way in. It is isomorphic
 * on purpose, exactly as `attachments.ts` is — the browser turns a file away
 * before uploading it, and the server turns the same file away again at the
 * ingest chokepoint, and one module is what stops those two drifting apart.
 *
 * Nothing Node-only may enter here. The resize lives in `asset-ingest.ts`,
 * which is the server's alone.
 */

import { classifyAttachment, OFFICE_MAX_BYTES, unsupportedTypesMessage } from "./attachments";
export type { AssetRef, AssetOwner } from "./store/assets";

/**
 * The scheme a stored file is named by, following `doc:` — the one afk
 * already uses for an in-app thing addressed by an id. `Markdown`'s
 * `urlTransform` lets it through and its `img`/`a` renderers resolve it.
 *
 * Deliberately not a raw `/api/assets/<id>`: `doc:` exists because afk
 * decided against hand-editable URLs in prose, and an `asset:` reference
 * hands a session the id to pass straight to `read_asset`.
 */
export const ASSET_URL_PREFIX = "asset:";

/**
 * The byte cap, and images are exempt from it.
 *
 * 32 MB is the Messages API's own PDF limit, so the cap refuses only what a
 * session could not read anyway. An image needs no cap because it is
 * downscaled on the way in (ADR 0009) — a 20 MB retina PNG is the case this
 * feature exists for, and it comes out the other side small.
 */
export const MAX_ASSET_BYTES = OFFICE_MAX_BYTES;

/** Bytes as a person reads them: `41.2 MB`, `18.4 KB`, `840 bytes`. */
export function readableSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} bytes`;
}

/**
 * Why this file cannot be stored, or null if it can.
 *
 * The unsupported sentence is the composer's own, one string for both
 * (AFK-14763). A Word, Excel or PowerPoint file is stored as it is, under the
 * same cap as a PDF, and `read_asset` reads its text.
 */
export function assetRefusal(
  mediaType: string,
  name: string,
  size: number,
): string | null {
  const kind = classifyAttachment(mediaType, name);
  if (kind === "unsupported") return unsupportedTypesMessage([name]);
  if (kind !== "image" && size > MAX_ASSET_BYTES) {
    return `${name} is ${readableSize(size)} — files must be under ${MAX_ASSET_BYTES / (1024 * 1024)} MB.`;
  }
  return null;
}

/**
 * The markdown that points at a stored file — composed in one place so the
 * browser's paste and a session's `add_asset` can never spell it two ways.
 *
 * `!` and square brackets both matter: the bang is the ordinary image syntax
 * and the brackets have to survive being written into a body, so a name
 * carrying either is stripped rather than escaped. The alt text is never
 * blank — it is what a screen reader reads and what the broken state names.
 */
export function assetReference(id: string, name: string): string {
  return `![${assetAltText(name)}](${ASSET_URL_PREFIX}${id})`;
}

/** A file's name as alt text: brackets gone, and never empty. */
export function assetAltText(name: string | null | undefined): string {
  const cleaned = (name ?? "").replace(/[[\]]/g, "").trim();
  return cleaned || "Pasted image";
}

/** The id inside `asset:<id>`, or null for any other href. */
export function assetIdFrom(href: string | null | undefined): string | null {
  if (!href?.startsWith(ASSET_URL_PREFIX)) return null;
  const id = href.slice(ASSET_URL_PREFIX.length).trim();
  return id || null;
}

/** Where the bytes are served, and where the metadata that decides how. */
export function assetHref(id: string, download = false): string {
  return `/api/assets/${encodeURIComponent(id)}${download ? "?download" : ""}`;
}

export function assetMetaHref(id: string): string {
  return `/api/assets/${encodeURIComponent(id)}/meta`;
}

/**
 * A media type from a filename, since the disk does not carry one.
 *
 * Only the image and PDF types need naming: `classifyAttachment` reads text
 * off the extension by design, and a browser reports `""` for most of what a
 * developer drags in anyway, so an unknown extension falls through to exactly
 * the classification the composer would have given it.
 */
export function mediaTypeOf(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    default:
      return "";
  }
}
