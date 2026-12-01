import { readFile, stat } from "node:fs/promises";
import type Sharp from "sharp";
import path from "node:path";
import { classifyAttachment } from "./attachments";
import {
  assetReference,
  assetRefusal,
  mediaTypeOf,
  MAX_ASSET_BYTES,
  readableSize,
  type AssetOwner,
  type AssetRef,
} from "./assets";
import { addAsset } from "./store/bound/assets";
import { assertHostPath } from "./uploads";
import { log } from "./log";

/**
 * The one way bytes get into the asset store.
 *
 * Both ways in come through here — the browser's POST from a paste, a drop or
 * the picker, and a session's `add_asset` — doing the same four things in the
 * same order: classify, cap, downscale, store. A second implementation of any
 * of those is the drift `attachments.ts` was made isomorphic to prevent, and
 * the resize in particular has to be here and nowhere else: what is stored is
 * what a session is later handed (ADR 0009).
 *
 * Node-only, because `sharp` is. `assets.ts` beside it holds the half the
 * browser shares.
 */

/**
 * A file that will not be stored, for a reason worth showing someone. The
 * routes answer 400 with `message`, the tools throw it, and the browser draws
 * it on the destructive line under the editor — one sentence, three surfaces.
 */
export class AssetRefused extends Error {}

/**
 * The budget, which is the intersection of the two numbers the Messages API
 * publishes rather than either alone: it resizes anything past a 1568 px long
 * edge *or* ~1.15 megapixels, and a 3:2 screenshot at 1568×1045 clears the
 * first while failing the second. Taking both is what makes "what you see is
 * what the session sees" true rather than nearly true.
 */
export const MAX_LONG_EDGE = 1568;
export const MAX_PIXELS = 1_150_000;

/**
 * Past this the API refuses an image outright, so a result still over it is
 * re-encoded to WebP. Only a pathological source reaches this having already
 * been brought inside the pixel budget.
 */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * The most pixels sharp is let decode, against a decompression bomb: a few
 * hundred bytes of PNG can claim a canvas of gigapixels. 100 MP clears any
 * phone or camera picture with room to spare; sharp's own default is 268 MP.
 */
const MAX_INPUT_PIXELS = 100_000_000;

/**
 * sharp, loaded at the call so a file that never resizes never loads it
 * (AFK-2346).
 */
async function sharpOf(): Promise<typeof Sharp> {
  return (await import("sharp")).default;
}

/** sharp, held to the raster formats and to the pixel cap. */
async function decode(bytes: Buffer) {
  return (await sharpOf())(bytes, { animated: true, limitInputPixels: MAX_INPUT_PIXELS });
}

/**
 * Which of the four raster formats these bytes are, read off their magic
 * numbers, or null for anything else (AFK-1153). sharp detects a format from
 * the bytes whatever the name says, and hands an SVG to librsvg and a PDF or
 * HEIF to their own decoders, inside afk's server process. So nothing reaches
 * sharp until this has said it is one of the formats a session can be handed.
 */
export function rasterFormat(bytes: Buffer): "png" | "jpeg" | "gif" | "webp" | null {
  const at = (offset: number, ascii: string) =>
    bytes.length >= offset + ascii.length && bytes.toString("latin1", offset, offset + ascii.length) === ascii;
  if (at(0, "\x89PNG\r\n\x1a\n")) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "webp";
  return null;
}

/** What an image is stored as, after the budget has had its way. */
export interface ResizedImage {
  bytes: Buffer;
  mediaType: string;
  name: string;
}

/**
 * Bring one image inside the budget, or hand back exactly what arrived.
 *
 * It only ever shrinks. An image already inside the budget is stored
 * byte-identical — no re-encode, so a small PNG stays the PNG someone made —
 * and the one thing that overrides that is EXIF orientation, which has to be
 * baked in whatever the size: a session is handed the raw bytes and cannot be
 * relied on to rotate them, and a picture that arrives sideways is a picture
 * nobody can read.
 *
 * The format is preserved through the resize (sharp writes back what it read),
 * which is what keeps an animated GIF animated. `pageHeight` rather than
 * `height` is the frame's height for such a GIF — `height` is the whole strip,
 * and budgeting against it would shrink a three-frame animation to a third of
 * the size it should be.
 */
export async function resizeToBudget(
  bytes: Buffer,
  mediaType: string,
  name: string,
): Promise<ResizedImage> {
  const unchanged = { bytes, mediaType, name };
  // Not a raster image, so never decoded at all: an SVG named .png must not
  // reach librsvg (AFK-1153). `ingestAsset` refuses it before it gets here.
  if (!rasterFormat(bytes)) return unchanged;
  let meta;
  try {
    meta = await (await decode(bytes)).metadata();
  } catch {
    // Not something sharp can decode, whatever its media type claims. Stored
    // as it arrived: refusing here would turn a mislabelled file into a
    // failure at the one moment the person has stopped looking at it.
    return unchanged;
  }
  const rotated = (meta.orientation ?? 1) > 4;
  const width = (rotated ? meta.pageHeight ?? meta.height : meta.width) ?? 0;
  const height = (rotated ? meta.width : meta.pageHeight ?? meta.height) ?? 0;
  if (!width || !height) return unchanged;

  const scale = Math.min(
    1,
    MAX_LONG_EDGE / Math.max(width, height),
    Math.sqrt(MAX_PIXELS / (width * height)),
  );
  const needsRotate = (meta.orientation ?? 1) > 1;
  if (scale === 1 && !needsRotate) return unchanged;

  let pipeline = await decode(bytes);
  if (needsRotate) pipeline = pipeline.rotate();
  if (scale < 1) {
    pipeline = pipeline.resize({
      width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale)),
      fit: "inside",
      withoutEnlargement: true,
    });
  }
  let out = await pipeline.toBuffer();
  if (out.length <= MAX_IMAGE_BYTES) return { bytes: out, mediaType, name };
  // Still too big for the API to look at, so the format goes rather than the
  // guarantee. The extension follows the bytes: a file called .png that is
  // not one is a download nothing opens.
  out = await (await sharpOf())(out, { animated: true }).webp().toBuffer();
  return {
    bytes: out,
    mediaType: "image/webp",
    name: `${name.replace(/\.[^./\\]+$/, "")}.webp`,
  };
}

function notRaster(name: string): string {
  return `${name} is not a PNG, JPEG, GIF or WebP — its bytes are something else, so it is not stored as an image`;
}

/**
 * Classify, cap, downscale, store — and hand back the markdown to write.
 *
 * The reference is composed here rather than by either caller, so the browser
 * and a session can never spell it two ways.
 */
export async function ingestAsset(
  owner: AssetOwner,
  file: { name: string; mediaType: string; bytes: Buffer },
): Promise<{ asset: AssetRef; reference: string }> {
  const mediaType = file.mediaType.toLowerCase() || "application/octet-stream";
  const refusal = assetRefusal(mediaType, file.name, file.bytes.length);
  if (refusal) throw new AssetRefused(refusal);

  const isImage = classifyAttachment(mediaType, file.name) === "image";
  if (isImage && !rasterFormat(file.bytes)) {
    throw new AssetRefused(notRaster(file.name));
  }
  const stored = isImage
    ? await resizeToBudget(file.bytes, mediaType, file.name)
    : { bytes: file.bytes, mediaType, name: file.name };

  const asset = await addAsset(owner, stored);
  return { asset, reference: assetReference(asset.id, asset.name) };
}

/**
 * The picture a question carries (AFK-535), read off the disk and brought
 * inside the budget: what a question slide stores as its still, and what a
 * card's link serves. A path rather than bytes, as `add_asset` takes
 * (ADR 0010). Refused unless it is an absolute path to a file that decodes as
 * an image — a card's link serves whatever this hands back, so it must never
 * hand back anything else.
 */
export async function readQuestionImage(filePath: string, sessionId: string | null): Promise<ResizedImage> {
  // On a hub, only what the asking session's runner sent with its call (AFK-962).
  try {
    assertHostPath(sessionId, filePath);
  } catch (e) {
    throw new AssetRefused((e as Error).message);
  }
  if (!path.isAbsolute(filePath)) {
    throw new AssetRefused(`${filePath} is not an absolute path — a question's image is read from disk, so it needs the whole path`);
  }
  const name = path.basename(filePath);
  const mediaType = mediaTypeOf(name);
  if (classifyAttachment(mediaType, name) !== "image") {
    throw new AssetRefused(`${name} is not an image — a question's image is a PNG, JPG, GIF or WebP`);
  }
  let bytes: Buffer;
  try {
    const info = await stat(/*turbopackIgnore: true*/ filePath);
    if (!info.isFile()) throw new Error("not a file");
    if (info.size > MAX_ASSET_BYTES) throw new AssetRefused(`${name} is ${readableSize(info.size)} — a question's image must be under ${MAX_ASSET_BYTES / (1024 * 1024)} MB`);
    bytes = await readFile(/*turbopackIgnore: true*/ filePath);
  } catch (e) {
    if (e instanceof AssetRefused) throw e;
    throw new AssetRefused(`cannot read ${filePath} — no such file, or it is not readable`);
  }
  if (!rasterFormat(bytes)) throw new AssetRefused(notRaster(name));
  try {
    await (await decode(bytes)).metadata();
  } catch {
    throw new AssetRefused(`${name} does not decode as an image`);
  }
  return resizeToBudget(bytes, mediaType, name);
}

/** Each question's picture, by its text — what a deferral writes onto its row (AFK-535). */
export type QuestionImages = Map<string, ResizedImage>;

/**
 * Read the pictures a batch carries, for a deferral. One that can no longer
 * be read — the file went between the ask and now — is left off with a log
 * line: the question still reaches the sitting, without its still.
 */
export async function questionImages(questions: readonly { question: string; image?: string }[], sessionId: string | null): Promise<QuestionImages> {
  const images: QuestionImages = new Map();
  for (const q of questions) {
    if (!q.image) continue;
    try {
      images.set(q.question, await readQuestionImage(q.image, sessionId));
    } catch (e) {
      log.error("asset-ingest", `a deferred question's image could not be read (${q.image})`, e instanceof Error ? e.message : e);
    }
  }
  return images;
}
