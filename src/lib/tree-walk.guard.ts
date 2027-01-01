import { readFileSync } from "node:fs";
import ts from "typescript";

/**
 * One walk of the tree for the guards that read every file's syntax
 * (AFK-12880), which `tree-guards.test.ts` runs in one module context. Each
 * guard names the files it examines and reads each as it did alone; a file
 * any of them names is read and parsed once, with its parent nodes and the
 * script kind its extension gives, handed to each guard that named it, and
 * dropped, so the walk never holds the trees.
 *
 * Run alone, a guard's walk reads only its own files, as it always did.
 */

export interface TreeReader {
  /** Every file the guard examines, by absolute path, in its own order. */
  files: () => string[];
  /** One file the guard examines: its text, and its tree, parsed on the first ask. */
  read: (file: string, text: string, source: () => ts.SourceFile) => void;
}

// Each guard file adds its reader as it loads, before the walk's hook or any case runs.
const walk: { readers: TreeReader[]; walked: boolean; failed?: unknown } = { readers: [], walked: false };

/** Add a guard's reader to the walk. */
export function onTree(reader: TreeReader): void {
  if (walk.walked) throw new Error("tree-walk: a guard joined after the walk ran, so its files were never read");
  walk.readers.push(reader);
}

/**
 * Walk the tree for every guard that joined, once a run. The first call
 * reads: `tree-guards.test.ts` makes it in a `beforeAll`, where a read that
 * throws fails the file and vitest runs none of its cases. Every later call,
 * such as each guard's own in its case, returns at once, or throws what
 * stopped the walk, so no guard passes on a part of its files.
 */
export function walkTree(): void {
  if (walk.walked) {
    if (walk.failed !== undefined) throw walk.failed;
    return;
  }
  walk.walked = true;
  try {
    readAll();
  } catch (e) {
    walk.failed = e;
    throw e;
  }
}

function readAll(): void {
  for (const [file, readers] of wanted()) {
    const text = readFileSync(file, "utf8");
    let source: ts.SourceFile | undefined;
    const parsed = () => (source ??= ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
    for (const reader of readers) reader.read(file, text, parsed);
  }
}

/** Each file any guard examines, with the guards that examine it, in the order the guards named them. */
function wanted(): Map<string, Set<TreeReader>> {
  const files = new Map<string, Set<TreeReader>>();
  for (const reader of walk.readers) {
    for (const file of reader.files()) files.set(file, (files.get(file) ?? new Set()).add(reader));
  }
  return files;
}
