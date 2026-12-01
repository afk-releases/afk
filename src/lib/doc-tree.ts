import type { DocMeta } from "./domain/documents";

/**
 * One folder of a Docs tree (AFK-1975): each part of a document's folder path
 * is a folder of its own, nested under the part before it, rather than one
 * flat group per whole path. The root is the folder with an empty path.
 */
export interface DocFolder {
  /** Its own part of the path: `lifecycle`, never `architecture/sessions/lifecycle`. */
  name: string;
  /** The whole path, which keys the tree's open set. */
  path: string;
  /** Every document beneath it, at any depth. */
  count: number;
  /** Subfolders, by name. They come before the documents at every level. */
  folders: DocFolder[];
  /** Its own documents, by title. */
  docs: DocMeta[];
}

/** By name, case-insensitive, as the store sorts (`lower(folder), lower(title)`). */
function byName(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/** A folder path's parts: `a/b/c` is `a`, `b` and `c`. Stray slashes make no folder. */
function partsOf(folder: string): string[] {
  return folder.split("/").filter((part) => part !== "");
}

/**
 * The paths of every folder above a document in `folder`, outermost first:
 * `a/b/c` is `a`, `a/b` and `a/b/c`. What the tree opens to show it.
 */
export function folderPaths(folder: string): string[] {
  const parts = partsOf(folder);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** Nest documents by their folder paths, under a root with an empty path. */
export function docTree(docs: DocMeta[]): DocFolder {
  const root: DocFolder = { name: "", path: "", count: 0, folders: [], docs: [] };
  const byPath = new Map<string, DocFolder>([["", root]]);
  for (const doc of docs) {
    let at = root;
    at.count++;
    for (const path of folderPaths(doc.folder)) {
      let next = byPath.get(path);
      if (!next) {
        next = { name: path.slice(path.lastIndexOf("/") + 1), path, count: 0, folders: [], docs: [] };
        byPath.set(path, next);
        at.folders.push(next);
      }
      next.count++;
      at = next;
    }
    at.docs.push(doc);
  }
  for (const folder of byPath.values()) {
    folder.folders.sort((a, b) => byName(a.name, b.name));
    folder.docs.sort((a, b) => byName(a.title, b.title));
  }
  return root;
}
