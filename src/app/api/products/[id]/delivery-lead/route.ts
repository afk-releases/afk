import { NextResponse } from "next/server";
import { getDeliveryLeadState } from "@/lib/store/bound/delivery-lead";
import { getProduct } from "@/lib/store/bound/products";
import { deliveryLeadDay } from "@/lib/delivery-lead";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The Delivery lead's last day on this product (AFK-1189): whether its
 * Balance standard is accepted or still being drafted, the last order it
 * wrote for upkeep with its reasons, the incidents it checked, and the
 * filers it asked about stale todos with their answers — what its page
 * shows beside its sessions.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!(await getProduct(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const [day, state] = await Promise.all([deliveryLeadDay(id), getDeliveryLeadState(id)]);
  return NextResponse.json({ ...day, draftedAt: state?.draftedAt ?? null });
});
