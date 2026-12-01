import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { landingView } from "@/lib/landing-read";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One landing, in any state and whatever became of its Do (AFK-4951): its
 * head, its queue while it waits, its steps in their stages with each
 * check's needs, wait and usual time, how many are done and about how long
 * is left, and one step's output, redacted on read: `?step=` names it, or
 * the page's rule picks it. Gated `read` at the landing's product.
 *
 * The landing's page polls it (AFK-4952), yet it reads without `memo`
 * (Verification standard 2.16): a running check's tail is written quietly to
 * `check_run_tails`, which bumps no generation, so a memo would serve a tail
 * up to `MEMO_KEEP_MS` (30 s) old.
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const view = await landingView(id, getProduct, new URL(req.url).searchParams.get("step"));
  if (!view) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ landing: view });
});
