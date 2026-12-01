import { createHash } from "node:crypto";
import path from "node:path";
import type { BoardFrame, Board, DesignNote, Manifest } from "./domain/designs";
export type { DesignOwner, BoardFrame, Board, DesignNote, Manifest, DesignMeta, DesignFileRef, DesignVersion, DesignVersionMeta, DesignShare } from "./domain/designs";

/**
 * A design hosted by afk (AFK-845, epic AFK-844): a folder a session draws —
 * a manifest, one self-contained HTML file per board, a shared stylesheet and
 * whatever images and fonts they use — stored, versioned and served from an
 * origin of afk's own (`design-origin.ts`, ADR "Designs are hosted by afk on
 * an origin of their own").
 *
 * This module is what both sides agree on: the limits a publish is held to,
 * and the lint it reports back; the manifest's shape is the model's
 * (`domain/designs.ts`, AFK-8887). It reads nothing and
 * writes nothing.
 */

/** The limits a publish is held to (the plan's *Limits*). */
export const DESIGN_LIMITS = {
  fileBytes: 2 * 1024 * 1024,
  versionBytes: 16 * 1024 * 1024,
  boards: 64,
  /** A board's sides, in CSS pixels: past this nothing renders it usefully. */
  side: 20_000,
} as const;

/** The manifest's own name in the folder. */
export const MANIFEST_FILE = "design.json";

/** Every type a design may hold, by extension. Anything else is refused. */
export const DESIGN_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

export function designTypeOf(file: string): string | null {
  return DESIGN_TYPES[path.extname(file).toLowerCase()] ?? null;
}

export function isHtml(file: string): boolean {
  return /\.html$/i.test(file);
}

/**
 * What a version's PDF downloads as (AFK-973): the design's title and its
 * version, in the plain ASCII a `filename=` carries safely.
 */
export function pdfFileName(title: string, version: number): string {
  const plain = title
    .normalize("NFKD")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  return `${plain || "design"} v${version}.pdf`;
}

/** The content address of a file. */
export function hashOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * A path inside a design, as the manifest and the origin name it: forward
 * slashes, no leading slash, no `.` or `..` segments, nothing hidden. Null
 * where it is not one, which is how the origin refuses a path that would
 * climb out of a version.
 */
export function cleanPath(raw: string): string | null {
  const p = raw.replace(/\\/g, "/");
  if (p.startsWith("/") || p.length === 0 || p.length > 300) return null;
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === ".." || s.startsWith("."))) return null;
  return parts.join("/");
}

const FRAMES: BoardFrame[] = ["desk", "phone", "page"];

/**
 * Read `design.json` into a manifest, or say exactly what is wrong with it.
 * The file list is the folder's, so a board naming a file the folder lacks
 * is caught here rather than when someone opens it.
 */
export function parseManifest(text: string, files: Set<string>): { manifest: Manifest } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { error: `${MANIFEST_FILE} is not JSON: ${(e as Error).message}` };
  }
  if (!raw || typeof raw !== "object") return { error: `${MANIFEST_FILE} must be an object` };
  const m = raw as Record<string, unknown>;
  const title = typeof m.title === "string" ? m.title.trim() : "";
  if (!title) return { error: `${MANIFEST_FILE} needs a title` };
  if (title.length > 200) return { error: `${MANIFEST_FILE}'s title is longer than 200 characters` };
  if (!Array.isArray(m.boards) || m.boards.length === 0) {
    return { error: `${MANIFEST_FILE} needs boards: [{file, title, frame: desk|phone|page, w, h}, …] in reading order` };
  }
  if (m.boards.length > DESIGN_LIMITS.boards) {
    return { error: `${m.boards.length} boards — a design holds at most ${DESIGN_LIMITS.boards}` };
  }
  const boards: Board[] = [];
  const seen = new Set<string>();
  for (const [i, b] of (m.boards as unknown[]).entries()) {
    const o = (b ?? {}) as Record<string, unknown>;
    const file = typeof o.file === "string" ? cleanPath(o.file) : null;
    const where = `board ${i + 1}`;
    if (!file || !isHtml(file)) return { error: `${where}: file must be a relative path to an .html file in the folder` };
    if (seen.has(file)) return { error: `${where}: ${file} is named twice` };
    seen.add(file);
    if (!files.has(file)) return { error: `${where}: ${file} is named in ${MANIFEST_FILE} but the folder has no such file` };
    const frame = o.frame as BoardFrame;
    if (!FRAMES.includes(frame)) return { error: `${where} (${file}): frame must be desk, phone or page` };
    const w = Number(o.w);
    const h = Number(o.h);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > DESIGN_LIMITS.side || h > DESIGN_LIMITS.side) {
      return { error: `${where} (${file}): w and h must be whole numbers of CSS pixels, 1 to ${DESIGN_LIMITS.side}` };
    }
    const boardTitle = typeof o.title === "string" && o.title.trim() ? o.title.trim().slice(0, 200) : file;
    boards.push({ file, title: boardTitle, frame, w, h });
  }
  const notes: DesignNote[] = [];
  if (m.notes !== undefined) {
    if (!Array.isArray(m.notes)) return { error: `${MANIFEST_FILE}'s notes must be a list of {board?, text}` };
    for (const [i, n] of (m.notes as unknown[]).entries()) {
      const o = (n ?? {}) as Record<string, unknown>;
      const text = typeof o.text === "string" ? o.text.trim() : "";
      if (!text) return { error: `note ${i + 1} has no text` };
      if (o.board !== undefined && o.board !== null) {
        const board = typeof o.board === "string" ? cleanPath(o.board) : null;
        if (!board || !seen.has(board)) return { error: `note ${i + 1} names board ${String(o.board)}, which is not one of the manifest's boards` };
        notes.push({ board, text });
      } else {
        notes.push({ text });
      }
    }
  }
  return { manifest: { title, boards, notes } };
}

/**
 * What a file makes the browser fetch: `src`, each `srcset` candidate, a
 * `<link>`'s `href`, CSS `url()` and `@import`. Never an `<a href>`, which a
 * mockup draws as an in-app link and nothing loads (AFK-846).
 */
export function fetchedRefs(text: string): string[] {
  const out: string[] = [];
  const clean = (ref: string) => ref.trim().replace(/[#?].*$/, "");
  for (const m of text.matchAll(/\bsrc\s*=\s*["']([^"']+)["']/gi)) out.push(clean(m[1]));
  for (const m of text.matchAll(/\bsrcset\s*=\s*["']([^"']+)["']/gi)) {
    for (const candidate of m[1].split(",")) out.push(clean(candidate.trim().split(/\s+/)[0] ?? ""));
  }
  for (const m of text.matchAll(/<link\b[^>]*>/gi)) {
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(m[0]);
    if (href) out.push(clean(href[1]));
  }
  for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) out.push(clean(m[1]));
  for (const m of text.matchAll(/@import\s+["']([^"']+)["']/gi)) out.push(clean(m[1]));
  return out.filter(Boolean);
}

/**
 * The lint on publish: what the sandbox and the CSP will refuse, reported
 * back to the session and never refusing anything. A static read of each
 * text file; the one rendered check the plan names (a board whose height
 * differs from its manifest `h`) is the stills' (`design-stills.ts`).
 */
export function lintDesign(manifest: Manifest, files: Map<string, Buffer>): string[] {
  const out: string[] = [];
  const names = new Set(files.keys());
  for (const [file, bytes] of files) {
    if (!/\.(html|css|js|svg)$/i.test(file)) continue;
    const text = bytes.toString("utf8");
    const hosts = new Set<string>();
    for (const m of text.matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) {
      const host = m[1].toLowerCase();
      if (host === "fonts.googleapis.com" || host === "fonts.gstatic.com" || host === "www.w3.org") continue;
      hosts.add(host);
    }
    if (hosts.size > 0) {
      out.push(`${file}: names ${[...hosts].slice(0, 5).join(", ")} — the only network a design has is Google Fonts, so nothing loads from ${hosts.size > 1 ? "these" : "it"}.`);
    }
    if (/<iframe\b/i.test(text)) out.push(`${file}: has an <iframe> — a design's frames may not nest (frame-src 'none'), so it renders blank.`);
    if (/RTCPeerConnection/.test(text)) out.push(`${file}: uses RTCPeerConnection — a design has no network; draw the state instead.`);
    const refused: [RegExp, string][] = [
      [/\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/, "storage (localStorage, sessionStorage, indexedDB) throws in the sandbox"],
      [/\bfetch\s*\(|XMLHttpRequest|\bsendBeacon\b|\bWebSocket\b|\bEventSource\b/, "fetch and every other request are refused (connect-src 'none')"],
      [/<form\b/i, "a form never submits (form-action 'none')"],
      [/\bwindow\.open\s*\(/, "window.open returns null in the sandbox"],
    ];
    for (const [re, why] of refused) if (re.test(text)) out.push(`${file}: ${why}.`);
    const holes = [...new Set([...text.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((m) => m[1]))];
    if (holes.length > 0) out.push(`${file}: unfilled {{holes}}: ${holes.slice(0, 5).join(", ")} — they show as written.`);
    if (/\.(html|css)$/i.test(file)) {
      const missing = new Set<string>();
      for (const ref of fetchedRefs(text)) {
        if (/^(?:[a-z]+:|\/\/|#|\/fonts\/)/i.test(ref)) continue;
        const resolved = cleanPath(path.posix.normalize(path.posix.join(path.posix.dirname(file), ref)));
        if (resolved && !names.has(resolved)) missing.add(ref);
      }
      if (missing.size > 0) out.push(`${file}: names ${[...missing].slice(0, 5).join(", ")}, which the folder lacks.`);
    }
  }
  for (const b of manifest.boards) {
    if (!names.has(b.file)) out.push(`${b.file}: named in ${MANIFEST_FILE} but the folder lacks it.`);
  }
  return out;
}
