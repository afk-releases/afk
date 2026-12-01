import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { onHub } from "./hub";
import { UPLOADS_ROOT } from "./repo-path";
import { UPLOAD_MAX_BYTES, UPLOADS_META, type UploadEntry, type UploadedRender } from "./upload-protocol";
import { removeTree } from "./remove-tree";

/**
 * A session in a cell attaches what it names (AFK-962). Its runner sends the
 * bytes of each file a tool names with the call (`upload-protocol.ts`); here
 * they are written under the session's own `uploads/<session>/<call>/`, the
 * call's arguments are pointed there, and the directory goes once the call is
 * answered. The tools then read their paths as they always have.
 *
 * On a hub, those directories are the only paths a session's tool may name
 * (`assertHostPath`): the hub's disk holds its keys and every client's data,
 * and a pod naming `/data/home/.afk/accounts/…` to `add_asset` would
 * otherwise have the hub read its own secret into an asset.
 */

/** The directory a session's uploads are written under. */
export function sessionUploads(sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ UPLOADS_ROOT, sessionId);
}

/** One relative path inside an upload: no climbing, no absolute paths, no empty segments. */
function cleanRel(rel: string): string | null {
  if (rel === "") return "";
  const p = rel.replace(/\\/g, "/");
  if (p.startsWith("/") || p.length > 1024) return null;
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) return null;
  return parts.join("/");
}

/** A tool call with its uploads written to disk and its arguments pointed at them. */
export interface Materialised {
  message: unknown;
  /** Remove what was written; a call carrying nothing has nothing to remove. */
  done: () => Promise<void>;
}

/**
 * Write the files a `tools/call` carries in `_meta` under the session's own
 * uploads, and point every argument that names one of them there. A message
 * carrying none is handed back as it came.
 */
export async function materialise(sessionId: string, message: unknown): Promise<Materialised> {
  const msg = message as { method?: unknown; params?: { arguments?: unknown; _meta?: Record<string, unknown> } } | null;
  const entries = msg?.method === "tools/call" ? msg.params?._meta?.[UPLOADS_META] : undefined;
  if (entries === undefined) return { message, done: async () => {} };
  const { [UPLOADS_META]: _carried, ...meta } = msg!.params!._meta!;
  const bare = { ...msg, params: { ...msg!.params, ...(Object.keys(meta).length ? { _meta: meta } : {}) } };
  if (!Object.keys(meta).length) delete (bare.params as { _meta?: unknown })._meta;
  if (!Array.isArray(entries)) throw new Error("the call's uploads are not a list");

  const decoded = (entries as UploadEntry[]).map((e) => ({
    ...e,
    bytes: (e.files ?? []).map((f) => ({ rel: cleanRel(String(f.rel ?? "")), bytes: Buffer.from(String(f.data ?? ""), "base64") })),
  }));
  const total = decoded.reduce((sum, e) => sum + e.bytes.reduce((s, f) => s + f.bytes.length, 0), 0);
  if (total > UPLOAD_MAX_BYTES) {
    throw new Error(`this call carries ${(total / 1024 / 1024).toFixed(1)} MB — a call's files are at most ${UPLOAD_MAX_BYTES / 1024 / 1024} MB`);
  }

  const point = (v: unknown, at: Map<string, string>): unknown => {
    if (typeof v === "string") return at.get(v) ?? v;
    if (Array.isArray(v)) return v.map((x) => point(x, at));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, point(x, at)]));
    return v;
  };
  if ((bare.params as { name?: unknown }).name === "put_in_copy") return holdValues(sessionId, bare, decoded, point);

  await prune(sessionId);
  const dir = path.join(/*turbopackIgnore: true*/ sessionUploads(sessionId), randomUUID());
  const at = new Map<string, string>();
  try {
    for (const [i, e] of decoded.entries()) {
      if (typeof e.at !== "string" || !["file", "dir"].includes(e.kind)) throw new Error("an upload names no path");
      const base = path.join(/*turbopackIgnore: true*/ dir, String(i));
      if (e.kind === "file") {
        if (e.bytes.length !== 1 || e.bytes[0].rel !== "") throw new Error(`${e.at} was sent as a file but carries ${e.bytes.length} parts`);
        const name = path.basename(e.at.replace(/\\/g, "/")) || "file";
        await mkdir(base, { recursive: true });
        await writeFile(path.join(/*turbopackIgnore: true*/ base, name), e.bytes[0].bytes);
        at.set(e.at, path.join(/*turbopackIgnore: true*/ base, name));
        continue;
      }
      await mkdir(base, { recursive: true });
      for (const f of e.bytes) {
        if (!f.rel) throw new Error(`${e.at} carries a file with no clean path inside it`);
        const file = path.join(/*turbopackIgnore: true*/ base, f.rel);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, f.bytes);
      }
      if (e.rendered) await writeFile(/*turbopackIgnore: true*/ `${base}.render.json`, JSON.stringify(e.rendered));
      at.set(e.at, base);
    }
  } catch (e) {
    await removeTree(dir);
    throw e;
  }
  const params = bare.params as { arguments?: unknown };
  params.arguments = point(params.arguments, at);
  // A question's picture is read again while its card is on offer, after
  // the call that asked it has returned, so it stays until it is a day old.
  const kept = (bare.params as { name?: unknown }).name === "ask_questions";
  return { message: bare, done: async () => (kept ? undefined : removeTree(dir)) };
}

/** What a held value's path reads as, in place of a file's. */
export const HELD_VALUE = "afk-held:";

const gh = globalThis as unknown as { __afkHeldValues?: Map<string, { sessionId: string; bytes: Buffer }> };
const heldValues = (gh.__afkHeldValues ??= new Map());

/**
 * A `put_in_copy` call's values (AFK-7610), held in this process's memory
 * for the call alone, never written to the hub's disk: each file it names is
 * pointed at `afk-held:<id>`, which `takeHeld` reads, and the values go once
 * the call is answered, or with the process.
 */
function holdValues(
  sessionId: string,
  bare: { params: unknown },
  decoded: (UploadEntry & { bytes: { rel: string | null; bytes: Buffer }[] })[],
  point: (v: unknown, at: Map<string, string>) => unknown,
): Materialised {
  const at = new Map<string, string>();
  const ids: string[] = [];
  for (const e of decoded) {
    if (typeof e.at !== "string" || e.kind !== "file" || e.bytes.length !== 1 || e.bytes[0].rel !== "") {
      for (const id of ids) heldValues.delete(id);
      throw new Error("a value is sent as one file");
    }
    const id = randomUUID();
    heldValues.set(id, { sessionId, bytes: e.bytes[0].bytes });
    ids.push(id);
    at.set(e.at, `${HELD_VALUE}${id}`);
  }
  const params = bare.params as { arguments?: unknown };
  params.arguments = point(params.arguments, at);
  return {
    message: bare,
    done: async () => {
      for (const id of ids) heldValues.delete(id);
    },
  };
}

/** A value a session's call carries, by the path `holdValues` gave it: null where it is not this session's, or gone. */
export function takeHeld(sessionId: string, at: string): Buffer | null {
  if (!at.startsWith(HELD_VALUE)) return null;
  const held = heldValues.get(at.slice(HELD_VALUE.length));
  return held && held.sessionId === sessionId ? held.bytes : null;
}

/** How long a call's uploads may outlive it: a question's picture, or a call whose server died mid-way. */
const KEEP_MS = 24 * 3_600_000;

/** Remove a session's uploads older than {@link KEEP_MS}. */
async function prune(sessionId: string): Promise<void> {
  const root = sessionUploads(sessionId);
  const calls = await readdir(/*turbopackIgnore: true*/ root).catch(() => [] as string[]);
  await Promise.all(
    calls.map(async (c) => {
      const info = await stat(path.join(/*turbopackIgnore: true*/ root, c)).catch(() => null);
      if (info && Date.now() - info.mtimeMs > KEEP_MS) await removeTree(path.join(/*turbopackIgnore: true*/ root, c));
    }),
  );
}

/**
 * Hold a path a session's tool names to what this afk may read for it. On a
 * Mac a session is on the server's own machine and names its own files. On
 * a hub it names only what its runner uploaded with this call.
 */
export function assertHostPath(sessionId: string | null, filePath: string): void {
  if (!onHub()) return;
  const own = sessionId ? sessionUploads(sessionId) + path.sep : null;
  if (own && path.resolve(/*turbopackIgnore: true*/ filePath).startsWith(own)) return;
  throw new Error(
    `${filePath} is not a file this hub holds for you — a session in a cell names files on its own machine, and its runner sends them with the call`,
  );
}

/**
 * The stills, PDF and lint a pod drew for a design folder it uploaded, where
 * it drew them; null for any other folder.
 */
export async function renderedFor(dir: string): Promise<UploadedRender | null> {
  const resolved = path.resolve(/*turbopackIgnore: true*/ dir);
  if (!resolved.startsWith(UPLOADS_ROOT + path.sep)) return null;
  try {
    return JSON.parse(await readFile(/*turbopackIgnore: true*/ `${resolved}.render.json`, "utf8")) as UploadedRender;
  } catch {
    return null;
  }
}
