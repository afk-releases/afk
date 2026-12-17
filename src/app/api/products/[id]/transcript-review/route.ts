import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { getTranscriptReviewState, listTranscriptPicks, setTranscriptSamplePct, transcriptReviewTally } from "@/lib/store/bound/transcript-review";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { pickTranscripts, wakeForPicks } from "@/lib/transcript-review-sweep";
import { TRANSCRIPT_SAMPLE_PCT_DEFAULT } from "@/lib/domain/security-reviews";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** How many of the latest picks the Security lead's page lists. */
const RECENT = 20;

/**
 * The security lead's transcript review on this product (AFK-1003): its
 * sample, its tally per job — considered, picked, reviewed, and how many
 * reviews found something, the hit rate the sample is tuned by — and the
 * latest picks with their verdicts.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!(await getProduct(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const state = await getTranscriptReviewState(id);
  return NextResponse.json({
    state,
    samplePct: state?.samplePct ?? TRANSCRIPT_SAMPLE_PCT_DEFAULT,
    tally: await transcriptReviewTally(id),
    picks: await listTranscriptPicks(id, RECENT),
  });
});

/** The user's sample: the share of non-exploration stretches put to the role, 0–100. The role recommends; only this changes it. */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getProduct(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const samplePct = body?.samplePct;
  if (typeof samplePct !== "number" || !Number.isInteger(samplePct) || samplePct < 0 || samplePct > 100) {
    return NextResponse.json({ error: "samplePct must be a whole number from 0 to 100" }, { status: 400 });
  }
  const state = await setTranscriptSamplePct(id, samplePct);
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, `product:${id}`, "product.transcript-sample", { samplePct });
  return NextResponse.json({ state });
}

/** Pick now: the daily pick, run at once, and the role woken for what it picked. */
export async function POST(_req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (!product.rolesOn.includes("security_lead")) {
    return NextResponse.json({ error: "the security lead is not switched on for this product" }, { status: 409 });
  }
  const now = new Date();
  const picks = await pickTranscripts(id, now);
  const woke = await wakeForPicks(product, now);
  return NextResponse.json({ considered: picks.length, picked: picks.filter((p) => p.reason !== "skipped").length, woke });
}
