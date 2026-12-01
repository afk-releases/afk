import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";

/**
 * A layer's text files, read from its tar as it streams (AFK-12416): what
 * the release-image scan hands the public guard of each layer an image
 * adds. Each regular file whose first `SNIFF` bytes hold no NUL is written
 * under a directory of the scan's own at its path in the layer, as git
 * grep's `-I` tells text from binary; a binary, a link, a directory and a
 * whiteout are passed over. Only POSIX ustar, its pax headers and GNU's
 * long names are read, which is what BuildKit and Docker write.
 */

const BLOCK = 512;
/** How much of a file is read before it is called text: git's own figure for `-I`. */
export const SNIFF = 8000;

/** One entry's header, as far as the reader needs it. */
interface Header {
  name: string;
  size: number;
  type: string;
}

/** What the reader does with an entry's body: a file to keep, a header for the next entry, or nothing. */
type Body = { kind: "file"; sink: FileSink } | { kind: "meta"; type: string; parts: Buffer[] } | { kind: "skip" };

/** A count of what one layer's tar held. */
export interface TarCount {
  /** Text files written. */
  text: number;
  /** Their bytes. */
  bytes: number;
  /** Regular files passed over as binary. */
  binary: number;
}

const field = (h: Buffer, at: number, len: number) => {
  const raw = h.subarray(at, at + len);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? len : end).toString("utf8");
};

/** A size field: octal, or GNU's base-256 where its first byte's high bit is set. */
function sizeOf(h: Buffer): number {
  if (h[124] & 0x80) return h.subarray(125, 136).reduce((n, b) => n * 256 + b, 0);
  return parseInt(field(h, 124, 12).trim() || "0", 8);
}

function headerOf(h: Buffer): Header {
  const name = field(h, 0, 100);
  // POSIX ustar's prefix; GNU's own header ("ustar  ") keeps times there instead.
  const prefix = h.subarray(257, 263).toString("latin1") === "ustar\0" ? field(h, 345, 155) : "";
  return { name: prefix ? `${prefix}/${name}` : name, size: sizeOf(h), type: String.fromCharCode(h[156] || 0x30) };
}

/** The path a pax header's records name, where they name one. */
function paxPath(body: Buffer): string | null {
  let found: string | null = null;
  for (const rec of body.toString("utf8").split("\n")) {
    const m = /^\d+ path=(.*)$/.exec(rec);
    if (m) found = m[1];
  }
  return found;
}

/**
 * A name git never indexes, as `.git` and the forms Windows and macOS read
 * as it (`git~1`, `.git.`, `.GIT`), which `git add` would skip, or take a
 * directory holding one as an embedded repo whose files it never reads
 * (AFK-12416). Each is written with `ESCAPE` after it, as is a name already
 * ending in it, so `unescapePath` gives the layer's own path back.
 */
const GIT_NAME = /^(\.git|git~1)[. ]*$/i;
const ESCAPE = "~afk";

const escapeSegment = (p: string) => (GIT_NAME.test(p) || p.endsWith(ESCAPE) ? `${p}${ESCAPE}` : p);

/** A path the scan wrote, as the layer holds it: each escaped segment given back. */
export const unescapePath = (written: string) =>
  written
    .split("/")
    .map((p) => (p.endsWith(ESCAPE) ? p.slice(0, -ESCAPE.length) : p))
    .join("/");

/** A layer's path as one under the scan's directory, every segment one git indexes, or null where it would leave it or is a whiteout. */
export function safePath(name: string): string | null {
  const parts = name.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  if (parts[parts.length - 1].startsWith(".wh.")) return null;
  return parts.map(escapeSegment).join("/");
}

/** One file's bytes into the directory, once its first SNIFF bytes say it is text. */
class FileSink {
  private head: Buffer[] = [];
  private seen = 0;
  private fd: number | null = null;
  private binary = false;
  constructor(
    private readonly file: string,
    private readonly count: TarCount,
  ) {}

  data(b: Buffer): void {
    if (this.binary) return;
    if (this.fd !== null) return void this.put(b);
    this.head.push(b);
    this.seen += b.length;
    if (this.seen >= SNIFF) this.decide();
  }

  end(): void {
    if (this.fd === null && !this.binary) this.decide();
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }

  private decide(): void {
    const head = Buffer.concat(this.head);
    this.head = [];
    if (head.subarray(0, SNIFF).includes(0)) {
      this.binary = true;
      this.count.binary++;
      return;
    }
    mkdirSync(path.dirname(this.file), { recursive: true });
    this.fd = openSync(this.file, "w");
    this.count.text++;
    this.put(head);
  }

  private put(b: Buffer): void {
    writeSync(this.fd!, b);
    this.count.bytes += b.length;
  }
}

/**
 * Reads a tar stream, writing each text file under `dir` at its path, and
 * counts what it held. A tar that ends mid-entry is an error: a layer read
 * short would pass as clean.
 */
export class TarText {
  readonly count: TarCount = { text: 0, bytes: 0, binary: 0 };
  private buf: Buffer = Buffer.alloc(0);
  private body: Body | null = null;
  private left = 0;
  private pad = 0;
  private longName: string | null = null;
  private ended = false;

  constructor(private readonly dir: string) {}

  write(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.step());
  }

  /** The stream's end: refused where it was cut short, inside an entry or before the blocks that end a tar. */
  end(): TarCount {
    if (this.body) throw new Error("the layer's tar ends inside an entry");
    if (!this.ended) throw new Error("the layer's tar ends before its end-of-archive blocks");
    return this.count;
  }

  /** One move through the buffer; false once it needs more bytes. */
  private step(): boolean {
    if (this.body) return this.feed();
    if (this.pad > 0) return this.skipPad();
    if (this.ended || this.buf.length < BLOCK) return false;
    const h = this.buf.subarray(0, BLOCK);
    this.buf = this.buf.subarray(BLOCK);
    if (h.every((b) => b === 0)) {
      this.ended = true;
      return false;
    }
    this.open(headerOf(h));
    return true;
  }

  private skipPad(): boolean {
    const n = Math.min(this.pad, this.buf.length);
    this.buf = this.buf.subarray(n);
    this.pad -= n;
    return this.pad === 0 && this.buf.length > 0;
  }

  private open(h: Header): void {
    const name = this.longName ?? h.name;
    if (h.type === "x" || h.type === "L") this.body = { kind: "meta", type: h.type, parts: [] };
    else {
      this.longName = null;
      this.body = this.bodyFor(name, h.type);
    }
    this.left = h.size;
    this.pad = (BLOCK - (h.size % BLOCK)) % BLOCK;
    if (this.left === 0) this.close();
  }

  private bodyFor(name: string, type: string): Body {
    const rel = type === "0" || type === "7" ? safePath(name) : null;
    return rel ? { kind: "file", sink: new FileSink(path.join(/*turbopackIgnore: true*/ this.dir, rel), this.count) } : { kind: "skip" };
  }

  private feed(): boolean {
    if (this.buf.length === 0) return false;
    const n = Math.min(this.left, this.buf.length);
    const piece = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    this.left -= n;
    const body = this.body!;
    if (body.kind === "file") body.sink.data(piece);
    if (body.kind === "meta") body.parts.push(Buffer.from(piece));
    if (this.left === 0) this.close();
    return true;
  }

  private close(): void {
    const body = this.body!;
    this.body = null;
    if (body.kind === "file") body.sink.end();
    if (body.kind !== "meta") return;
    const data = Buffer.concat(body.parts);
    this.longName = body.type === "L" ? field(data, 0, data.length) : (paxPath(data) ?? this.longName);
  }
}
