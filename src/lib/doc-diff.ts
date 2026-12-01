/**
 * A document version's diff as a page draws it (AFK-1974): the line diff
 * `doc_history` gives sessions (`diffText`), cut into hunks under the
 * heading each starts beneath, with the unchanged stretches between folded
 * and kept, so the page can unfold them, and the changed words of a line
 * that was rewritten marked on both sides. Lines are the markdown source as
 * written, never rendered: the diff is of the text a session wrote.
 */

import { lineRuns } from "./doc-delta";
import type { DiffLine, DiffPart } from "./domain/documents";

export type { DiffLine, DiffPart };

/** Unchanged lines kept either side of a change before the rest is folded. */
const CONTEXT = 1;

/** The most characters a fold keeps to unfold: past it the fold is only counted, and Read this version shows the text. */
export const FOLD_KEEP = 8_000;

/** The most characters of lines a diff sends, past which it is cut with a note, as `doc_history` cuts its own. */
export const DIFF_SHOWN = 60_000;

/** A markdown heading's level and words, where the line is one. */
function headingOf(line: string): { level: number; text: string } | null {
  const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
  return m ? { level: m[1].length, text: m[2] } : null;
}

/** Where words part: a stretch is widened out to these, so a mark never cuts a word. */
const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);

/**
 * The stretch two lines differ in, widened to whole words: [start, endA) in
 * `a` and [start, endB) in `b`. None where the lines share nothing at either
 * end, since then the whole line is the change and the row says so already.
 */
export function changedStretch(a: string, b: string): { a: [number, number]; b: [number, number] } | null {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  // Back to the start of the word the change begins in, and on to the end of the one it ends in.
  while (p > 0 && isWordChar(a[p - 1]) && (isWordChar(a[p]) || isWordChar(b[p]))) p--;
  while (s > 0 && isWordChar(a[a.length - s]) && (isWordChar(a[a.length - s - 1]) || isWordChar(b[b.length - s - 1]))) s--;
  if (p === 0 && s === 0) return null;
  return { a: [p, a.length - s], b: [p, b.length - s] };
}

const bare = (l: string) => (l.endsWith("\n") ? l.slice(0, -1) : l);

/**
 * The parts of the diff from `a` to `b`, in order, and whether it was cut at
 * `DIFF_SHOWN`. Nothing where the texts are the same. A fold keeps its lines
 * only up to `FOLD_KEEP` characters, so a small edit to a long document
 * sends the change and not the document. Each hunk's heading is the headings its first change sits
 * beneath in `b`, the last two joined with ` · `, below a document's own
 * title (`#`).
 */
export function diffParts(a: string, b: string): { parts: DiffPart[]; cut: boolean } {
  const runs = lineRuns(a, b);
  if (!runs.some((r) => r.kind === "change")) return { parts: [], cut: false };
  const parts: DiffPart[] = [];
  const stack: { level: number; text: string }[] = [];
  let hunk: Extract<DiffPart, { kind: "hunk" }> | null = null;
  const heading = () => {
    const words = stack.filter((h) => h.level > 1).map((h) => h.text);
    return words.length > 0 ? words.slice(-2).join(" · ") : null;
  };
  // A hunk is headed by where its first change sits, read once that change is reached.
  let headed = false;
  const push = (line: DiffLine) => {
    if (!hunk) {
      hunk = { kind: "hunk", heading: null, lines: [] };
      parts.push(hunk);
      headed = false;
    }
    if (!headed && line.kind !== "same") {
      hunk.heading = heading();
      headed = true;
    }
    hunk.lines.push(line);
  };
  // A line of `b` read in order: it moves the heading stack for what follows.
  const passB = (line: string) => {
    const h = headingOf(line);
    if (!h) return;
    while (stack.length > 0 && stack[stack.length - 1].level >= h.level) stack.pop();
    stack.push(h);
  };
  runs.forEach((run, i) => {
    if (run.kind === "change") {
      const removed = run.removed.map(bare);
      const added = run.added.map(bare);
      const paired = Math.min(removed.length, added.length);
      const marks = Array.from({ length: paired }, (_, j) => changedStretch(removed[j], added[j]));
      removed.forEach((text, j) => push({ kind: "del", text, ...(marks[j] ? { mark: marks[j]!.a } : {}) }));
      added.forEach((text, j) => {
        push({ kind: "add", text, ...(marks[j] ? { mark: marks[j]!.b } : {}) });
        passB(text);
      });
      return;
    }
    const lines = run.lines.map(bare);
    const head = i === 0 ? 0 : CONTEXT;
    const tail = i === runs.length - 1 ? 0 : CONTEXT;
    if (lines.length <= head + tail + 1) {
      for (const l of lines) {
        push({ kind: "same", text: l });
        passB(l);
      }
      return;
    }
    for (const l of lines.slice(0, head)) {
      push({ kind: "same", text: l });
      passB(l);
    }
    const folded = lines.slice(head, lines.length - tail);
    const chars = folded.reduce((n, l) => n + l.length, 0);
    parts.push(chars <= FOLD_KEEP ? { kind: "fold", count: folded.length, lines: folded } : { kind: "fold", count: folded.length });
    for (const l of folded) passB(l);
    hunk = null;
    for (const l of lines.slice(lines.length - tail)) {
      push({ kind: "same", text: l });
      passB(l);
    }
  });
  return cutAt(parts, DIFF_SHOWN);
}

/** The parts up to `cap` characters of lines, a hunk cut inside where it runs past. */
function cutAt(parts: DiffPart[], cap: number): { parts: DiffPart[]; cut: boolean } {
  const out: DiffPart[] = [];
  let left = cap;
  for (const part of parts) {
    if (part.kind === "fold") {
      const size = (part.lines ?? []).reduce((n, l) => n + l.length, 0);
      if (size > left) {
        out.push({ kind: "fold", count: part.count });
        continue;
      }
      left -= size;
      out.push(part);
      continue;
    }
    const lines: DiffLine[] = [];
    for (const line of part.lines) {
      if (line.text.length > left) {
        if (lines.length > 0) out.push({ ...part, lines });
        return { parts: out, cut: true };
      }
      left -= line.text.length;
      lines.push(line);
    }
    out.push(part);
  }
  return { parts: out, cut: false };
}
