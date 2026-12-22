export type { AttachmentRef } from "./domain/session-events";
/**
 * What a file dropped on a composer becomes.
 *
 * The classifier and the three block shapes below are the VSCode extension's,
 * read out of `webview/index.js` rather than remembered — its `kK1`/`SX0`
 * pair, its media-type lists, and its 125-entry extension set, verbatim. The
 * *VSCode chat parity* document holds the rest of the reading; this module is
 * the part of it that had to become code.
 *
 * Isomorphic on purpose: the composer classifies before it uploads (so an
 * unsupported file never leaves the browser) and the manager classifies again
 * before it builds blocks (so a hand-rolled POST cannot get past it). One
 * module means those two can never drift apart.
 */

/** Image media types the API takes as an `image` block. */
const IMAGE_MEDIA_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

/** `application/*` types that are really text. */
const TEXT_APPLICATION_TYPES = [
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-javascript",
  "application/x-typescript",
  "application/x-yaml",
  "application/yaml",
  "application/x-sh",
  "application/x-shellscript",
  "application/sql",
  "application/graphql",
  "application/toml",
  "application/x-toml",
];

/**
 * Extensions that mean text when the media type doesn't say so — which is
 * most of the time, because a browser reports `""` for anything it has no
 * table entry for, and that is exactly the set a developer drags in.
 */
const TEXT_EXTENSIONS = new Set([
  "json", "yaml", "yml", "toml", "ini", "cfg", "conf", "config", "env",
  "properties", "js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts", "py",
  "pyw", "rb", "go", "rs", "java", "kt", "kts", "scala", "c", "h", "cpp",
  "hpp", "cc", "cxx", "cs", "fs", "fsx", "swift", "php", "pl", "pm", "lua",
  "r", "jl", "ex", "exs", "erl", "hrl", "clj", "cljs", "cljc", "elm", "hs",
  "ml", "mli", "v", "sv", "vhd", "vhdl", "asm", "s", "html", "htm", "xhtml",
  "xml", "svg", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "psd1", "bat", "cmd", "csv",
  "tsv", "sql", "graphql", "gql", "prisma", "md", "mdx", "markdown", "rst",
  "txt", "text", "rtf", "tex", "latex", "org", "adoc", "asciidoc",
  "makefile", "cmake", "gradle", "dockerfile", "containerfile",
  "vagrantfile", "rakefile", "gemfile", "podfile", "fastfile", "brewfile",
  "procfile", "lock", "sum", "log", "diff", "patch", "gitignore",
  "gitattributes", "editorconfig", "prettierrc", "eslintrc", "babelrc",
  "npmrc", "nvmrc", "yarnrc",
]);

/**
 * Word, Excel and PowerPoint files (AFK-14763), which the hub reads as text
 * at send, since the model takes no block for them: by extension, or by the
 * media type a browser reports. Their older binary formats and OpenDocument
 * stay refused.
 */
const OFFICE_EXTENSIONS = new Set(["docx", "xlsx", "pptx"]);
const OFFICE_MEDIA_TYPES = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
];

/**
 * The largest Word, Excel or PowerPoint file the hub reads at send, refused
 * in the composer before upload and again on the server: the asset store's
 * cap too, which `assets.ts` takes from here (`MAX_ASSET_BYTES`).
 */
export const OFFICE_MAX_BYTES = 32 * 1024 * 1024;

/** Extensionless filenames that mean text. */
const TEXT_BASENAMES = new Set([
  "license", "readme", "changelog", "authors", "contributors", "copying",
]);

export type AttachmentKind = "image" | "pdf" | "office" | "text" | "unsupported";

/** A file on its way in: bytes as base64, as the browser read them. */
export interface AttachmentUpload {
  name: string;
  mediaType: string;
  /** base64, without the `data:` prefix */
  data: string;
  /**
   * A Word, Excel or PowerPoint file's text, as the hub read it at send
   * (`readOfficeUploads`), cut and closed as the model reads it. Never taken
   * from a request's body: only the read sets it.
   */
  text?: string;
}

function isTextFile(mediaType: string, name: string): boolean {
  if (mediaType.startsWith("text/")) return true;
  if (TEXT_APPLICATION_TYPES.includes(mediaType)) return true;
  const ext = name.split(".").pop()?.toLowerCase();
  if (ext && TEXT_EXTENSIONS.has(ext)) return true;
  const lower = name.toLowerCase();
  return TEXT_EXTENSIONS.has(lower) || TEXT_BASENAMES.has(lower);
}

function isOfficeFile(mediaType: string, name: string): boolean {
  if (OFFICE_MEDIA_TYPES.includes(mediaType)) return true;
  const ext = /\.([^.]+)$/.exec(name.trim())?.[1].toLowerCase();
  return !!ext && OFFICE_EXTENSIONS.has(ext);
}

/** Which block shape a file becomes, or that it becomes nothing. */
export function classifyAttachment(mediaType: string, name: string): AttachmentKind {
  const type = mediaType.toLowerCase();
  if (IMAGE_MEDIA_TYPES.includes(type)) return "image";
  if (type === "application/pdf") return "pdf";
  if (isOfficeFile(type, name)) return "office";
  if (isTextFile(type, name)) return "text";
  return "unsupported";
}

export function isSupportedAttachment(mediaType: string, name: string): boolean {
  return classifyAttachment(mediaType, name) !== "unsupported";
}

/**
 * What the composer and `add_asset` say about files they turned away: the
 * extension's sentence, its list grown by the Office files afk reads, and
 * without its clause about a path in the prompt, which neither a todo body
 * nor a document has (AFK-14763). One string for both, with one owner.
 */
export function unsupportedTypesMessage(names: string[]): string {
  const plural = names.length > 1 ? "s" : "";
  return (
    `Unsupported file type${plural}: ${names.join(", ")}. ` +
    "Supported types: images (PNG, JPG, GIF, WebP), text files, PDFs, and Word, Excel and PowerPoint files (DOCX, XLSX, PPTX)."
  );
}

/**
 * Why the hub won't read this Office file for its size, or null where it
 * will: `deck.pptx is 40.1 MB, more than the 32 MB afk reads.`, in the words
 * a wiki file past its cap gets (`sizeWords`), a part of a MB rounded up so
 * it never reads as the cap. Worded here rather than taken from `sizeWords`,
 * since the Mac agent's suite reads this module and `limits.ts` is outside
 * its paths: a change to either sentence changes both.
 */
export function officeSizeRefusal(name: string, size: number): string | null {
  if (size <= OFFICE_MAX_BYTES) return null;
  const mb = Math.ceil((size / 2 ** 20) * 10) / 10;
  return `${name} is ${mb.toLocaleString("en-GB", { maximumFractionDigits: 1 })} MB, more than the ${OFFICE_MAX_BYTES / 2 ** 20} MB afk reads.`;
}

/* ---------- content blocks ---------- */

/** An Anthropic Messages API content block, as far as this module cares. */
export type AttachmentBlock =
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | {
      type: "document";
      source:
        | { type: "base64"; media_type: "application/pdf"; data: string }
        | { type: "text"; media_type: "text/plain"; data: string };
      title: string;
    };

/**
 * base64 → the string it encodes. `atob` gives one byte per code unit; the
 * bytes are UTF-8, so they still have to go through a decoder — `atob` alone
 * mangles anything outside Latin-1, which for a dropped source file means
 * every non-ASCII character in it.
 */
function decodeUtf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * The blocks one upload becomes — none, if it is unsupported.
 *
 * A text file goes as a `document` with a text source rather than as prose in
 * the message: it keeps its filename as the block's title, and it keeps the
 * model from mistaking a pasted config for something the human wrote. A Word,
 * Excel or PowerPoint file goes the same way, as the text read at send.
 */
export function attachmentBlock(upload: AttachmentUpload): AttachmentBlock | null {
  const mediaType = upload.mediaType.toLowerCase();
  switch (classifyAttachment(mediaType, upload.name)) {
    case "image":
      return {
        type: "image",
        source: { type: "base64", media_type: mediaType, data: upload.data },
      };
    case "pdf":
      return {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: upload.data },
        title: upload.name,
      };
    case "text":
      return {
        type: "document",
        source: { type: "text", media_type: "text/plain", data: decodeUtf8(upload.data) },
        title: upload.name,
      };
    case "office":
      return officeBlock(upload);
    case "unsupported":
      return null;
  }
}

/**
 * A Word, Excel or PowerPoint file's block: the text the route that took it
 * read at send. One with no text was never read, and is refused rather than
 * sent without it.
 */
function officeBlock(upload: AttachmentUpload): AttachmentBlock {
  if (upload.text === undefined) throw new Error(`afk couldn't read ${upload.name}: it reached the session unread.`);
  return { type: "document", source: { type: "text", media_type: "text/plain", data: upload.text }, title: upload.name };
}

/**
 * Read the `attachments` field off a request body. Anything malformed is a
 * `null` — the route answers 400 rather than storing half a message — but an
 * *unsupported* file is not malformed, and is dropped here the way the
 * composer would have dropped it before posting. Only the name, type and
 * bytes are taken: an Office file's `text` is the hub's own read.
 */
export function parseAttachments(value: unknown): AttachmentUpload[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const out: AttachmentUpload[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { name, mediaType, data } = item as Record<string, unknown>;
    if (typeof name !== "string" || !name) return null;
    if (typeof mediaType !== "string") return null;
    if (typeof data !== "string") return null;
    if (isSupportedAttachment(mediaType, name)) out.push({ name, mediaType, data });
  }
  return out;
}
