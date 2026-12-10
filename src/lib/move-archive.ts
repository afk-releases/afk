/**
 * An installation's move archive (AFK-2636): everything a hub owns, in one
 * file that `deploy/hub/export.sh` takes out of a cluster and
 * `deploy/hub/import.sh` brings into a freshly installed one. This is its
 * format and its checks; `scripts/move-archive.mts` is the command a pod runs
 * (seed/move-archive.mjs in the hub image), and the scripts drive that pod.
 *
 * The file is
 *
 *   MAGIC | payload | manifest | signature | manifest length | signature length
 *
 * - **payload:** a tar of the roots below, gzipped (afk-move/2; an afk-move/1
 *   archive's tar is not, and an import still reads one), then encrypted
 *   with AES-256-CTR under a key made for this archive alone.
 * - **manifest:** JSON naming the format, the hub, the time, the IV, that key
 *   wrapped by RSA-OAEP-SHA256 to the Admin's archive key, the payload's
 *   length and SHA-256, and what the archive holds. No secret.
 * - **signature:** Ed25519 over MAGIC and the manifest, by the exporting hub's
 *   signing key, which lives in its OpenBao.
 *
 * The import checks the signature against the signing key's public half the
 * Admin gives it, then the payload's hash, before it decrypts a byte; then it
 * reads every tar entry, and refuses the whole archive where one would land
 * outside its root, before it writes anything (`walkEntries`). CTR has no tag
 * of its own: the signed hash is what makes the ciphertext tamper-evident.
 *
 * Keys travel as one base64 line each, for a password manager: a private
 * half is PKCS#8 DER, a public half SPKI DER. Neither is ever on a command
 * line, in the environment as a private half, or printed.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  sign,
  verify,
  constants,
} from "node:crypto";
import { closeSync, createReadStream, createWriteStream, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, symlinkSync, writeSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";

export const MAGIC = Buffer.from("AFKMOVE1\n");
/** The format an export writes: its tar gzipped before it is encrypted (AFK-13539). */
export const FORMAT = "afk-move/2";
/** The formats an import reads: afk-move/1, an uncompressed tar, is what archives before AFK-13539 hold. */
export const FORMATS = ["afk-move/1", FORMAT] as const;
export type Format = (typeof FORMATS)[number];
const TRAILER = 8;

/** The roots an archive's entries may sit under, each restored to a place of its own. */
export const ROOTS = ["pg", "openbao", "secrets", "home"] as const;
export type Root = (typeof ROOTS)[number];

export interface Manifest {
  format: Format;
  /** The exporting hub's name, its values' `name`. */
  hub: string;
  createdAt: string;
  cipher: "aes-256-ctr";
  iv: string;
  /** The payload's key, wrapped by RSA-OAEP-SHA256 to the archive key's public half. */
  wrappedKey: string;
  /** SHA-256 of the archive key's public half (SPKI DER), so a wrong key is named rather than failing as garbage. */
  archiveKey: string;
  payloadBytes: number;
  payloadSha256: string;
  /** OpenBao's seal as exported: `static` carries its key in secrets/openbao-seal, `kms` doesn't. */
  seal: "static" | "kms";
  /** The store's schema the dump holds, pg/store.dump. */
  schema: string;
  /** The hub's Secrets carried, by name, under secrets/<name>/. */
  secrets: string[];
}

export class Refused extends Error {}

const line = (der: Buffer) => der.toString("base64");
const der = (b64: string, what: string) => {
  const s = b64.trim();
  if (!/^[A-Za-z0-9+/]+=*$/.test(s)) throw new Refused(`${what} isn't one base64 line`);
  return Buffer.from(s, "base64");
};

export function privateKeyFrom(b64: string, what: string): KeyObject {
  try {
    return createPrivateKey({ key: der(b64, what), format: "der", type: "pkcs8" });
  } catch (e) {
    if (e instanceof Refused) throw e;
    throw new Refused(`${what} isn't a private key`);
  }
}

export function publicKeyFrom(b64: string, what: string): KeyObject {
  try {
    return createPublicKey({ key: der(b64, what), format: "der", type: "spki" });
  } catch (e) {
    if (e instanceof Refused) throw e;
    throw new Refused(`${what} isn't a public key`);
  }
}

export const publicLine = (key: KeyObject) => line(key.export({ format: "der", type: "spki" }) as Buffer);
const fingerprint = (pub: KeyObject) => createHash("sha256").update(pub.export({ format: "der", type: "spki" }) as Buffer).digest("hex");

/** A hub's signing pair, Ed25519: the private half for OpenBao, the public half for the Admin and the values. */
export function newSigningPair(): { privateLine: string; publicLine: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateLine: line(privateKey.export({ format: "der", type: "pkcs8" }) as Buffer), publicLine: publicLine(publicKey) };
}

/** Where a signing key's private half in OpenBao isn't the one whose public half the values name, a refusal. */
export function signingKeyRefusal(privateB64: string, publicB64: string): string | null {
  const priv = privateKeyFrom(privateB64, "the signing key in OpenBao");
  if (priv.asymmetricKeyType !== "ed25519") return "the signing key in OpenBao isn't Ed25519";
  return publicLine(createPublicKey(priv)) === publicLine(publicKeyFrom(publicB64, "export.signingKey"))
    ? null
    : "the signing key in OpenBao isn't the one export.signingKey names: run export.sh --new-keys's values again";
}

const signed = (manifest: Buffer) => Buffer.concat([MAGIC, manifest]);

/** `tar` through gzip, a failure of the tar's failing the gzip stream read after it. */
function gzipped(tar: Readable): Readable {
  const gzip = createGzip();
  tar.on("error", (e) => gzip.destroy(e));
  return tar.pipe(gzip);
}

/**
 * Writes an archive of the tar on `tar` to `out`, reading it from the call's
 * first tick, encrypted to `archiveKey`
 * (a public half) and signed with `signingKey` (a private half). Returns its manifest.
 */
export async function seal(
  tar: Readable,
  out: Writable,
  o: { archiveKey: string; signingKey: string; hub: string; seal: Manifest["seal"]; schema: string; secrets: string[]; now?: Date; format?: Format },
): Promise<Manifest> {
  const format = o.format ?? FORMAT;
  const pub = publicKeyFrom(o.archiveKey, "export.archiveKey");
  if (pub.asymmetricKeyType !== "rsa") throw new Refused("export.archiveKey isn't an RSA key");
  const signer = privateKeyFrom(o.signingKey, "the signing key");
  const key = randomBytes(32);
  const iv = randomBytes(16);
  const hash = createHash("sha256");
  let bytes = 0;
  const cipher = createCipheriv("aes-256-ctr", key, iv);
  const put = (b: Buffer) =>
    new Promise<void>((resolve, reject) => {
      if (b.length === 0) return resolve();
      hash.update(b);
      bytes += b.length;
      // Waits for the stream to drain, so a payload of gigabytes never sits in memory.
      if (out.write(b, (e) => e && reject(e))) resolve();
      else out.once("drain", resolve);
    });
  // Read from the first tick: a child process's stdout that nobody reads before it
  // exits loses its data on Node 24.22, as a fast GNU tar's did, sealing an empty payload.
  out.write(MAGIC);
  // Transcripts, most of a hub's home volume, gzip to about a third (AFK-13539).
  const clear = format === "afk-move/1" ? tar : gzipped(tar);
  for await (const chunk of clear as AsyncIterable<Buffer>) await put(cipher.update(chunk));
  await put(cipher.final());
  const manifest: Manifest = {
    format,
    hub: o.hub,
    createdAt: (o.now ?? new Date()).toISOString(),
    cipher: "aes-256-ctr",
    iv: iv.toString("base64"),
    wrappedKey: publicEncrypt({ key: pub, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key).toString("base64"),
    archiveKey: fingerprint(pub),
    payloadBytes: bytes,
    payloadSha256: hash.digest("hex"),
    seal: o.seal,
    schema: o.schema,
    secrets: o.secrets,
  };
  key.fill(0);
  const m = Buffer.from(JSON.stringify(manifest));
  const sig = sign(null, signed(m), signer);
  const lengths = Buffer.alloc(TRAILER);
  lengths.writeUInt32BE(m.length, 0);
  lengths.writeUInt32BE(sig.length, 4);
  await new Promise<void>((resolve, reject) => out.end(Buffer.concat([m, sig, lengths]), (e?: Error | null) => (e ? reject(e) : resolve())));
  return manifest;
}

function readAt(fd: number, at: number, length: number): Buffer {
  const b = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, b, got, length - got, at + got);
    if (n === 0) throw new Refused("the archive is cut short");
    got += n;
  }
  return b;
}

/**
 * The archive at `file`, its signature checked against the exporting hub's
 * public half and its payload against the signed hash. Refuses an unsigned,
 * tampered or foreign archive; reads only, and decrypts nothing.
 */
export async function verifyArchive(file: string, signingPublic: string): Promise<Manifest> {
  const pub = publicKeyFrom(signingPublic, "the signing key's public half");
  if (pub.asymmetricKeyType !== "ed25519") throw new Refused("the signing key's public half isn't Ed25519");
  const fd = openSync(/*turbopackIgnore: true*/ file, "r");
  let manifest: Manifest;
  try {
    const size = fstatSync(fd).size;
    if (size < MAGIC.length + TRAILER || !readAt(fd, 0, MAGIC.length).equals(MAGIC)) throw new Refused("this isn't an afk move archive");
    const lengths = readAt(fd, size - TRAILER, TRAILER);
    const mLen = lengths.readUInt32BE(0);
    const sLen = lengths.readUInt32BE(4);
    if (sLen === 0) throw new Refused("the archive is unsigned");
    const payloadEnd = size - TRAILER - sLen - mLen;
    if (mLen === 0 || mLen > 1 << 20 || sLen > 1024 || payloadEnd < MAGIC.length) throw new Refused("the archive's trailer is malformed");
    const m = readAt(fd, payloadEnd, mLen);
    const sig = readAt(fd, payloadEnd + mLen, sLen);
    if (!verify(null, signed(m), pub, sig)) throw new Refused("the archive's signature doesn't verify: it was changed, or another hub signed it");
    manifest = JSON.parse(m.toString("utf8")) as Manifest;
    if (!(FORMATS as readonly string[]).includes(manifest.format) || manifest.cipher !== "aes-256-ctr") throw new Refused(`the archive's format ${manifest.format} isn't one of ${FORMATS.join(", ")}`);
    if (manifest.payloadBytes !== payloadEnd - MAGIC.length) throw new Refused("the archive's payload isn't the length its manifest signs");
  } finally {
    closeSync(fd);
  }
  const hash = createHash("sha256");
  if (manifest.payloadBytes > 0) await pipeline(payloadStream(file, manifest), hash);
  if (hash.digest("hex") !== manifest.payloadSha256) throw new Refused("the archive's payload doesn't match its signed hash: it was changed");
  return manifest;
}

const payloadStream = (file: string, m: Manifest) =>
  createReadStream(/*turbopackIgnore: true*/ file, { start: MAGIC.length, end: MAGIC.length + m.payloadBytes - 1 });

/** The payload's clear tar, decrypted with the archive key's private half and, from afk-move/2, gunzipped. Only after verifyArchive. */
export function openPayload(file: string, m: Manifest, archivePrivate: string): Readable {
  const priv = privateKeyFrom(archivePrivate, "the archive key's private half");
  if (fingerprint(createPublicKey(priv)) !== m.archiveKey) throw new Refused("the archive key given isn't the one this archive was written to");
  const key = privateDecrypt({ key: priv, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(m.wrappedKey, "base64"));
  const decipher = createDecipheriv("aes-256-ctr", key, Buffer.from(m.iv, "base64"));
  key.fill(0);
  const clear = m.payloadBytes === 0 ? (decipher.end(), decipher) : payloadStream(file, m).pipe(decipher);
  if (m.format === "afk-move/1") return clear;
  // A cut or corrupt gzip stream fails the walk reading it, as a cut tar does.
  const gunzip = createGunzip();
  clear.on("error", (e) => gunzip.destroy(e));
  return clear.pipe(gunzip);
}

export interface Entry {
  name: string;
  type: "file" | "dir" | "symlink" | "hardlink";
  size: number;
  mode?: number;
  link?: string;
}

/** Where a walk hands one file's data, in order, then says it is whole. */
export interface DataSink {
  data(chunk: Buffer): void;
  end(): void;
}

/**
 * Where `name`, an entry's path, would land: its root, or a refusal. It must
 * be relative, hold no `..`, and sit under one of ROOTS.
 */
export function rootOf(name: string): Root {
  if (name.startsWith("/")) throw new Refused(`an entry is absolute: ${JSON.stringify(name)}`);
  const parts = name.replace(/\/+$/, "").split("/");
  if (parts.some((p) => p === "..")) throw new Refused(`an entry leaves its root: ${JSON.stringify(name)}`);
  const root = parts.find((p) => p !== "" && p !== ".");
  if (!root || !(ROOTS as readonly string[]).includes(root) || parts[0] === "") throw new Refused(`an entry sits outside every root: ${JSON.stringify(name)}`);
  return root as Root;
}

const clean = (name: string) => path.posix.normalize(name.replace(/^(\.\/)+/, "")).replace(/\/+$/, "");

/**
 * Checks one entry on its own: its path, and a link's target, must stay
 * inside its root lexically. Whether either passes through a symlink is
 * checkLinks's, once every symlink in the archive is known, since tar makes
 * a link wherever it comes and the filesystem follows it whatever its order.
 */
export function checkEntry(e: Entry): void {
  const root = rootOf(e.name);
  if (e.type === "symlink") {
    const target = e.link ?? "";
    if (target === "" || target.startsWith("/")) throw new Refused(`a symlink points outside its root: ${JSON.stringify(e.name)}`);
    const to = path.posix.normalize(path.posix.join(path.posix.dirname(clean(e.name)), target));
    if (to !== root && !to.startsWith(`${root}/`)) throw new Refused(`a symlink points outside its root: ${JSON.stringify(e.name)}`);
  }
  if (e.type === "hardlink" && rootOf(e.link ?? "") !== root) throw new Refused(`a hard link points outside its root: ${JSON.stringify(e.name)}`);
}

/**
 * With every symlink in the archive known (`links`, their cleaned paths):
 * refuses an entry, or a hard link's target, whose path passes through a
 * symlink; and a symlink whose target, walked a component at a time from the
 * link's own directory, passes through one, so a chain of links can't climb
 * out of its root (home/l1 -> ".", then home/l3 -> "l1/l1/../../etc").
 */
export function checkLinks(e: Entry, links: Set<string>): void {
  const through = (p: string, what: string, last: boolean) => {
    const parts = clean(p).split("/");
    for (let i = 1; i < parts.length + (last ? 1 : 0); i++) {
      if (links.has(parts.slice(0, i).join("/"))) throw new Refused(`${what} passes through a symlink: ${JSON.stringify(e.name)}`);
    }
  };
  through(e.name, "an entry", false);
  if (e.type === "hardlink") through(e.link ?? "", "a hard link", true);
  if (e.type === "symlink") {
    const at = path.posix.dirname(clean(e.name)).split("/");
    for (const part of (e.link ?? "").split("/")) {
      if (part === "" || part === ".") continue;
      // Stepping on from a link, by a name or by `..`, resolves where no lexical walk can see.
      if (links.has(at.join("/"))) throw new Refused(`a symlink's target passes through a symlink: ${JSON.stringify(e.name)}`);
      if (part === "..") {
        if (at.length <= 1) throw new Refused(`a symlink points outside its root: ${JSON.stringify(e.name)}`);
        at.pop();
      } else at.push(part);
    }
  }
}

/**
 * The pax keys an entry's own extended header may carry: the three this walk
 * reads (path, linkpath, size), and those GNU tar --format=pax and bsdtar
 * write that change no entry's name or length. A global header may carry
 * none of the three.
 */
const PAX_INERT = ["mtime", "atime", "ctime", "uid", "gid", "uname", "gname", "comment", "charset", "hdrcharset"];
const PAX_ENTRY = new Set(["path", "linkpath", "size", ...PAX_INERT]);
const PAX_GLOBAL = new Set(PAX_INERT);
const PAX_INERT_PREFIXES = ["SCHILY.xattr.", "LIBARCHIVE.xattr.", "LIBARCHIVE.creationtime"];

const field = (h: Buffer, at: number, len: number) => {
  const b = h.subarray(at, at + len);
  const z = b.indexOf(0);
  return (z < 0 ? b : b.subarray(0, z)).toString("utf8");
};

function octal(h: Buffer, at: number, len: number): number {
  if (h[at] & 0x80) {
    // GNU's base-256, for a size past 8 GiB.
    let n = 0;
    for (let i = at + 1; i < at + len; i++) n = n * 256 + h[i];
    return n;
  }
  const s = field(h, at, len).trim();
  if (s !== "" && !/^[0-7]+$/.test(s)) throw new Refused("a tar header is malformed");
  return s === "" ? 0 : parseInt(s, 8);
}

function pax(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    const sp = body.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(body.subarray(i, sp).toString(), 10);
    if (!(len > 0) || i + len > body.length) throw new Refused("a tar pax header is malformed");
    const rec = body.subarray(sp + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Reads a tar stream to its end, calling `each` with every entry it holds,
 * and refuses any kind but files, directories and links. ustar, GNU's long
 * names and pax's path and linkpath are understood.
 */
export async function walkEntries(tar: Readable, each: (e: Entry) => DataSink | void): Promise<number> {
  let buf: Buffer = Buffer.alloc(0);
  let skip = 0;
  let collect: { kind: "L" | "K" | "x" | "g"; left: number; parts: Buffer[] } | null = null;
  let next: { path?: string; link?: string; size?: number } = {};
  // The extended headers ahead of the next entry, one of each kind at most, so
  // no order of them can make this walk and tar settle a name differently.
  let ahead = new Set<string>();
  // A file's data still to hand to its sink, ahead of its padding.
  let data = 0;
  let sink: DataSink | null = null;
  let ended = false;
  let count = 0;
  for await (const chunk of tar as AsyncIterable<Buffer>) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (ended) {
        buf = Buffer.alloc(0);
        break;
      }
      if (skip > 0) {
        const n = Math.min(skip, buf.length);
        if (sink && data > 0) {
          const take = Math.min(n, data);
          sink.data(buf.subarray(0, take));
          data -= take;
        }
        if (collect) {
          const take = Math.min(n, collect.left);
          collect.parts.push(buf.subarray(0, take));
          collect.left -= take;
        }
        buf = buf.subarray(n);
        skip -= n;
        if (skip > 0) break;
        if (sink) {
          sink.end();
          sink = null;
        }
        if (collect) {
          const body = Buffer.concat(collect.parts);
          if (collect.kind === "L" || collect.kind === "K") {
            if (next[collect.kind === "L" ? "path" : "link"] !== undefined) throw new Refused("an entry carries both a GNU long name and a pax one");
            if (collect.kind === "L") next.path = field(body, 0, body.length);
            else next.link = field(body, 0, body.length);
          }
          else {
            const attrs = pax(body);
            // Only keys this walk reads, or that change no entry's name or length: anything else
            // tar might read differently is refused, so the two never split the stream apart.
            const allowed = collect.kind === "x" ? PAX_ENTRY : PAX_GLOBAL;
            const unread = Object.keys(attrs).filter((k) => !allowed.has(k) && !PAX_INERT_PREFIXES.some((p) => k.startsWith(p)));
            if (unread.length) throw new Refused(`a tar pax header carries ${unread[0]}, which this import doesn't read`);
            if (collect.kind === "x") {
              // tar lets a pax name beat a GNU long one whatever their order: carrying both is refused.
              if ((attrs.path !== undefined && ahead.has("L")) || (attrs.linkpath !== undefined && ahead.has("K"))) {
                throw new Refused("an entry carries both a GNU long name and a pax one");
              }
              if (attrs.path !== undefined) next.path = attrs.path;
              if (attrs.linkpath !== undefined) next.link = attrs.linkpath;
              if (attrs.size !== undefined) {
                // As tar does, the record overrides the header's size field.
                if (!/^\d{1,15}$/.test(attrs.size)) throw new Refused("a tar pax size isn't a decimal length");
                next.size = Number(attrs.size);
              }
            }
          }
          collect = null;
        }
        continue;
      }
      if (buf.length < 512) break;
      const h = buf.subarray(0, 512);
      buf = buf.subarray(512);
      if (h.every((b) => b === 0)) {
        ended = true;
        continue;
      }
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
      if (octal(h, 148, 8) !== sum) throw new Refused("a tar header's checksum is wrong");
      const type = String.fromCharCode(h[156] || 0x30);
      const header = octal(h, 124, 12);
      const size = type === "x" || type === "g" || type === "L" || type === "K" ? header : (next.size ?? header);
      const padded = Math.ceil(size / 512) * 512;
      if (type === "L" || type === "K" || type === "x" || type === "g") {
        if (size > 1 << 20) throw new Refused("a tar extended header is too long");
        if (type !== "g") {
          if (ahead.has(type)) throw new Refused(`an entry carries two '${type}' headers`);
          ahead.add(type);
        }
        collect = { kind: type, left: size, parts: [] };
        skip = padded;
        continue;
      }
      const prefix = field(h, 257, 6).startsWith("ustar") ? field(h, 345, 155) : "";
      const name = next.path ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
      const link = next.link ?? field(h, 157, 100);
      next = {};
      ahead = new Set();
      const kind = type === "0" || type === "7" ? "file" : type === "5" ? "dir" : type === "2" ? "symlink" : type === "1" ? "hardlink" : null;
      if (!kind) throw new Refused(`an entry is neither a file, a directory nor a link: ${JSON.stringify(name)}`);
      // Only a file carries data: one that claims any, tar could read past.
      if (kind !== "file" && size !== 0) throw new Refused(`a ${kind} entry claims data: ${JSON.stringify(name)}`);
      const mode = octal(h, 100, 8) & 0o7777;
      sink = each({ name, type: kind, size, mode, ...(kind === "symlink" || kind === "hardlink" ? { link } : {}) }) || null;
      count++;
      skip = kind === "file" ? padded : 0;
      data = kind === "file" ? size : 0;
      if (sink && skip === 0) {
        sink.end();
        sink = null;
      }
    }
  }
  if (!ended || skip > 0 || collect || ahead.size) throw new Refused("the archive's tar is cut short");
  return count;
}

/** Every entry of the payload checked, nothing written: the count, or a refusal naming the first entry refused. */
export async function checkPayload(tar: Readable): Promise<number> {
  const entries: Entry[] = [];
  const names = new Map<string, Entry["type"]>();
  const count = await walkEntries(tar, (e) => {
    checkEntry(e);
    // Written once each: a second entry by a name, but a directory again, would replace or follow the first.
    const name = clean(e.name);
    const was = names.get(name);
    if (was && !(was === "dir" && e.type === "dir")) throw new Refused(`an entry comes twice: ${JSON.stringify(e.name)}`);
    names.set(name, e.type);
    entries.push(e.type === "file" || e.type === "dir" ? { name: e.name, type: e.type, size: 0 } : e);
  });
  const links = new Set(entries.filter((e) => e.type === "symlink").map((e) => clean(e.name)));
  for (const e of entries) checkLinks(e, links);
  return count;
}

/**
 * The tar pattern for the CLI logs of afk's server's own one-shot calls
 * (`one-turn.ts`, `account-check.ts`), which run Claude Code in the server's
 * home and so log under `~/.claude/projects/<that home, as the CLI names
 * it>/`. Nothing resumes them, and an export leaves them out (AFK-13539);
 * the same folder's `memory/`, and every other folder there, it keeps.
 * `serverHome` is the server's HOME and `mount` where it mounts the volume
 * the export tars as `.`, both as the server sees them; null where the home
 * isn't on that volume.
 */
export function oneTurnLogs(serverHome: string, mount: string): string | null {
  const rel = path.posix.relative(mount, serverHome);
  if (!rel || rel.startsWith("..")) return null;
  return `./${rel}/.claude/projects/${serverHome.replace(/[^a-zA-Z0-9]/g, "-")}/*.jsonl`;
}

/**
 * pack's tar: the staged roots, then the home volume as home/, less the
 * one-shot calls' logs (`oneTurnLogs`, from `env`'s AFK_EXPORT_SERVER_HOME and
 * AFK_EXPORT_SERVER_MOUNT, the chart's /data/home and /data unless set). Only
 * names starting `.` are renamed, which the staged roots' never do, and
 * symlinks' targets are left as they are: GNU tar's --transform, or bsdtar's
 * -s, which takes it only before the first name.
 */
export function packTarArgs(o: { gnu: boolean; stage: string; home: string; env: Record<string, string | undefined> }): string[] {
  const logs = oneTurnLogs(o.env.AFK_EXPORT_SERVER_HOME ?? "/data/home", o.env.AFK_EXPORT_SERVER_MOUNT ?? "/data");
  const exclude = logs ? ["--exclude", logs] : [];
  const rename = o.gnu ? ["--transform", "s,^\\.,home,S"] : ["-s", ",^\\.,home,S"];
  return ["-c", "-f", "-", "--format=pax", ...exclude, ...rename, "-C", o.stage, "pg", "openbao", "secrets", "-C", o.home, "."];
}

/** An archive's name in a folder of them: `<hub>-<UTC stamp>.afkmove`. */
export const archiveName = (hub: string, at: Date) =>
  `${hub}-${at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.afkmove`;

/**
 * Keeps the newest `keep` of `hub`'s archives in `dir` and deletes the rest,
 * with any `.partial` an export killed mid-write left. Touches no other file.
 */
export function prune(dir: string, hub: string, keep: number): string[] {
  const mine = new RegExp(`^${hub.replace(/[^A-Za-z0-9-]/g, "\\$&")}-(\\d{8}T\\d{6}Z)\\.afkmove(\\.partial)?$`);
  const names = readdirSync(/*turbopackIgnore: true*/ dir).filter((n) => mine.test(n));
  const partial = names.filter((n) => n.endsWith(".partial"));
  const whole = names.filter((n) => !n.endsWith(".partial")).sort().reverse();
  const gone = [...whole.slice(Math.max(keep, 0)), ...partial];
  for (const n of gone) rmSync(path.join(/*turbopackIgnore: true*/ dir, n), { force: true });
  return gone;
}

/** Writes through a `.partial` beside `file`, renamed into place once whole, so a folder never holds half an archive by its own name. */
export function partialWriter(file: string): { out: Writable; done: () => void } {
  const partial = `${file}.partial`;
  const out = createWriteStream(partial, { mode: 0o600 });
  return { out, done: () => renameSync(partial, file) };
}

/**
 * Writes the payload's entries into `stage` through the same walk that
 * checked them, so what is written is exactly what was checked, and no tar
 * program reads the stream another way. Only after checkPayload passed it.
 * Nothing is overwritten or followed: a file is made exclusively, a link
 * where nothing is, a directory only where none is; owners aren't kept, and
 * modes keep their permission bits alone, with the owner's read and write.
 */
export async function extractPayload(tar: Readable, stage: string): Promise<number> {
  const root = path.resolve(/*turbopackIgnore: true*/ stage);
  const at = (name: string) => {
    const p = path.resolve(/*turbopackIgnore: true*/ root, clean(name));
    if (!p.startsWith(`${root}${path.sep}`)) throw new Refused(`an entry lands outside the stage: ${JSON.stringify(name)}`);
    return p;
  };
  const dir = (p: string) => {
    if (!existsSync(/*turbopackIgnore: true*/ p)) mkdirSync(p, { recursive: true, mode: 0o755 });
    else if (!lstatSync(/*turbopackIgnore: true*/ p).isDirectory()) throw new Refused(`an entry's directory is already something else: ${JSON.stringify(p)}`);
  };
  return walkEntries(tar, (e) => {
    const p = at(e.name);
    if (e.type === "dir") return dir(p);
    dir(path.dirname(p));
    if (e.type === "symlink") return symlinkSync(e.link ?? "", p);
    if (e.type === "hardlink") return linkSync(at(e.link ?? ""), p);
    const fd = openSync(/*turbopackIgnore: true*/ p, "wx", ((e.mode ?? 0o644) & 0o755) | 0o600);
    return {
      data: (chunk) => {
        for (let off = 0; off < chunk.length; ) off += writeSync(fd, chunk, off, chunk.length - off);
      },
      end: () => closeSync(fd),
    };
  });
}

/**
 * The import's first step, in its pod: the archive at `file` verified, every
 * entry of its payload checked, and only then written into `stage` by the
 * same walk (extractPayload). A refusal at any check writes nothing to `stage`.
 */
export async function unpack(file: string, o: { signingPublic: string; archivePrivate: string; stage: string }): Promise<{ manifest: Manifest; entries: number }> {
  const manifest = await verifyArchive(file, o.signingPublic);
  const entries = await checkPayload(openPayload(file, manifest, o.archivePrivate));
  await extractPayload(openPayload(file, manifest, o.archivePrivate), o.stage);
  return { manifest, entries };
}
