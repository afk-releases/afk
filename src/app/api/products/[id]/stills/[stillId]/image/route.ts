import { readFile } from "node:fs/promises";
import { NextResponse } from "next/server";
import { getStill } from "@/lib/store/bound/stills";
import { stillPath } from "@/lib/repo-path";
import { storedFileHeaders } from "@/lib/stored-file-headers";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; stillId: string }> };

/**
 * A todo's still (AFK-1866), served from its file under `AFK_HOME/stills`.
 * 404 where the product has no such still, or it isn't taken. A still's
 * screenshot never changes, so its URL may be cached.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id, stillId } = await params;
  const still = await getStill(stillId);
  if (!still || still.productId !== id || !still.file || !still.mediaType) return NextResponse.json({ error: "no still" }, { status: 404 });
  const bytes = await readFile(stillPath(still.file)).catch(() => null);
  if (!bytes) return NextResponse.json({ error: "no still" }, { status: 404 });
  return new Response(new Uint8Array(bytes), {
    headers: { ...storedFileHeaders({ mediaType: still.mediaType }), "content-length": String(bytes.length), "cache-control": "private, max-age=86400" },
  });
}
