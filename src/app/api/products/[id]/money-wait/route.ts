import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { moneyWaitView } from "@/lib/money-wait-view";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** What a role page's pass card and the demo card say while their due wake waits for money (AFK-1948). */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await moneyWaitView(product));
});
