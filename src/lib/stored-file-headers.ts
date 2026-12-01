/**
 * The headers every response serving stored bytes on the board's origin
 * carries (AFK-843). Whatever a file was uploaded as, it must never run as
 * script here: script on this origin has the whole API.
 *
 * - `nosniff` everywhere, so a file is only ever the type it is labelled.
 * - Inline only for an allowlist of passive types (images, PDF, plain text,
 *   video); everything else — HTML, SVG, XML, JavaScript, anything unknown —
 *   is handed over as a download.
 * - A sandboxing CSP everywhere but PDF, so whatever is opened directly runs
 *   on an opaque origin with no network. A PDF is spared it because Chrome's
 *   viewer refuses a sandboxed document, and its viewer runs off this origin
 *   anyway. It names `frame-ancestors 'none'` as the board's own does
 *   (AFK-1154), since the route's CSP stands in for the board's.
 *
 * An `<img>` ignores all three, so an image drawn in a page is unchanged.
 *
 * Every such answer also carries `STORED_FILE_HEADER`, which route timings
 * read as the answer finishes, to time it to its headers rather than its
 * last byte (AFK-7575).
 */
const INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
  "video/mp4",
]);

/**
 * The mark on an answer serving a stored file (AFK-7575): route timings time
 * it to the moment its headers go, since what follows is the file's
 * transfer, as fast as the door and the person's own link take it.
 */
export const STORED_FILE_HEADER = "x-afk-stored-file";

export const STORED_FILE_CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'";

function baseType(mediaType: string): string {
  return mediaType.split(";")[0].trim().toLowerCase();
}

/** Whether a file of this type may be shown inline rather than handed over. */
export function servesInline(mediaType: string): boolean {
  return INLINE_TYPES.has(baseType(mediaType));
}

/**
 * `content-type`, `content-disposition`, `x-content-type-options`,
 * `STORED_FILE_HEADER` and, but for a PDF, `content-security-policy` for one
 * stored file. `name` is omitted
 * where the response has none to give; `download` asks for an attachment
 * whatever the type.
 */
export function storedFileHeaders(file: { mediaType: string; name?: string; download?: boolean }): Record<string, string> {
  const contentType = file.mediaType || "application/octet-stream";
  const inline = !file.download && servesInline(contentType);
  const filename = file.name === undefined ? "" : `; filename="${file.name.replace(/["\\\r\n]/g, "")}"`;
  return {
    "content-type": contentType,
    "content-disposition": `${inline ? "inline" : "attachment"}${filename}`,
    "x-content-type-options": "nosniff",
    [STORED_FILE_HEADER]: "1",
    ...(baseType(contentType) === "application/pdf" ? {} : { "content-security-policy": STORED_FILE_CSP }),
  };
}
