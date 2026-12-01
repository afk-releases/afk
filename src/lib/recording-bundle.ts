import { createWriteStream } from "node:fs";
import { mkdir, open, stat } from "node:fs/promises";
import path from "node:path";

/**
 * A recording's bundle (AFK-3519, AFK-3651): how what a journey's slow run
 * came to travels back to afk from where it was composed, a cell's record
 * pod or a simulator journey's Mac job. It is plain files only: for each,
 * one line of JSON (`{"path":…,"size":…}`) and then exactly its bytes, one
 * after another. A link or anything else that isn't a plain file has no way
 * to be said in it. afk keeps a bundle within {@link RECORDING_MAX_BYTES},
 * then writes each file into the run's own directory, refusing the lot
 * where any path would leave it. The Mac agent, which imports nothing of
 * afk's, writes the same format (`bundleOf` in mac-agent/agent.mts).
 */

/**
 * The most a recording may be, bundled: a composed clip of a long journey and
 * what its run came to. It streams to the hub, never inside a report body.
 * 64 MiB, written as its number so a cell's copy pins to it by type
 * (AFK-8992). Read 23 Nov 2026: the longest of 69 recorded runs was 83 s
 * (journey_recordings in afk-pg), so it allows 6.2 Mbit/s over that run, and
 * no recording was refused for its size in the 45 days to then (check_runs).
 */
export const RECORDING_MAX_BYTES = 67_108_864;
/** The most files a recording holds: its clip and its result, with room to spare. */
export const RECORDING_MAX_FILES = 16;

/** A path in a bundle: relative, in plain segments, with nothing a shell or a reader could trip on. */
function safeRel(p: unknown): string | null {
  if (typeof p !== "string" || p.length === 0 || p.length > 400) return null;
  if (/[\0\r\n\\]/.test(p) || p.startsWith("/")) return null;
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) return null;
  return p;
}

/** The body, written to `to`; false where it ran past the cap, and nothing past it is kept. */
export async function keepBundle(body: ReadableStream<Uint8Array>, to: string, max = RECORDING_MAX_BYTES): Promise<boolean> {
  const out = createWriteStream(to, { mode: 0o600 });
  const done = new Promise<void>((resolve, reject) => {
    out.on("finish", resolve);
    out.on("error", reject);
  });
  let size = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        out.end();
        await done.catch(() => {});
        return false;
      }
      if (!out.write(value)) await new Promise<void>((r) => out.once("drain", () => r()));
    }
  } finally {
    reader.releaseLock();
  }
  out.end();
  await done;
  return true;
}

/**
 * A bundle's files written under `dir`: each header a line of JSON naming a
 * safe relative path and a size, then exactly that many bytes. The first
 * thing that isn't so refuses the lot.
 */
export async function unpack(bundle: string, dir: string): Promise<{ files: number; bytes: number } | { error: string }> {
  const fh = await open(/*turbopackIgnore: true*/ bundle, "r");
  try {
    const total = (await fh.stat()).size;
    const root = path.resolve(/*turbopackIgnore: true*/ dir);
    let at = 0;
    let files = 0;
    let bytes = 0;
    const seen = new Set<string>();
    while (at < total) {
      // A header is at most a path of 400 and its size: 1 KiB is room enough.
      const head = Buffer.alloc(Math.min(1024, total - at));
      await fh.read(head, 0, head.length, at);
      const nl = head.indexOf(0x0a);
      if (nl < 0) return { error: "the recording's bundle has a header that isn't one" };
      let h: { path?: unknown; size?: unknown };
      try {
        h = JSON.parse(head.subarray(0, nl).toString("utf8"));
      } catch {
        return { error: "the recording's bundle has a header that isn't one" };
      }
      const rel = safeRel(h?.path);
      if (!rel) return { error: "the recording names a path outside its own directory" };
      const size = h.size;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || at + nl + 1 + size > total) return { error: `the recording's ${rel} isn't the size it says` };
      if (seen.has(rel)) return { error: `the recording names ${rel} twice` };
      seen.add(rel);
      if (++files > RECORDING_MAX_FILES) return { error: `the recording holds more than ${RECORDING_MAX_FILES} files` };
      const target = path.resolve(/*turbopackIgnore: true*/ root, rel);
      if (!target.startsWith(root + path.sep)) return { error: "the recording names a path outside its own directory" };
      // A directory a file is under is made fresh, never one the bundle already filled with a file.
      const parent = path.dirname(target);
      const parentStat = await stat(/*turbopackIgnore: true*/ parent).catch(() => null);
      if (parentStat && !parentStat.isDirectory()) return { error: `the recording names ${rel} under a file` };
      await mkdir(/*turbopackIgnore: true*/ parent, { recursive: true });
      const out = await open(/*turbopackIgnore: true*/ target, "wx", 0o644).catch(() => null);
      if (!out) return { error: `the recording names ${rel} where a directory is` };
      try {
        const chunk = Buffer.alloc(Math.min(size, 1024 * 1024));
        let left = size;
        let from = at + nl + 1;
        while (left > 0) {
          const n = Math.min(left, chunk.length);
          const { bytesRead } = await fh.read(chunk, 0, n, from);
          if (bytesRead !== n) return { error: `the recording's ${rel} isn't the size it says` };
          await out.write(chunk, 0, n);
          left -= n;
          from += n;
        }
      } finally {
        await out.close();
      }
      bytes += size;
      at += nl + 1 + size;
    }
    return { files, bytes };
  } finally {
    await fh.close();
  }
}
