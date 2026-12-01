import { NextResponse } from "next/server";
import { getDesignStill } from "@/lib/store/bound/designs";
import { storedFileHeaders } from "@/lib/stored-file-headers";

type Params = { params: Promise<{ id: string; version: string; board: string[] }> };

/**
 * One board's still (AFK-846): the 2× PNG `publish_design` rendered, for a
 * `design:` card, a pane's list and a transcript row to draw.
 *
 * Stored bytes on the board's origin, so they go out under
 * `storedFileHeaders` like every other (AFK-843): inline only because a PNG
 * is passive, `nosniff`, and the sandboxing CSP. A version's still never
 * changes once drawn, so it caches as an asset does.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id, version, board } = await params;
  const v = Number(version);
  if (!Number.isInteger(v) || v < 1) return NextResponse.json({ error: "not found" }, { status: 404 });
  const file = board.join("/");
  const still = await getDesignStill(id, v, file);
  if (!still) return NextResponse.json({ error: "not found" }, { status: 404 });
  return new Response(new Uint8Array(still.bytes), {
    headers: {
      ...storedFileHeaders({ mediaType: still.mediaType }),
      "content-length": String(still.bytes.length),
      "cache-control": "private, max-age=31536000, immutable",
    },
  });
}
