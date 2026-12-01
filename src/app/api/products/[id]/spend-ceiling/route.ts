import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { setSpendCeiling, spendCeilingFor } from "@/lib/spend-ceiling";
import type { ProductSpendCeiling } from "@/lib/domain/route-contracts";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

function toDetail(row: Awaited<ReturnType<typeof spendCeilingFor>>): ProductSpendCeiling {
  return {
    capUsd: row?.capUsd ?? null,
    currentReadingUsd: row?.readingUsd ?? null,
    firedCount: row?.firedCount ?? 0,
  };
}

/**
 * This product's weekly spend ceiling (AFK-342): the user's own control.
 * `null`
 * clears it — no ceiling, the ready sweep never blocks on it.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  if (!await getProduct(id)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const body = await req.json().catch(() => ({}));
  const capUsd = body?.capUsd;
  if (capUsd !== null && (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd < 0)) {
    return NextResponse.json({ error: "capUsd must be a number of at least 0, or null" }, { status: 400 });
  }
  await setSpendCeiling(id, capUsd);
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, `product:${id}`, "product.spend-ceiling", { capUsd });
  return NextResponse.json(toDetail(await spendCeilingFor(id)));
}
