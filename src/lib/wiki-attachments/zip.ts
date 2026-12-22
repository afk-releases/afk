import { inflateRawSync } from "node:zlib";

/**
 * A zip read in memory for a wiki attachment (AFK-10338): a Word, Excel or
 * PowerPoint file's parts, each inflated with `node:zlib` within caps on the entry and
 * on the whole file, so a zip bomb stops at its cap rather than growing the
 * worker's memory. Nothing is written to disk. Only what `.docx`, `.xlsx` and
 * `.pptx` use is read: stored and deflated entries, with no encryption and no zip64.
 */

/**
 * The most all of one file's entries inflate to together, shared with a
 * draw.io diagram's pages. What it protects is the hub's memory outside the
 * worker's heap: `inflateRawSync` answers a Buffer, which V8 holds off the
 * heap, so `resourceLimits` never counts it, and a zip bomb under no cap
 * would take as much of the hub's own memory as it inflates to. Its value
 * follows from the heap: what is inflated is then held again as a string,
 * one or two bytes a character, beside the tokenizer's nodes and the text
 * they make, all inside the worker's 256 MB (`WORKER_HEAP_MB`), so a
 * quarter of it is the most whose parse can fit. With the two slots, the
 * hub holds at most 128 MB of inflated bytes at once.
 */
export const WHOLE_CAP = 64 << 20;
/**
 * The most one entry inflates to: half the whole, so a part past it is
 * stopped before it is inflated whole, while a Word document's body or a
 * workbook's shared strings, the one large part such a file holds, still
 * reads with room for its other parts.
 */
export const ENTRY_CAP = 32 << 20;

/** A file afk stopped reading, in words the session reads. */
export class AttachmentRefused extends Error {}

/** What a cap stops, in the words a memory blow-up gets (the table in AFK-10338's body). */
export function memoryWords(file: string): string {
  return `afk stopped reading ${file}: it needed more memory than afk gives one file.`;
}

/** What is left to inflate across one file. */
export interface Budget {
  left: number;
}

export function budget(): Budget {
  return { left: WHOLE_CAP };
}

/**
 * Inflate raw deflate within the entry cap and what is left of the budget,
 * refused in the memory words past either.
 */
export function inflateCapped(data: Uint8Array, file: string, left: Budget): Buffer {
  const most = Math.min(ENTRY_CAP, left.left);
  let out: Buffer;
  try {
    out = inflateRawSync(data, { maxOutputLength: Math.max(1, most) });
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError) throw new AttachmentRefused(memoryWords(file));
    throw new AttachmentRefused(`afk couldn't read ${file}: its compressed data is broken.`);
  }
  if (out.length > most) throw new AttachmentRefused(memoryWords(file));
  left.left -= out.length;
  return out;
}

interface Entry {
  method: number;
  flags: number;
  compressedSize: number;
  size: number;
  offset: number;
}

/** A zip's entries by name, read from its central directory. */
export class Zip {
  readonly entries = new Map<string, Entry>();
  private readonly buf: Buffer;
  private readonly file: string;
  private readonly left: Budget;

  constructor(bytes: Uint8Array, file: string, left: Budget) {
    this.buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.file = file;
    this.left = left;
    const broken = () => new AttachmentRefused(`afk couldn't read ${file}: it isn't a zip afk can read.`);
    const b = this.buf;
    let end = -1;
    for (let p = b.length - 22; p >= Math.max(0, b.length - 22 - 0xffff); p--) {
      if (b.readUInt32LE(p) === 0x06054b50) {
        end = p;
        break;
      }
    }
    if (end < 0) throw broken();
    const count = b.readUInt16LE(end + 10);
    const size = b.readUInt32LE(end + 12);
    const start = b.readUInt32LE(end + 16);
    if (count === 0xffff || start === 0xffffffff) throw broken();
    // The directory's count is 16 bits and zip64 is refused, so it lists at most 65,534 entries, and the heap bounds the map they fill.
    if (start + size > end) throw broken();
    let p = start;
    for (let i = 0; i < count; i++) {
      if (p + 46 > end || b.readUInt32LE(p) !== 0x02014b50) throw broken();
      const nameLength = b.readUInt16LE(p + 28);
      const extraLength = b.readUInt16LE(p + 30);
      const commentLength = b.readUInt16LE(p + 32);
      if (p + 46 + nameLength > end) throw broken();
      const name = b.toString("utf8", p + 46, p + 46 + nameLength);
      this.entries.set(name, {
        flags: b.readUInt16LE(p + 8),
        method: b.readUInt16LE(p + 10),
        compressedSize: b.readUInt32LE(p + 20),
        size: b.readUInt32LE(p + 24),
        offset: b.readUInt32LE(p + 42),
      });
      p += 46 + nameLength + extraLength + commentLength;
    }
  }

  /** One entry's bytes, inflated within the caps, or null where the zip has none by that name. */
  read(name: string): Buffer | null {
    const e = this.entries.get(name);
    if (!e) return null;
    const b = this.buf;
    const broken = () => new AttachmentRefused(`afk couldn't read ${this.file}: it isn't a zip afk can read.`);
    if (e.flags & 1) throw new AttachmentRefused(`afk couldn't read ${this.file}: it is encrypted.`);
    // The size the directory states is checked before a byte is inflated; inflating is capped either way, since it can lie.
    if (e.size > ENTRY_CAP || e.size > this.left.left) throw new AttachmentRefused(memoryWords(this.file));
    if (e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== 0x04034b50) throw broken();
    const data = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
    if (data + e.compressedSize > b.length) throw broken();
    const raw = b.subarray(data, data + e.compressedSize);
    if (e.method === 0) {
      this.left.left -= raw.length;
      return raw;
    }
    if (e.method !== 8) throw broken();
    return inflateCapped(raw, this.file, this.left);
  }

  /** One entry as text, or null where the zip has none by that name. */
  text(name: string): string | null {
    return this.read(name)?.toString("utf8") ?? null;
  }
}
