import { createHash } from "node:crypto";
import type { Code, Nodes } from "mdast";
import { diagramAlt, diagramFile, markdownTree } from "./connections/confluence-markdown";
import type { ReviewDiagram, ReviewHow } from "./domain/artefact-reviews";
import { redactText, type Rules } from "./redaction";
import { isPng, MAX_DIAGRAM_BYTES, MAX_DIAGRAMS, PRINT_LINK_MS } from "./review-send";

/**
 * Sending an artefact's version for review (AFK-14486), held to the
 * Security standard's *Routes* (an artefact's review link, AFK-14473): what
 * the send carries, and each check it passes before anything is written.
 */

const DAY_MS = 24 * 60 * 60_000;

/** A mermaid fence of a version, as the dialog draws it and the server matches its PNG. */
export interface ReviewFence {
  /** The SHA-256 of the fence's source, as `diagramFile` names its attachment. */
  hash: string;
  source: string;
  alt: string;
}

/** The hash a fence's PNG is filed under: `diagramFile`'s name without `.png`. */
export const fenceHash = (source: string): string => diagramFile(source).replace(/\.png$/, "");

/**
 * Each distinct mermaid fence of a markdown body, in the order the converter
 * meets them, with the alt it gives the first (`diagramAlt`). This is the
 * one place the hashes are taken: the dialog draws what this gives it and
 * sends each PNG under the hash it was given.
 */
export function reviewFences(markdown: string): ReviewFence[] {
  const out = new Map<string, ReviewFence>();
  let n = 0;
  const take = ({ value: source }: Code) => {
    n += 1;
    const hash = fenceHash(source);
    if (!out.has(hash)) out.set(hash, { hash, source, alt: diagramAlt(source, n) });
  };
  const walk = (node: Nodes): void => {
    if (node.type === "code" && node.lang === "mermaid") return take(node);
    if ("children" in node) node.children.forEach((c) => walk(c as Nodes));
  };
  walk(markdownTree(markdown));
  return [...out.values()];
}

/** Each term a sent diagram is held to, in order, and the words it is refused in. */
const DIAGRAM_TERMS: { fails: (d: ReviewDiagram, wanted: Set<string>, seen: Set<string>) => boolean; words: (d: ReviewDiagram) => string }[] = [
  { fails: (d, _w, seen) => seen.has(d.hash), words: (d) => `the diagram ${d.hash.slice(0, 12)} was sent twice` },
  { fails: (d, wanted) => !wanted.has(d.hash), words: (d) => `the diagram ${d.hash.slice(0, 12)} is none of this version's` },
  { fails: (d) => d.bytes.length > MAX_DIAGRAM_BYTES, words: (d) => `the diagram ${d.hash.slice(0, 12)} is ${d.bytes.length} bytes, past the ${MAX_DIAGRAM_BYTES} afk keeps` },
  { fails: (d) => !isPng(d.bytes), words: (d) => `the diagram ${d.hash.slice(0, 12)} isn't a PNG` },
];

/**
 * Why a set of diagrams doesn't match a version, or null where it does: one
 * PNG for each distinct fence, by hash, none missing, extra or twice, each a
 * PNG by its signature and at most 2 MiB, and at most 50 to a version.
 * Anything else refuses the whole set.
 */
export function diagramsRefusal(fences: ReviewFence[], sent: ReviewDiagram[]): string | null {
  if (fences.length > MAX_DIAGRAMS) return `this version holds ${fences.length} diagrams, past the ${MAX_DIAGRAMS} afk keeps for one version`;
  const wanted = new Set(fences.map((f) => f.hash));
  const seen = new Set<string>();
  for (const d of sent) {
    const failed = DIAGRAM_TERMS.find((t) => t.fails(d, wanted, seen));
    if (failed) return failed.words(d);
    seen.add(d.hash);
  }
  const missing = fences.find((f) => !seen.has(f.hash));
  return missing ? `this version's diagram ${missing.alt} wasn't sent` : null;
}

/** The parts of a version the scans read, each as the file gitleaks reads it. */
export const SCANNED = { head: "head.txt", body: "body.md" } as const;

/** A version's title and description, and its body, as files: the title is the head's line 1, its description line 2. */
export function scannedFiles(version: { title: string; description: string; content: string }): { path: string; text: string }[] {
  return [
    { path: SCANNED.head, text: `${version.title}\n${version.description}\n` },
    { path: SCANNED.body, text: version.content },
  ];
}

/** Where a finding sits, in the words a person reads: the title, the description, or a line of the body. Never the value. */
export function placeWords(path: string, line: number | null): string {
  const file = path.replace(/^\.?\//, "");
  if (file === SCANNED.head) return line === 1 ? "the title" : "the description";
  return line === null ? "the body" : `line ${line} of the body`;
}

/** The places afk's redaction rules find a secret in a version, each named and never quoted. */
export function redactedPlaces(files: { path: string; text: string }[], rules: Rules): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (redactText(f.text, rules).count === 0) continue;
    const lines = f.text.split("\n").flatMap((line, i) => (redactText(line, rules).count > 0 ? [placeWords(f.path, i + 1)] : []));
    // A secret across lines, such as a private key's block, is named by its file alone.
    out.push(...(lines.length > 0 ? lines : [f.path === SCANNED.head ? "the title or the description" : placeWords(f.path, null)]));
  }
  return out;
}

/** The text a scan's verdict is kept under: the version's own words, so another version or an edit scans afresh. */
export function scanKey(documentId: string, version: number, files: { path: string; text: string }[]): string {
  return createHash("sha256").update(JSON.stringify([documentId, version, files])).digest("hex");
}

/** How long a link lasts from its making: a print's an hour, a link's `days`. */
export function lastsMs(how: ReviewHow, days: number): number {
  return how === "print" ? PRINT_LINK_MS : days * DAY_MS;
}
