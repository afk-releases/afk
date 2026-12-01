import { NextResponse } from "next/server";
import { getAssetMeta } from "@/lib/store/bound/assets";

type Params = { params: Promise<{ id: string }> };

/**
 * What a reference needs before it can draw anything: the stored media type,
 * which decides between an image and a chip, plus the name and size the chip
 * shows.
 *
 * A separate request from the bytes because the answer is thirty bytes and
 * the bytes are a megabyte, and because a `[x](asset:id)` link — no bang —
 * must reach the same decision as `![x](asset:id)` without fetching an image
 * it may turn out not to be.
 *
 * Immutable, like the bytes and for the same reason, so the renderer's
 * per-page cache is the only one that ever has to work.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const asset = await getAssetMeta(id);
  if (!asset) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(asset, {
    headers: { "cache-control": "private, max-age=31536000, immutable" },
  });
}
