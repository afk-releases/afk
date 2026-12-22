import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { classifyAttachment } from "../attachments";
import { ASSET_URL_PREFIX, assetHref, mediaTypeOf, type AssetOwner } from "../assets";
import { AssetRefused, ingestAsset } from "../asset-ingest";
import { getAsset } from "../store/bound/assets";
import { getDeck, getSlide } from "../store/bound/decks";
import { getDoc } from "../store/bound/docs";
import { getTodo } from "../store/bound/products";
import { assetOwnerOf } from "../store/bound/reach";
import { callerFor, placeOf, placeOfRow, requireEdit, requireRead, type Place } from "../reach";
import { assertHostPath } from "../uploads";
import { defTool, type HarnessTool, type ToolContent } from "../harness-tool";
import { kindOf } from "../wiki-attachments/text";

/**
 * A session's two hands on the asset store: one to put a picture where a
 * human (or a later session) will read it, and one to look at a picture
 * somebody's prose points at.
 *
 * They live in the doc-surface factory, so every surface with doc CRUD has
 * them — a session on a todo, a session on a product, a client session, and
 * the store-wide surface served over HTTP.
 */

/** Where the alt text ends up if the caller says nothing. */
const NAME_HINT =
  "What to call it, and the alt text of the reference — defaults to the file's own basename. A short description reads better in a body than IMG_4021.PNG.";

/** How much of a text file `read_asset` will return in one go: a part a session's turn holds, the rest a call with `offset` away (AFK-8984). */
export const TEXT_LIMIT = 256 * 1024;

/**
 * The part of a text file from `offset`, at most `TEXT_LIMIT` bytes, ending
 * on a whole character, and the offset the next part starts at, or null at
 * the file's end.
 */
export function textPart(bytes: Uint8Array, offset: number): { text: string; next: number | null } {
  const from = Math.min(offset, bytes.length);
  let end = Math.min(bytes.length, from + TEXT_LIMIT);
  // Back off a UTF-8 continuation byte, so no character is split between parts.
  while (end < bytes.length && end > from && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: new TextDecoder().decode(bytes.subarray(from, end)), next: end < bytes.length ? end : null };
}

/**
 * A Word, Excel or PowerPoint file's text from character `offset`, at most
 * `TEXT_LIMIT` characters, read in the wiki tools' worker under their bounds
 * (AFK-14763), with the line a cut ends in. Refused in the reader's words.
 */
async function officePart(asset: { bytes: Buffer; name: string; mediaType: string }, offset: number): Promise<string> {
  const { bytes, name } = asset;
  const { inSlot, readAttachmentText } = await import("../wiki-attachments/read");
  // The sorter's Office extensions and media types are each one of the reader's kinds.
  const kind = kindOf(name, asset.mediaType)!;
  const read = await inSlot(() => readAttachmentText({ bytes: new Uint8Array(bytes), kind, file: name, from: offset, most: TEXT_LIMIT }));
  const next = offset + read.text.length;
  return next < read.length
    ? `${read.text}\n\n[cut at character ${next.toLocaleString("en-GB")} of ${name}'s ${read.length.toLocaleString("en-GB")}: read_asset with offset ${next} reads on]`
    : read.text;
}

/**
 * The nudge, and the only one there is.
 *
 * Nothing is added to a briefing, `read_todo` and `read_doc` return no image
 * blocks, and no count of a todo's pictures appears anywhere — the position of
 * a reference in the prose is the point, and a session reads it where it sits.
 * So this description carries the whole of it: what such a link is, and that
 * reading one hands you the picture.
 */
const READ_ASSET_DESC =
  `Look at a file stored in afk. A todo body or a document may contain a reference like ![a screenshot](asset:2f9c…) — that is a real file someone attached to that piece of prose, most often a screenshot of the thing being described, and this is how you see it. Pass the id from inside the asset: link. An image comes back as a picture you can actually look at; a text file comes back as its text, 256 KB at a time, and where it runs on the cut names the \`offset\` that reads the next part; a PDF comes back as the document itself; a Word, Excel or PowerPoint file comes back as its text (paragraphs and tables, each sheet's rows, each slide's text and notes), ${TEXT_LIMIT.toLocaleString("en-GB")} characters at a time, read on with \`offset\` in the same way. Read one when the prose points at it — for a bug report saying 'the spacing is wrong here', the picture shows what the sentence can't.`;

function ADD_ASSET_DESC(defaultTodo: string | null): string {
  return (
    "Store a file — a screenshot you just took, a diagram, a log — against a todo, a document or a slide, and get back the markdown reference that renders it there (a slide's still is read off it directly, not from a reference). " +
    "Takes an absolute path to a file on this machine; the server reads it (never paste base64 into a tool call). " +
    "The reference it returns is ordinary markdown: write it into a todo body with update_todo, or into a document with edit_doc / update_doc, at the point in the prose it belongs. Nothing renders until you do — except a slide's still, which renders as soon as it is attached. " +
    "Images (PNG, JPG, GIF, WebP), PDFs, text files, and Word, Excel and PowerPoint files (DOCX, XLSX, PPTX) only. An image is downscaled on the way in to what a session can actually be handed, so what a reader sees is what a reader's session sees. " +
    (defaultTodo
      ? `Owner defaults to this session's own todo (${defaultTodo}); name todo_id, doc_id or slide_id for another.`
      : "Name exactly one of todo_id, doc_id or slide_id.")
  );
}

/** Where an asset's owner is (AFK-993): its todo's, its document's or its slide's product. */
async function assetPlace(owner: { todoId?: string | null; docId?: string | null; productId?: string | null; slideId?: string }): Promise<Place | null> {
  if (owner.todoId) return placeOf({ todoId: owner.todoId });
  if (owner.docId) {
    const doc = await getDoc(owner.docId);
    return doc ? placeOfRow(doc) : null;
  }
  if (owner.productId) return placeOf({ productId: owner.productId });
  if (owner.slideId) {
    const slide = await getSlide(owner.slideId);
    const deck = slide ? await getDeck(slide.deckId) : null;
    return deck ? placeOf({ productId: deck.productId }) : null;
  }
  return null;
}

/** The owner the arguments name, or the session's own todo. */
async function ownerFor(
  todoArg: string | undefined,
  docArg: string | undefined,
  slideArg: string | undefined,
  fallbackTodoId: string | null,
): Promise<AssetOwner> {
  if ([todoArg, docArg, slideArg].filter((a) => a !== undefined).length > 1) {
    throw new Error("pass exactly one of todo_id, doc_id or slide_id — an asset has one owner");
  }
  if (todoArg !== undefined) {
    const todo = await getTodo(todoArg);
    if (!todo) {
      throw new Error(
        `no todo ${todoArg} — pass a ref (AFK-71) or an id, and check the product it is on`,
      );
    }
    return { todoId: todo.id };
  }
  if (docArg !== undefined) {
    if (!await getDoc(docArg)) throw new Error(`no document with id ${docArg}`);
    return { docId: docArg };
  }
  if (slideArg !== undefined) {
    if (!await getSlide(slideArg)) throw new Error(`no slide ${slideArg}`);
    return { slideId: slideArg };
  }
  if (fallbackTodoId) return { todoId: fallbackTodoId };
  throw new Error("pass one of todo_id, doc_id or slide_id — this surface has no todo of its own");
}

/**
 * `add_asset` — a file on disk becomes bytes in the store and a line of
 * markdown to paste.
 *
 * A path rather than the bytes (ADR 0010): a tool call is text in a
 * transcript, and base64 for a file the model never needs to look at would be
 * paid for twice — once in the turn and once in `session_events`.
 */
export function addAssetTool(
  defaultTodoId: string | null,
  defaultTodoRef: string | null,
  /** The session adding it, held to what it may edit (AFK-993). */
  writer: string | null = null,
): HarnessTool {
  return defTool(
    "add_asset",
    ADD_ASSET_DESC(defaultTodoRef),
    {
      path: z
        .string()
        .min(1)
        .describe("Absolute path to the file on this machine — a relative path is refused"),
      todo_id: z
        .string()
        .min(1)
        .optional()
        .describe("Attach it to this todo, by ref (AFK-71) or id"),
      doc_id: z.string().min(1).optional().describe("Attach it to this document, by id"),
      slide_id: z
        .string()
        .min(1)
        .optional()
        .describe("Attach it to this slide, by id (add_slide's return value) — its still"),
      name: z.string().min(1).max(200).optional().describe(NAME_HINT),
    },
    async ({ path: filePath, todo_id, doc_id, slide_id, name }) => {
      if (!path.isAbsolute(filePath)) {
        throw new Error(
          `${filePath} is not an absolute path — this tool reads the file from disk, so it needs the whole path`,
        );
      }
      assertHostPath(writer, filePath);
      const owner = await ownerFor(todo_id, doc_id, slide_id, defaultTodoId);
      await requireEdit(await callerFor(writer), await assetPlace(owner), { what: `Added asset ${name ?? path.basename(filePath)}` });
      let bytes: Buffer;
      try {
        const info = await stat(/*turbopackIgnore: true*/ filePath);
        if (!info.isFile()) throw new Error("not a file");
        bytes = await readFile(/*turbopackIgnore: true*/ filePath);
      } catch {
        throw new Error(`cannot read ${filePath} — no such file, or it is not readable`);
      }
      const basename = path.basename(filePath);
      try {
        const { asset, reference } = await ingestAsset(owner, {
          name: name ?? basename,
          mediaType: mediaTypeOf(basename),
          bytes,
        });
        return JSON.stringify({
          ...asset,
          reference,
          note:
            "slideId" in owner
              ? "Attached as this slide's still — it renders on the stage already, nothing further to write."
              : "Nothing renders until this reference is written into the body or document — update_todo, edit_doc or update_doc.",
        });
      } catch (e) {
        // A refusal is the same sentence a person dropping the file would see.
        throw e instanceof AssetRefused ? new Error(e.message) : e;
      }
    },
  );
}

/**
 * What `read_asset` hands back for a stored file, by its kind: an image as an
 * `image` block, a PDF as an embedded resource carrying its bytes, a Word,
 * Excel or PowerPoint file as its text (AFK-14763), and anything else as text
 * from `offset`, each cut naming the offset that reads on.
 */
async function assetContent(asset: { id: string; name: string; mediaType: string; bytes: Buffer }, offset: number): Promise<ToolContent[]> {
  switch (classifyAttachment(asset.mediaType, asset.name)) {
    case "image":
      return [
        { type: "image", data: asset.bytes.toString("base64"), mimeType: asset.mediaType },
      ];
    case "pdf":
      return [
        {
          type: "resource",
          resource: {
            uri: assetHref(asset.id),
            mimeType: asset.mediaType,
            blob: asset.bytes.toString("base64"),
          },
        },
      ];
    case "office":
      return [{ type: "text", text: await officePart(asset, offset) }];
    default: {
      const { text, next } = textPart(asset.bytes, offset);
      return [
        {
          type: "text",
          text: next !== null
            ? `${text}\n\n[cut at byte ${next.toLocaleString("en-GB")} of ${asset.name}'s ${asset.bytes.length.toLocaleString("en-GB")}: read_asset with offset ${next} reads on]`
            : text,
        },
      ];
    }
  }
}

/**
 * `read_asset` — the id out of an `asset:` link, and back comes the thing
 * itself.
 *
 * Each kind returns what it natively is. An image as an `image` block, which
 * is what reaches the model as a picture. A text file as text, truncated with
 * a line saying how much was left — a 32 MB log returned whole does not
 * degrade a turn, it kills it, and a truncation the session can see is
 * recoverable. A PDF as an embedded resource carrying its bytes.
 */
export function readAssetTool(reader: string | null = null): HarnessTool {
  return defTool(
    "read_asset",
    READ_ASSET_DESC,
    {
      asset_id: z
        .string()
        .min(1)
        .describe(`The id inside an ${ASSET_URL_PREFIX}<id> link — the whole store, not just this todo`),
      offset: z.number().int().min(0).optional().describe("A text file's byte, or a Word, Excel or PowerPoint file's character, to read on from, as a cut names it (0)"),
    },
    async ({ asset_id, offset }): Promise<ToolContent[]> => {
      const id = asset_id.startsWith(ASSET_URL_PREFIX)
        ? asset_id.slice(ASSET_URL_PREFIX.length)
        : asset_id;
      const asset = await getAsset(id);
      if (!asset) {
        throw new Error(
          `no asset ${id} — the reference may point at a file that was never stored, or the id may be mistyped`,
        );
      }
      const hangs = await assetOwnerOf(id);
      await requireRead(await callerFor(reader), hangs ? await assetPlace(hangs) : null, { what: `Read asset ${asset.name}` });
      return await assetContent(asset, offset ?? 0);
    },
  );
}
