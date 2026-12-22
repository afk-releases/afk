import { storageNodes, storagePlain, type StorageNode } from "../connections/confluence-storage.ts";
import { AttachmentRefused, Zip, budget, inflateCapped, memoryWords, type Budget } from "./zip.ts";

/**
 * A wiki attachment read as text (AFK-10338), in the worker `read.ts`
 * starts: a draw.io diagram's shape labels and connections, a Word file's
 * paragraphs and tables, an Excel file's rows, a PowerPoint file's slides and
 * notes (AFK-14763), and a text file as it is. A
 * PDF is read by `pdf.ts` (AFK-10339), which the worker calls itself.
 * XML is read with the storage format's tokenizer (AFK-10318), which expands
 * no entity a document declares: XML declaring a DTD or an entity is refused
 * before it is read. Inflating, of a zip's parts as of a compressed diagram,
 * stops at the caps in `zip.ts`.
 *
 * Imported by the worker under Node's type stripping, so every relative
 * import names its file's extension.
 */

export type AttachmentKind = "drawio" | "docx" | "xlsx" | "pptx" | "text" | "pdf";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const DRAWIO = "application/vnd.jgraph.mxfile";
const PDF = "application/pdf";
const TEXT_EXTENSIONS = new Set(["txt", "csv", "md", "json", "yaml", "yml", "log", "vtt", "srt"]);
const TEXT_TYPES = new Set(["text/plain", "text/csv", "text/markdown", "text/x-markdown", "application/json", "application/yaml", "application/x-yaml", "text/yaml", "text/x-yaml"]);

/** The most rows of one sheet afk reads. */
export const SHEET_ROWS = 1_000;
function extensionOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name.trim());
  return m ? m[1].toLowerCase() : "";
}

function typeOf(mediaType: string): string {
  return mediaType.split(";")[0].trim().toLowerCase();
}

/** Each kind by its extensions and media types, in the order a file that names two is read as the first. */
const KINDS: readonly { kind: AttachmentKind; extensions: ReadonlySet<string>; types: ReadonlySet<string> }[] = [
  { kind: "drawio", extensions: new Set(["drawio"]), types: new Set([DRAWIO]) },
  { kind: "docx", extensions: new Set(["docx"]), types: new Set([DOCX]) },
  { kind: "xlsx", extensions: new Set(["xlsx"]), types: new Set([XLSX]) },
  { kind: "pptx", extensions: new Set(["pptx"]), types: new Set([PPTX]) },
  { kind: "pdf", extensions: new Set(["pdf"]), types: new Set([PDF]) },
  { kind: "text", extensions: TEXT_EXTENSIONS, types: TEXT_TYPES },
];

/** How afk reads a file by its name and media type, or null where it reads it as none of them. */
export function kindOf(name: string, mediaType: string): AttachmentKind | null {
  if (/\.drawio\.xml$/i.test(name.trim())) return "drawio";
  const ext = extensionOf(name);
  const type = typeOf(mediaType);
  return KINDS.find((k) => k.extensions.has(ext) || k.types.has(type))?.kind ?? null;
}

/** The refusal of a type afk doesn't read: `photo.png is a PNG file, which afk can't read as text.` */
export function typeWords(name: string, mediaType: string): string {
  const ext = extensionOf(name);
  const type = typeOf(mediaType);
  const what = ext ? `a ${ext.toUpperCase()} file` : type ? `a file of type ${type}` : "a file of no type afk knows";
  return `${name} is ${what}, which afk can't read as text.`;
}

/** XML with a DTD or an entity declaration is refused before it is read: the tokenizer would expand none, but afk reads none either. */
function xmlOf(text: string, file: string): StorageNode[] {
  if (/<!(DOCTYPE|ENTITY)/i.test(text)) throw new AttachmentRefused(`afk stopped reading ${file}: it declares a DTD or an entity, which afk doesn't read.`);
  return storageNodes(text);
}

type Element = Extract<StorageNode, { kind: "element" }>;

const isEl = (n: StorageNode, name?: string): n is Element => n.kind === "element" && (!name || n.name === name);

/** Every element named `name` under `nodes`, in document order. */
function all(nodes: StorageNode[], name: string, out: Element[] = []): Element[] {
  for (const n of nodes) {
    if (!isEl(n)) continue;
    if (n.name === name) out.push(n);
    all(n.children, name, out);
  }
  return out;
}

const first = (nodes: StorageNode[], name: string): Element | undefined => all(nodes, name)[0];

/** The text of every `t` (or `w:t`) under a node, as Word and Excel keep a run's words. */
function runText(nodes: StorageNode[], t: string): string {
  let out = "";
  for (const n of nodes) {
    if (n.kind !== "element") continue;
    if (n.name === t) out += n.children.map((c) => (c.kind === "element" ? "" : c.text)).join("");
    else if (n.name === "w:tab") out += "\t";
    else if (n.name === "w:br" || n.name === "w:cr") out += "\n";
    // Deleted text in a tracked change, a field's code and Excel's phonetic run are no part of what reads.
    else if (n.name === "w:deltext" || n.name === "w:instrtext" || n.name === "rph") continue;
    else out += runText(n.children, t);
  }
  return out;
}

// --- draw.io

interface Cell {
  id: string;
  label: string;
  vertex: boolean;
  edge: boolean;
  source: string;
  target: string;
  parent: string;
}

/** A diagram page's model: inline, or compressed as base64 of raw deflate of the URL-encoded XML. */
function modelOf(diagram: Element, file: string, left: Budget): Element | undefined {
  const inline = first(diagram.children, "mxgraphmodel");
  if (inline) return inline;
  const packed = diagram.children.map((c) => (c.kind === "element" ? "" : c.text)).join("").trim();
  if (!packed) return undefined;
  const inflated = inflateCapped(Buffer.from(packed, "base64"), file, left).toString("utf8");
  let xml: string;
  try {
    xml = decodeURIComponent(inflated);
  } catch {
    throw new AttachmentRefused(`afk couldn't read ${file}: a page of it is compressed in a way draw.io doesn't write.`);
  }
  return first(xmlOf(xml, file), "mxgraphmodel");
}

function cellsOf(model: Element): Cell[] {
  const cells: Cell[] = [];
  const walk = (nodes: StorageNode[]) => {
    for (const n of nodes) {
      if (!isEl(n)) continue;
      if (n.name === "object" || n.name === "userobject") {
        // A shape with properties: its id and label on the wrapper, its geometry and links on the cell inside.
        const inner = n.children.find((c): c is Element => isEl(c, "mxcell"));
        const a = inner?.attrs ?? {};
        cells.push({ id: n.attrs.id ?? "", label: n.attrs.label ?? "", vertex: a.vertex === "1", edge: a.edge === "1", source: a.source ?? "", target: a.target ?? "", parent: a.parent ?? "" });
        continue;
      }
      if (n.name === "mxcell") {
        const a = n.attrs;
        cells.push({ id: a.id ?? "", label: a.value ?? "", vertex: a.vertex === "1", edge: a.edge === "1", source: a.source ?? "", target: a.target ?? "", parent: a.parent ?? "" });
        continue;
      }
      walk(n.children);
    }
  };
  walk(model.children);
  return cells;
}

/** A label as text: draw.io keeps an HTML label as markup. */
const labelText = (label: string) => (label ? storagePlain(label) : "");

function pageText(name: string, model: Element | undefined): string {
  const cells = model ? cellsOf(model) : [];
  const byId = new Map(cells.map((c) => [c.id, c]));
  const edges = cells.filter((c) => c.edge);
  const edgeIds = new Set(edges.map((e) => e.id));
  // A label on a connection is a cell of its own whose parent is the connection.
  const edgeLabels = new Map<string, string[]>();
  for (const c of cells) {
    if (!edgeIds.has(c.parent) || c.edge) continue;
    const text = labelText(c.label);
    if (text) edgeLabels.set(c.parent, [...(edgeLabels.get(c.parent) ?? []), text]);
  }
  const shapes = cells.filter((c) => c.vertex && !edgeIds.has(c.parent)).map((c) => labelText(c.label)).filter(Boolean);
  const named = (id: string) => labelText(byId.get(id)?.label ?? "") || (id ? `shape ${id}` : "nothing");
  const lines = [`## ${name}`];
  if (shapes.length) lines.push("", "Shapes:", ...shapes.map((s) => `- ${s}`));
  if (edges.length) {
    lines.push("", "Connections:");
    for (const e of edges) {
      const label = [labelText(e.label), ...(edgeLabels.get(e.id) ?? [])].filter(Boolean).join(" ");
      lines.push(`- ${named(e.source)} -> ${named(e.target)}${label ? ` (${label})` : ""}`);
    }
  }
  if (!shapes.length && !edges.length) lines.push("", "(nothing drawn)");
  return lines.join("\n");
}

export function drawioText(bytes: Uint8Array, file: string, left: Budget = budget()): string {
  const nodes = xmlOf(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8"), file);
  const diagrams = all(nodes, "diagram");
  if (diagrams.length === 0) {
    const models = all(nodes, "mxgraphmodel");
    if (models.length === 0) throw new AttachmentRefused(`afk couldn't read ${file}: it isn't a draw.io diagram.`);
    return models.map((m, i) => pageText(`Page ${i + 1}`, m)).join("\n\n");
  }
  return diagrams.map((d, i) => pageText(d.attrs.name || `Page ${i + 1}`, modelOf(d, file, left))).join("\n\n");
}

// --- Office

/** The first bytes of an OLE compound file, which is how Office saves a file locked with a password. */
const OLE_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** A Word, Excel or PowerPoint file's zip, refused in the words a locked PDF gets where it is an OLE compound file instead. */
function officeZip(bytes: Uint8Array, file: string): Zip {
  if (OLE_HEADER.every((b, i) => bytes[i] === b)) throw new AttachmentRefused(`afk couldn't read ${file}: it is locked with a password.`);
  return new Zip(bytes, file, budget());
}

// --- Word

function docxBlocks(nodes: StorageNode[], out: string[]): void {
  for (const n of nodes) {
    if (!isEl(n)) continue;
    if (n.name === "w:p") out.push(runText(n.children, "w:t"));
    else if (n.name === "w:tbl") {
      out.push("");
      for (const row of n.children.filter((c): c is Element => isEl(c, "w:tr"))) {
        const cells = row.children.filter((c): c is Element => isEl(c, "w:tc")).map((tc) => {
          const inner: string[] = [];
          docxBlocks(tc.children, inner);
          return inner.map((s) => s.trim()).filter(Boolean).join(" ");
        });
        out.push(`| ${cells.join(" | ")} |`);
      }
      out.push("");
    } else docxBlocks(n.children, out);
  }
}

export function docxText(bytes: Uint8Array, file: string): string {
  const zip = officeZip(bytes, file);
  const doc = zip.text("word/document.xml");
  if (doc === null) throw new AttachmentRefused(`afk couldn't read ${file}: it isn't a Word document.`);
  const out: string[] = [];
  docxBlocks(xmlOf(doc, file), out);
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// --- Excel

/** A cell reference's column, from 0: `C7` is 2. */
function columnOf(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? "";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** A sheet's XML cut after its first `SHEET_ROWS` rows, so a long sheet is never parsed whole, and how many rows it has. */
function firstRows(xml: string): { xml: string; rows: number } {
  const ends = /<\/row>|<row\b[^>]*\/>/g;
  let cut = -1;
  let seen = 0;
  for (let m; (m = ends.exec(xml)); ) {
    if (++seen === SHEET_ROWS) cut = m.index + m[0].length;
  }
  return { xml: cut < 0 ? xml : `${xml.slice(0, cut)}</sheetdata>`, rows: seen };
}

export function xlsxText(bytes: Uint8Array, file: string): string {
  const zip = officeZip(bytes, file);
  const book = zip.text("xl/workbook.xml");
  if (book === null) throw new AttachmentRefused(`afk couldn't read ${file}: it isn't an Excel workbook.`);
  const rels = new Map(all(xmlOf(zip.text("xl/_rels/workbook.xml.rels") ?? "", file), "relationship").map((r) => [r.attrs.id, r.attrs.target ?? ""]));
  const shared = zip.text("xl/sharedStrings.xml");
  const strings = shared === null ? [] : all(xmlOf(shared, file), "si").map((si) => runText(si.children, "t"));
  const out: string[] = [];
  for (const sheet of all(xmlOf(book, file), "sheet")) {
    const target = rels.get(sheet.attrs["r:id"]) ?? "";
    const part = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
    const xml = target ? zip.text(part) : null;
    out.push(`## ${sheet.attrs.name ?? part}`, "");
    if (xml === null) {
      out.push("(afk found no rows for this sheet)", "");
      continue;
    }
    const { xml: head, rows } = firstRows(xml);
    for (const row of all(xmlOf(head, file), "row")) {
      const cells: string[] = [];
      for (const c of row.children.filter((x): x is Element => isEl(x, "c"))) {
        const at = c.attrs.r ? columnOf(c.attrs.r) : cells.length;
        const v = first(c.children, "v");
        const raw = v ? runText([v], "v") || v.children.map((x) => (x.kind === "element" ? "" : x.text)).join("") : "";
        const value = c.attrs.t === "s" ? (strings[Number(raw)] ?? "") : c.attrs.t === "inlinestr" || c.attrs.t === "inlineStr" ? runText(c.children, "t") : c.attrs.t === "b" ? (raw === "1" ? "TRUE" : "FALSE") : raw;
        while (cells.length < at) cells.push("");
        cells[at] = value.replace(/\s*\n\s*/g, " ");
      }
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      if (cells.length) out.push(cells.join(" | "));
    }
    if (rows > SHEET_ROWS) out.push(`(afk read the first ${SHEET_ROWS.toLocaleString("en-GB")} of this sheet's ${rows.toLocaleString("en-GB")} rows)`);
    out.push("");
  }
  return out.join("\n").trim();
}

// --- PowerPoint

/** A part's path in the zip, from the folder of the part that names it and the target it names. */
function partAt(folder: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = folder.split("/").filter(Boolean);
  for (const step of target.split("/")) {
    if (step === "..") parts.pop();
    else if (step && step !== ".") parts.push(step);
  }
  return parts.join("/");
}

/** A part's relationships, by id, each with its type and target. */
function relsOf(zip: Zip, rels: string, file: string): Map<string, { type: string; target: string }> {
  return new Map(all(xmlOf(zip.text(rels) ?? "", file), "relationship").map((r) => [r.attrs.id, { type: r.attrs.type ?? "", target: r.attrs.target ?? "" }]));
}

/** A paragraph's words, as PowerPoint keeps them in `a:t` runs, with a line break where it has one. */
function slideParagraph(p: Element): string {
  let out = "";
  const walk = (nodes: StorageNode[]) => {
    for (const n of nodes) {
      if (!isEl(n)) continue;
      if (n.name === "a:t") out += n.children.map((c) => (c.kind === "element" ? "" : c.text)).join("");
      else if (n.name === "a:br") out += "\n";
      else walk(n.children);
    }
  };
  walk(p.children);
  return out;
}

/** The lines of a slide's shapes, in order: each paragraph, and each table's rows as Word's are. */
function slideLines(nodes: StorageNode[], out: string[]): void {
  for (const n of nodes) {
    if (!isEl(n)) continue;
    if (n.name === "a:p") out.push(slideParagraph(n));
    else if (n.name === "a:tbl") {
      for (const row of all(n.children, "a:tr")) {
        const cells = row.children.filter((c): c is Element => isEl(c, "a:tc")).map((tc) => all(tc.children, "a:p").map(slideParagraph).map((s) => s.trim()).filter(Boolean).join(" "));
        out.push(`| ${cells.join(" | ")} |`);
      }
    } else slideLines(n.children, out);
  }
}

const tidy = (lines: string[]) => lines.map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();

/** A notes slide's own words: its body placeholder, never the slide image or number beside it. */
function notesText(nodes: StorageNode[]): string {
  const out: string[] = [];
  for (const sp of all(nodes, "p:sp")) {
    if (all(sp.children, "p:ph").some((ph) => ph.attrs.type === "body")) slideLines(sp.children, out);
  }
  return tidy(out);
}

export function pptxText(bytes: Uint8Array, file: string): string {
  const zip = officeZip(bytes, file);
  const deck = zip.text("ppt/presentation.xml");
  if (deck === null) throw new AttachmentRefused(`afk couldn't read ${file}: it isn't a PowerPoint presentation.`);
  const rels = relsOf(zip, "ppt/_rels/presentation.xml.rels", file);
  const slides = all(xmlOf(deck, file), "p:sldid").map((s) => rels.get(s.attrs["r:id"])?.target ?? "").filter(Boolean).map((t) => partAt("ppt", t));
  const out: string[] = [];
  slides.forEach((part, i) => {
    const xml = zip.text(part);
    const lines: string[] = [];
    if (xml !== null) slideLines(xmlOf(xml, file), lines);
    out.push(`## Slide ${i + 1}`, "", tidy(lines) || "(no text on this slide)", "");
    const folder = part.slice(0, part.lastIndexOf("/"));
    const notes = [...relsOf(zip, `${folder}/_rels/${part.slice(folder.length + 1)}.rels`, file).values()].find((r) => r.type.endsWith("/notesSlide"));
    const notesXml = notes ? zip.text(partAt(folder, notes.target)) : null;
    const said = notesXml === null ? "" : notesText(xmlOf(notesXml, file));
    if (said) out.push("Notes:", "", said, "");
  });
  return out.join("\n").trim();
}

// --- text

export function plainText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "");
}

/**
 * A file as text by its kind, whole. The worker hands back only the slice a
 * call asks for, so the text is bounded by the worker's heap
 * (`WORKER_HEAP_MB` in `read.ts`) and needs no cap of its own: a file whose
 * text outgrows it ends in the memory words, never cut without a word.
 */
export function attachmentText(kind: Exclude<AttachmentKind, "pdf">, bytes: Uint8Array, file: string): string {
  const read = { drawio: drawioText, docx: docxText, xlsx: xlsxText, pptx: pptxText, text: plainText }[kind];
  return read(bytes, file);
}

export { AttachmentRefused, memoryWords };
