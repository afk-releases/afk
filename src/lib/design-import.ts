import path from "node:path";
import { MANIFEST_FILE, type Board, type DesignNote, type Manifest } from "./designs.ts";

/**
 * A Claude Design canvas brought into afk's shape (AFK-849, epic AFK-844):
 * the folder a session saves with the Artifact tool's `read` — the canvas's
 * `project/canvas.json` and one `project/<name>.dc.html` per artboard — turned
 * into a design folder `publish_design` stores like any other.
 *
 * Each artboard becomes a standalone page by AFK-57's transform, as AFK-827's
 * `import-dc.mjs` proved it: the `<helmet>` moves into `<head>`, `<x-dc>` is
 * unwrapped, the runtime and the logic script are dropped, and `{{holes}}` are
 * filled from the `data-props` defaults. The canvas's stickies become notes.
 *
 * An uploaded image or font is a `/_blob/<id>` URL on claude.ai, which afk's
 * server cannot reach: the session saves each one beside `project/` as
 * `_blob/<id>.<ext>`, and it is stored as `assets/<id>.<ext>`. What could
 * not be brought over — a hole with no default, a blob the folder lacks, a
 * construct only Claude Design's runtime expands — is named, never refused.
 *
 * It reads nothing and writes nothing: files in, files out.
 */

/** The canvas's index, where a folder holding one is a canvas. */
export const CANVAS_INDEX = "project/canvas.json";

/** A phone board is at most this wide; anything wider is a desk. */
const PHONE_MAX_W = 430;

export function isCanvasFolder(files: Map<string, Buffer>): boolean {
  return files.has(CANVAS_INDEX);
}

export interface CanvasImport {
  /** The design folder: `design.json`, one `.html` per artboard, support files and assets. */
  files: Map<string, Buffer>;
  boards: number;
  notes: number;
  /** What was not brought over, one line each. */
  unresolved: string[];
}

interface CanvasBoard {
  w?: number;
  h?: number;
  title?: string;
}

interface CanvasNote {
  text?: string;
  kind?: string;
}

/** `data-props` is single-quoted JSON in an attribute, so its quotes may be entities. */
function propsOf(html: string): Record<string, { default?: unknown }> {
  const raw = /data-props='([^']*)'/.exec(html)?.[1];
  if (!raw) return {};
  const text = raw.replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** A `{{a.b}}` hole's value: the prop's default, then a dotted lookup into it. */
function holeValue(props: Record<string, { default?: unknown }>, key: string): string | undefined {
  const [head, ...rest] = key.split(".");
  let v: unknown = props[head]?.default;
  for (const k of rest) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  if (v === undefined || v === null || typeof v === "object") return undefined;
  return String(v);
}

/** Constructs only Claude Design's runtime expands: left as written, and named. */
const RUNTIME_ONLY = ["sc-for", "sc-if", "dc-import", "x-import"];

/**
 * Turn one artboard's `.dc.html` into a standalone page, naming the holes it
 * could not fill.
 */
export function convertArtboard(html: string, file: string, unresolved: string[]): string {
  const props = propsOf(html);
  const helmet = /<helmet>([\s\S]*?)<\/helmet>/.exec(html)?.[1] ?? "";
  let out = html
    .replace(/<script\s+src=["']\.\/support\.js["']\s*><\/script>\s*/g, "")
    .replace(/<helmet>[\s\S]*?<\/helmet>/, "")
    .replace(/<\/?x-dc>/g, "")
    .replace(/<script\b[^>]*type=["']text\/x-dc["'][\s\S]*?<\/script>\s*/g, "");
  out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, `${helmet}</head>`) : `${helmet}${out}`;
  out = out.replace(/\{\{\s*([\w.$]+)\s*\}\}/g, (hole, key: string) => {
    const value = holeValue(props, key);
    if (value === undefined) {
      unresolved.push(`${file}: ${hole} has no default, so it is left empty`);
      return "";
    }
    return value;
  });
  const runtime = RUNTIME_ONLY.filter((tag) => new RegExp(`<${tag}\\b`, "i").test(out));
  if (runtime.length > 0) {
    unresolved.push(`${file}: uses <${runtime.join(">, <")}>, which only Claude Design's runtime expands, so it shows as written`);
  }
  return out;
}

/**
 * Convert a canvas folder's files (paths relative to the folder) into a
 * design folder's. Files outside `project/` and `_blob/` are not the
 * canvas's, and are left out.
 */
export function convertCanvas(files: Map<string, Buffer>): CanvasImport {
  const indexBytes = files.get(CANVAS_INDEX);
  if (!indexBytes) throw new Error(`no ${CANVAS_INDEX} — a canvas folder is what the Artifact tool's read saves`);
  let canvas: {
    title?: string;
    boards?: Record<string, CanvasBoard>;
    order?: string[];
    notes?: Record<string, CanvasNote>;
    artboards?: (CanvasBoard & { file?: string })[];
    annotations?: CanvasNote[];
  };
  try {
    canvas = JSON.parse(indexBytes.toString("utf8"));
  } catch (e) {
    throw new Error(`${CANVAS_INDEX} is not JSON: ${(e as Error).message}`);
  }
  // An older canvas lists `artboards` in order and its stickies as `annotations`.
  const older = Array.isArray(canvas.artboards) ? canvas.artboards.filter((b) => typeof b.file === "string") : [];
  const entries: Record<string, CanvasBoard> = canvas.boards ?? Object.fromEntries(older.map((b) => [b.file!, b]));
  const order = [...(canvas.order ?? older.map((b) => b.file!)), ...Object.keys(entries)].filter(
    (f, i, all) => all.indexOf(f) === i && entries[f],
  );
  if (order.length === 0) throw new Error(`${CANVAS_INDEX} names no artboards`);

  const out = new Map<string, Buffer>();
  const unresolved: string[] = [];
  const blobs = new Map<string, string>();
  for (const name of files.keys()) {
    const m = /^_blob\/([A-Za-z0-9_-]+)(\.[A-Za-z0-9]+)?$/.exec(name);
    if (m) blobs.set(m[1], name);
  }
  const usedBlobs = new Set<string>();
  const missingBlobs = new Set<string>();
  // Board and support files land at their path under project/, so relative links between them still hold.
  const relinkBlobs = (text: string, file: string): string => {
    const depth = file.split("/").length - 1;
    const up = "../".repeat(depth);
    return text.replace(/(?:https:\/\/[a-z0-9.-]+)?\/_blob\/([A-Za-z0-9_-]+)/g, (ref, id: string) => {
      const have = blobs.get(id);
      if (!have) {
        missingBlobs.add(id);
        return ref;
      }
      usedBlobs.add(id);
      return `${up}assets/${path.posix.basename(have)}`;
    });
  };

  const boards: Board[] = [];
  for (const key of order) {
    const source = `project/${key}`;
    const bytes = files.get(source);
    if (!bytes) {
      unresolved.push(`${key}: named in ${CANVAS_INDEX} but the folder lacks ${source}, so it is left out`);
      continue;
    }
    const file = key.replace(/\.dc\.html$/i, ".html");
    const html = relinkBlobs(convertArtboard(bytes.toString("utf8"), file, unresolved), file);
    out.set(file, Buffer.from(html));
    const b = entries[key];
    const w = Math.max(1, Math.round(Number(b.w) || 1280));
    const h = Math.max(1, Math.round(Number(b.h) || 800));
    const title = (typeof b.title === "string" && b.title.trim()) || key.replace(/\.dc\.html$/i, "");
    boards.push({ file, title, frame: w <= PHONE_MAX_W ? "phone" : "desk", w, h });
  }
  if (boards.length === 0) throw new Error(`none of the artboards ${CANVAS_INDEX} names is in the folder`);

  // Support files an artboard links by a relative path sit under project/ beside it.
  for (const [name, bytes] of files) {
    if (!name.startsWith("project/") || name === CANVAS_INDEX || /\.dc\.html$/i.test(name)) continue;
    const rel = name.slice("project/".length);
    if (rel === MANIFEST_FILE) continue;
    out.set(rel, /\.(css|html|svg|js)$/i.test(rel) ? Buffer.from(relinkBlobs(bytes.toString("utf8"), rel)) : bytes);
  }
  for (const id of usedBlobs) {
    const name = blobs.get(id)!;
    out.set(`assets/${path.posix.basename(name)}`, files.get(name)!);
  }
  for (const id of missingBlobs) {
    unresolved.push(`/_blob/${id}: the folder has no _blob/${id}.<ext> — save it with the Artifact tool's read (its asset id is ${id})`);
  }

  const notes: DesignNote[] = [...Object.values(canvas.notes ?? {}), ...(canvas.annotations ?? [])]
    .filter((n) => !n.kind && typeof n.text === "string" && n.text.trim())
    .map((n) => ({ text: n.text!.trim() }));
  const manifest: Manifest = { title: (canvas.title ?? "").trim() || "Imported canvas", boards, notes };
  out.set(MANIFEST_FILE, Buffer.from(JSON.stringify(manifest, null, 2)));
  return { files: out, boards: boards.length, notes: notes.length, unresolved };
}
