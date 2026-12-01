import { readFile } from "node:fs/promises";
import path from "node:path";
import type { GuardFinding } from "../public-guard";
import { fieldOf } from "./image-attestations";
import type { ImageRead } from "./image-read";
import { unescapePath } from "./tar-text";

/**
 * The release-image scan's findings put back on its images (AFK-12416):
 * `guardOfImages` in lander.ts runs the public guard and gitleaks over the
 * directory scripts/image-scan.mts read the images into, and here each
 * finding's path there is turned into the images and platforms holding it,
 * by the field or the path it was at, never by what matched.
 */

/** One thing an image carries that the guard refuses: the image, its platform, where, and what kind of thing, never the thing. */
export interface ImageFinding {
  image: string;
  platform: string;
  where: string;
  kind: string;
}

/** A finding in words, as Refused shows it: `<image> on <platform> carries <kind> at <where>`. */
export const imageFindingWords = (f: ImageFinding) => `${f.image} on ${f.platform} carries ${f.kind} at ${f.where}`;

/**
 * gitleaks' findings in what it printed, `--verbose` and redacted, as the
 * GITLEAKS command runs it: each block's `File:`, `Line:` and `RuleID:`.
 */
export function gitleaksFindings(output: string): GuardFinding[] {
  return [...output.matchAll(/^RuleID:\s*(\S+)\s*$[\s\S]*?^File:\s*(.+?)\s*$(?:\s*^Line:\s*(\d+))?/gm)].map((m) => ({ path: m[2], line: m[3] ? Number(m[3]) : null, kind: `a secret gitleaks finds (${m[1]})` }));
}

/** Each flattened file's lines, read once however many findings name it. */
type Lines = Map<string, Promise<string[]>>;

/** The images and platforms a finding's path in the scan's directory is in, and where in them. */
async function placesOf(read: ImageRead, dir: string, f: GuardFinding, lines: Lines): Promise<{ holders: { image: string; platform: string }[]; where: string } | null> {
  const parts = f.path.replace(/^\.?\//, "").split("/");
  if (parts[0] === "layers") {
    const layer = read.layers[parts[1]];
    if (!layer || parts.length < 3) return null;
    const line = f.line === null ? " (its path)" : `:${f.line}`;
    return { holders: layer.holders, where: `/${unescapePath(parts.slice(2).join("/"))}${line} in layer ${layer.digest.slice(0, 19)}` };
  }
  const p = read.platforms.find((x) => x.dir === parts.slice(0, 2).join("/"));
  if (!p || parts.length !== 3) return null;
  return { holders: [p], where: f.line === null ? `its ${parts[2]}` : `its ${parts[2]}'s ${await fieldAt(path.join(/*turbopackIgnore: true*/ dir, f.path), f.line, lines)}` };
}

/** The field a flattened file's line names, read from the file the scan wrote. */
async function fieldAt(file: string, line: number, lines: Lines): Promise<string> {
  if (!lines.has(file)) lines.set(file, readFile(/*turbopackIgnore: true*/ file, "utf8").then((t) => t.split("\n")));
  const text = (await lines.get(file)!)[line - 1] ?? "";
  return fieldOf(text) || `line ${line}`;
}

/**
 * Each finding of the guard and gitleaks over the scan's directory, put
 * back on each image and platform holding it, at the path the layer holds
 * (`unescapePath`). One the directory holds outside what the scan read,
 * such as main's `.gitleaks.toml` beside it, is no image's, and is left out.
 */
export async function imageFindings(read: ImageRead, dir: string, found: GuardFinding[]): Promise<ImageFinding[]> {
  const out = new Map<string, ImageFinding>();
  const lines: Lines = new Map();
  for (const f of found) {
    const at = await placesOf(read, dir, f, lines);
    for (const h of at?.holders ?? []) {
      const finding = { image: h.image, platform: h.platform, where: at!.where, kind: f.kind };
      out.set(imageFindingWords(finding), finding);
    }
  }
  return [...out.values()];
}
