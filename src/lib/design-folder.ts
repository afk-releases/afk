import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { convertCanvas, isCanvasFolder, type CanvasImport } from "./design-import.ts";
import { cleanPath, DESIGN_LIMITS, designTypeOf, MANIFEST_FILE, parseManifest } from "./designs.ts";

/**
 * Read a design folder from disk: every file under it, hidden ones skipped,
 * each held to the types and the limits. The manifest is read and checked
 * against the folder here, so a board naming a missing file is refused.
 *
 * A Claude Design canvas folder — `project/canvas.json` and its `.dc.html`
 * artboards, as the Artifact tool's `read` saves them — is converted to a
 * design folder first (`design-import.ts`), and `imported` says what was
 * brought over and what was not.
 */
export async function readDesignFolder(dir: string) {
  if (!path.isAbsolute(dir)) throw new Error(`${dir} is not an absolute path — this tool reads the folder from disk`);
  const info = await stat(/*turbopackIgnore: true*/ dir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`cannot read ${dir} — no such folder`);
  let files = new Map<string, Buffer>();
  const unclean: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(path.join(/*turbopackIgnore: true*/ dir, rel), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const clean = cleanPath(relPath);
      if (!clean) {
        unclean.push(relPath);
        continue;
      }
      const bytes = await readFile(path.join(/*turbopackIgnore: true*/ dir, relPath));
      if (bytes.length > DESIGN_LIMITS.fileBytes) {
        throw new Error(`${relPath} is ${(bytes.length / 1024 / 1024).toFixed(1)} MB — a design's files are at most 2 MB each`);
      }
      files.set(clean, bytes);
    }
  };
  await walk("");
  let imported: Omit<CanvasImport, "files"> | null = null;
  if (isCanvasFolder(files)) {
    const canvas = convertCanvas(new Map([...files].filter(([p]) => p.startsWith("project/") || p.startsWith("_blob/"))));
    files = canvas.files;
    imported = { boards: canvas.boards, notes: canvas.notes, unresolved: canvas.unresolved };
  }
  const refused = [...unclean, ...[...files.keys()].filter((p) => !designTypeOf(p))];
  if (refused.length > 0) {
    throw new Error(
      `a design holds HTML, CSS, JavaScript, SVG, PNG, JPEG, WebP, WOFF2 and its ${MANIFEST_FILE} only — move these out of the folder: ${refused.slice(0, 10).join(", ")}`,
    );
  }
  const total = [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0);
  if (total > DESIGN_LIMITS.versionBytes) throw new Error("this folder holds more than 16 MB — a version is at most 16 MB");
  const manifestBytes = files.get(MANIFEST_FILE);
  if (!manifestBytes) {
    throw new Error(
      `${dir} has no ${MANIFEST_FILE} — the manifest names the title, the boards in reading order ({file, title, frame: desk|phone|page, w, h}) and the notes ({board?, text})`,
    );
  }
  const parsed = parseManifest(manifestBytes.toString("utf8"), new Set(files.keys()));
  if ("error" in parsed) throw new Error(parsed.error);
  return { manifest: parsed.manifest, files, total, imported };
}
