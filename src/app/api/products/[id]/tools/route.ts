import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { productTools } from "@/lib/tool-call-view";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * This product's declared tools and their recent calls (AFK-991), for its
 * Settings' Tools card. Read-only: a tool is declared by a session's
 * proposal on the user's card, never from here.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!(await getProduct(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await productTools(id));
}, { memo: true });
