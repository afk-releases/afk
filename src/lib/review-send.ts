import type { ReviewDiagram, ReviewHow } from "./domain/artefact-reviews";

/**
 * A send of an artefact's version for review as it travels (AFK-14486):
 * its bounds, the Security standard's *Routes* (AFK-14473), and its frame,
 * which the review dialog writes and the route reads. A Publish press
 * travels in the same frame under the same bounds, carrying the diagrams
 * where the version holds none (AFK-14935), or, from a tab on the release
 * before, as JSON naming the version and the place alone (AFK-14950).
 * Nothing here reaches past the bytes, so the browser imports it too.
 */

/** At most this many diagrams to a version: distinct fences, since identical ones share one file. */
export const MAX_DIAGRAMS = 50;

/** At most this many bytes to one diagram's PNG. */
export const MAX_DIAGRAM_BYTES = 2 * 1024 * 1024;

/** The send's header, its JSON before the PNGs: a version, a choice and a list of at most 50 hashes and sizes. */
export const MAX_HEADER_BYTES = 64 * 1024;

/**
 * The cap the send's body is read under, before anything of it is parsed:
 * the header's length (4 bytes), the header, and 50 PNGs of 2 MiB each as
 * raw bytes, about 100 MiB. The PNGs travel as raw bytes after the header,
 * never as base64 in JSON, so nothing of that size is parsed on the
 * server's thread: the header alone is.
 */
export const SEND_BODY_MAX = 4 + MAX_HEADER_BYTES + MAX_DIAGRAMS * MAX_DIAGRAM_BYTES;

/** How long a link lasts unless told otherwise, and the most it may, in days. */
export const LINK_DAYS = 30;
export const MAX_LINK_DAYS = 90;

/** Print for review's link: an hour, long enough to open and print the page, and never listed (AFK-14470's answer). */
export const PRINT_LINK_MS = 60 * 60_000;

/** PNG's eight-byte signature. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** What a send asks for, from its header. */
export interface SendHeader {
  version: number;
  how: ReviewHow;
  days: number;
  diagrams: { hash: string; bytes: number }[];
}

/** What a Publish press asks for, from its header: the version and the place its dialog showed, and the diagrams it drew, where the version holds none. */
export interface PressHeader {
  version: number;
  space: string;
  parent: string;
  /** The page someone made by hand that the place takes over, where it names one (AFK-14937). */
  page?: string;
  /** On a takeover, Replace's page version, the one the dialog showed. */
  replaces?: number;
  /** On a takeover, Merge first, which publishes nothing. */
  merge?: boolean;
  diagrams: { hash: string; bytes: number }[];
}

/** A send's or a press's body, framed: the header's length as 4 bytes big-endian, the header's JSON, then each PNG's bytes in the header's order. */
export function frameSend(header: SendHeader | PressHeader, pngs: Uint8Array[]): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const total = 4 + json.length + pngs.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, json.length);
  out.set(json, 4);
  let at = 4 + json.length;
  for (const p of pngs) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A send's or a press's refusal, thrown by the readers below and caught once by `readFrame` or `readJsonPress`. */
class Refused extends Error {}

const refuse = (why: string): never => {
  throw new Refused(why);
};

/** A send's body read back: its header and each PNG by its hash, or why it is refused. */
export function readSend(body: Uint8Array): { header: SendHeader; diagrams: ReviewDiagram[] } | { refused: string } {
  return readFrame(body, headerOf);
}

/** A Publish press's body read back, as a send's is: its header and each PNG by its hash, or why it is refused. */
export function readPress(body: Uint8Array): { header: PressHeader; diagrams: ReviewDiagram[] } | { refused: string } {
  return readFrame(body, pressHeaderOf);
}

/**
 * A press as a tab on the release before sends it (AFK-14950): JSON naming
 * the version and the place its dialog showed, read as a framed press's
 * header is, carrying no diagrams whatever it names.
 */
export function readJsonPress(json: unknown): { header: PressHeader; diagrams: ReviewDiagram[] } | { refused: string } {
  try {
    return { header: pressHeaderOf({ ...(json as Record<string, unknown>), diagrams: [] }), diagrams: [] };
  } catch (e) {
    if (e instanceof Refused) return { refused: e.message };
    throw e;
  }
}

function readFrame<H extends { diagrams: { hash: string; bytes: number }[] }>(body: Uint8Array, read: (h: Record<string, unknown>) => H): { header: H; diagrams: ReviewDiagram[] } | { refused: string } {
  try {
    const { header, at } = framedHeader(body, read);
    return { header, diagrams: pngsOf(body, header, at) };
  } catch (e) {
    if (e instanceof Refused) return { refused: e.message };
    throw e;
  }
}

/** The header the frame opens with, read only once its length is within the cap, and where the PNGs start. */
function framedHeader<H>(body: Uint8Array, read: (h: Record<string, unknown>) => H): { header: H; at: number } {
  if (body.length < 4) refuse("the send carries no header");
  const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0);
  if (length > MAX_HEADER_BYTES || 4 + length > body.length) refuse("the send's header is longer than afk takes");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
  } catch {
    refuse("the send's header isn't JSON");
  }
  return { header: read((raw ?? {}) as Record<string, unknown>), at: 4 + length };
}

/** Each PNG the header names, in its order, the bytes after the header holding exactly them. */
function pngsOf(body: Uint8Array, header: { diagrams: { hash: string; bytes: number }[] }, from: number): ReviewDiagram[] {
  const diagrams: ReviewDiagram[] = [];
  let at = from;
  for (const d of header.diagrams) {
    if (d.bytes > MAX_DIAGRAM_BYTES) refuse(`a diagram's PNG is ${d.bytes} bytes, past the ${MAX_DIAGRAM_BYTES} afk keeps`);
    if (at + d.bytes > body.length) refuse("the send holds fewer bytes than its header names");
    diagrams.push({ hash: d.hash, bytes: body.subarray(at, at + d.bytes) });
    at += d.bytes;
  }
  if (at !== body.length) refuse("the send holds more bytes than its header names");
  return diagrams;
}

function headerOf(h: Record<string, unknown>): SendHeader {
  return { version: versionOf(h.version), how: howOf(h.how), days: daysOf(h.days), diagrams: diagramsOf(h.diagrams) };
}

function pressHeaderOf(h: Record<string, unknown>): PressHeader {
  if (typeof h.space !== "string" || typeof h.parent !== "string") refuse("a press names the version, the space and the parent page the dialog showed");
  return { version: versionOf(h.version, "publish"), space: h.space as string, parent: h.parent as string, ...takeoverOf(h), diagrams: diagramsOf(h.diagrams ?? []) };
}

/** A takeover's part of a press's header (AFK-14937): the page, and Replace's page version or Merge first, each only where named. */
function takeoverOf(h: Record<string, unknown>): Pick<PressHeader, "page" | "replaces" | "merge"> {
  return { ...pageOf(h.page), ...replacesOf(h.replaces), ...mergeOf(h.merge) };
}

function pageOf(v: unknown): Pick<PressHeader, "page"> {
  if (v === undefined) return {};
  if (typeof v !== "string") refuse("a press names the page it takes over by its id");
  return { page: v as string };
}

function replacesOf(v: unknown): Pick<PressHeader, "replaces"> {
  if (v === undefined) return {};
  const version = Number.isInteger(v) ? (v as number) : 0;
  if (version < 1) refuse("Replace names the page's version the dialog showed");
  return { replaces: version };
}

function mergeOf(v: unknown): Pick<PressHeader, "merge"> {
  if (v === undefined) return {};
  if (v !== true) refuse("Merge first is a press of its own");
  return { merge: true };
}

function versionOf(v: unknown, act = "send"): number {
  const version = Number(v);
  if (!Number.isInteger(version) || version < 1) refuse(`say which version to ${act}`);
  return version;
}

function howOf(v: unknown): ReviewHow {
  if (v === "print") return "print";
  if (v !== undefined && v !== "link") refuse("a send is a link or a print");
  return "link";
}

function daysOf(v: unknown): number {
  const days = v === undefined ? LINK_DAYS : Number(v);
  const within = Number.isInteger(days) && days >= 1;
  if (!within || days > MAX_LINK_DAYS) refuse(`a link lasts from a day to ${MAX_LINK_DAYS} days`);
  return days;
}

function diagramsOf(v: unknown): SendHeader["diagrams"] {
  if (!Array.isArray(v)) return refuse("the send names no diagrams");
  if (v.length > MAX_DIAGRAMS) refuse(`a send carries at most ${MAX_DIAGRAMS} diagrams`);
  return (v as Record<string, unknown>[]).map(namedDiagram);
}

/** One diagram the header names: its fence's hash, 64 hex digits, and its size in bytes. */
function namedDiagram(d: Record<string, unknown>): { hash: string; bytes: number } {
  const bytes = Number(d?.bytes);
  const hash = typeof d?.hash === "string" && /^[0-9a-f]{64}$/.test(d.hash) ? d.hash : null;
  const sized = Number.isInteger(bytes) && bytes >= 0;
  if (!hash || !sized) refuse("each diagram names its fence's hash and its size");
  return { hash: hash!, bytes };
}

/** Whether `bytes` opens with PNG's signature. */
export function isPng(bytes: Uint8Array): boolean {
  return bytes.length > PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

