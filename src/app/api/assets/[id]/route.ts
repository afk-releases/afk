import { NextResponse } from "next/server";
import { getAsset } from "@/lib/store/bound/assets";
import { storedFileHeaders } from "@/lib/stored-file-headers";

type Params = { params: Promise<{ id: string }> };

/**
 * The bytes of one stored file — what an `asset:<id>` reference resolves to
 * once the renderer knows it is an image, and what a file chip's click hands
 * over.
 *
 * Cached forever, honestly: an asset is written once and never edited, and
 * its id is a uuid, so there is no version of it for a cache to be wrong
 * about. Inline by default because the common case is an image the page
 * draws; `?download` is the chip's click. Only a passive type is ever inline,
 * and nothing runs on the board's origin (`storedFileHeaders`, AFK-843).
 *
 * Addressed by id alone, where a session attachment is addressed by the pair.
 * An asset's owner is not in its URL because a reference in a body carries
 * only the id — the prose is the thing that knows whose it is.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  const file = await getAsset(id);
  if (!file) return NextResponse.json({ error: "not found" }, { status: 404 });
  const download = new URL(req.url).searchParams.has("download");
  return new Response(new Uint8Array(file.bytes), {
    headers: {
      ...storedFileHeaders({ mediaType: file.mediaType, name: file.name, download }),
      "content-length": String(file.size),
      "cache-control": "private, max-age=31536000, immutable",
    },
  });
}
