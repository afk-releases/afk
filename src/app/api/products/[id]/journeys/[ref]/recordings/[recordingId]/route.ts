import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { getRecording } from "@/lib/store/bound/journey-recordings";
import { getJourney } from "@/lib/store/bound/journeys";
import { parseRange } from "@/lib/http-range";
import { journeyClipPath } from "@/lib/repo-path";
import { storedFileHeaders } from "@/lib/stored-file-headers";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; ref: string; recordingId: string }> };

/**
 * A journey recording's files (AFK-1861), served from under
 * `AFK_HOME/clips/journeys` with `Range`, as a slide's clip is (Safari plays
 * no video without it). Its clip by default; `?part=terminal` its
 * terminal's asciicast and `?part=http` its HTTP exchanges as HAR
 * (AFK-1865), both plain text a page reads whole. 404 where the product has
 * no such journey, the recording isn't the journey's, or it has no such
 * file: not recorded, or deleted. A recording's files never change, so
 * their URLs may be cached.
 */
export async function GET(req: Request, { params }: Params) {
  const { id, ref, recordingId } = await params;
  const part = new URL(req.url).searchParams.get("part") ?? "clip";
  const [journey, recording] = await Promise.all([getJourney(ref), getRecording(recordingId)]);
  const name =
    part === "clip" ? recording?.file : part === "terminal" ? recording?.castFile : part === "http" ? recording?.harFile : null;
  if (!journey || journey.productId !== id || !recording || recording.journeyId !== journey.id || !name) {
    return NextResponse.json({ error: `no ${part === "clip" ? "clip" : part}` }, { status: 404 });
  }
  const file = journeyClipPath(journey.id, name);
  let size: number;
  try {
    size = (await stat(/*turbopackIgnore: true*/ file)).size;
  } catch {
    return NextResponse.json({ error: `no ${part === "clip" ? "clip" : part}` }, { status: 404 });
  }
  const mediaType = part === "terminal" ? "application/x-asciicast" : part === "http" ? "application/json" : "video/mp4";
  const headers: Record<string, string> = {
    ...storedFileHeaders({ mediaType }),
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
