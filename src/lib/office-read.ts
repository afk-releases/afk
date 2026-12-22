import { classifyAttachment, officeSizeRefusal, type AttachmentUpload } from "./attachments";
import { pressBoundMs } from "./press-bound";
import { kindOf } from "./wiki-attachments/text";

/**
 * A message's Word, Excel and PowerPoint files read as text at send
 * (AFK-14763), by the worker the wiki tools read an attachment in
 * (`wiki-attachments/read.ts`), before anything is sent or started: the
 * model takes no block for them, so what reaches it is their text, as a text
 * file's `document` block. The message route and the new-exploration route
 * read them so, and a file the hub can't read refuses the whole send in the
 * reader's words.
 */

/**
 * How long reading all of one message's files may take, a slot's wait
 * included. Beside a person's wait for a session's start (`PERSON_WAIT_MS`,
 * 8 s), the request still ends inside the door's 15 s cut, so the send
 * answers within it.
 */
export const OFFICE_READ_MS = 6_000;

/** The most of one file's text a message carries, with a closing line past it. */
export const OFFICE_CUT = 100_000;

/** A file the hub couldn't read, in the words the send's failure shows. */
export class AttachmentUnread extends Error {}

/** The line a file's text past the cut ends in: `[afk read the first 100,000 of deck.pptx's 120,512 characters]`. */
export function cutWords(file: string, length: number): string {
  return `[afk read the first ${OFFICE_CUT.toLocaleString("en-GB")} of ${file}'s ${length.toLocaleString("en-GB")} characters]`;
}

/** The bound, read per call so a test shortens it (`AFK_OFFICE_READ_MS`). */
const readMs = (): number => pressBoundMs("AFK_OFFICE_READ_MS", OFFICE_READ_MS);

/**
 * The uploads with each Office file's text read in, in turn, under one
 * deadline for them all: each read's wait for a slot and its worker's cap
 * are what is left of it. Refused, as `AttachmentUnread` in the reader's
 * words, where any file is past the size cap, can't be read, or the deadline
 * passes; every other upload goes through as it came.
 */
export async function readOfficeUploads(uploads: readonly AttachmentUpload[]): Promise<AttachmentUpload[]> {
  if (!uploads.some((u) => classifyAttachment(u.mediaType, u.name) === "office")) return [...uploads];
  const bound = readMs();
  const until = Date.now() + bound;
  const out: AttachmentUpload[] = [];
  for (const upload of uploads) out.push(classifyAttachment(upload.mediaType, upload.name) === "office" ? await readOne(upload, until, bound) : upload);
  return out;
}

/** The uploads with their Office files read, or the two routes' answer refusing the send: 422, with the reader's words as its `error`. */
export async function readOrRefusal(uploads: readonly AttachmentUpload[]): Promise<AttachmentUpload[] | Response> {
  try {
    return await readOfficeUploads(uploads);
  } catch (e) {
    if (e instanceof AttachmentUnread) return Response.json({ error: e.message }, { status: 422 });
    throw e;
  }
}

/** One Office file's upload with its text, cut at `OFFICE_CUT`, refused in words where it can't be read by `until`. */
async function readOne(upload: AttachmentUpload, until: number, bound: number): Promise<AttachmentUpload> {
  const { name, mediaType } = upload;
  const bytes = Buffer.from(upload.data, "base64");
  const big = officeSizeRefusal(name, bytes.byteLength);
  if (big) throw new AttachmentUnread(big);
  const { inSlot, readAttachmentText, WORKER_HEAP_MB } = await import("./wiki-attachments/read");
  try {
    // The sorter's Office extensions and media types are each one of the reader's kinds.
    const kind = kindOf(name, mediaType)!;
    const read = await inSlot(() => readAttachmentText({ bytes: new Uint8Array(bytes), kind, file: name, from: 0, most: OFFICE_CUT }, Math.max(1, until - Date.now()), WORKER_HEAP_MB, bound), Math.max(0, until - Date.now()));
    return { name, mediaType, data: upload.data, text: read.length > OFFICE_CUT ? `${read.text}\n\n${cutWords(name, read.length)}` : read.text };
  } catch (e) {
    throw new AttachmentUnread((e as Error).message);
  }
}
