import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { lastLandings } from "@/lib/environments/view";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The Repos card's landing lines (AFK-637): each repo's last landing with
 * its checks. No product keeps a long-lived environment since AFK-10070, so
 * the environment lines this once answered beside them went with AFK-10549.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json({ landings: await lastLandings(product) });
});
