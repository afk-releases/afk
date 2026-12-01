import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { slideClipFile } from "@/lib/store/bound/decks";
import { parseRange } from "@/lib/http-range";
import { clipPath } from "@/lib/repo-path";
import { storedFileHeaders } from "@/lib/stored-file-headers";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A journey slide's clip (AFK-518, adr/0050), served from its file under
 * `AFK_HOME/clips` with `Range` — Safari plays no video without it, opening
 * with `bytes=0-1` and then asking for the rest. A range is answered 206 with
 * just those bytes, streamed from disk; no range gets the whole file.
 *
 * 404 where the slide has no clip, or the retention sweep has deleted it.
 * The stage's URL carries the recording time (`?v=`), so a clip replaced on
 * a re-rehearsal is a new URL, and the browser may cache each one.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  const clip = await slideClipFile(id);
  if (!clip) return NextResponse.json({ error: "no clip" }, { status: 404 });
  const file = clipPath(clip.deckId, clip.file);
  let size: number;
  try {
    size = (await stat(/*turbopackIgnore: true*/ file)).size;
  } catch {
    return NextResponse.json({ error: "no clip" }, { status: 404 });
  }
  const headers: Record<string, string> = {
    ...storedFileHeaders({ mediaType: "video/mp4" }),
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=86400",
  };
  const range = parseRange(req.headers.get("range"), size);
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
  }
  const [start, end] = range ?? [0, size - 1];
  const body = size === 0 ? null : (Readable.toWeb(createReadStream(/*turbopackIgnore: true*/ file, { start, end })) as ReadableStream);
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      ...headers,
      "content-length": String(size === 0 ? 0 : end - start + 1),
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    },
  });
}
