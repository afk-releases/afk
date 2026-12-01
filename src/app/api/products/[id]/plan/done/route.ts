import { NextResponse } from "next/server";
import { sightFrom } from "@/lib/access";
import { parseRowKey, UPKEEP } from "@/lib/order";
import { keptPlan } from "@/lib/plan-kept";
import { readRoute } from "@/lib/read-memo";
import { isHiddenKey } from "@/lib/hidden-key";
import type { Sight } from "@/lib/sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One fold of Plan as it opens (AFK-3814): `?row=` names the row, `upkeep`
 * or `epic:<id>`, or the opaque key Plan sent for an epic's row the reader
 * can't see, and the answer is its done todos, newest first, upkeep's
 * of the last 7 days. Only those two rows have a fold, so any other key is
 * refused. It answers from the product's kept Plan reading (`plan-kept.ts`),
 * the one Plan's own GET keeps fresh, so it makes no statement of its own,
 * and its list is the one the fold's count was read from. Every todo it
 * lists is the product's own, but the reading it reads is kept per sight, as
 * Plan's is, so it is remembered per person. A row the reading doesn't hold
 * has no fold, and lists nothing.
 */
const foldGET = readRoute(
  async (req: Request, { params }: Params, sight: Sight) => {
    const { id } = await params;
    const row = new URL(req.url).searchParams.get("row") ?? "";
    // An epic's row Plan sent by an opaque key (AFK-3785) is that key in the reader's own cut reading.
    if (row !== UPKEEP && parseRowKey(row)?.kind !== "epic" && !isHiddenKey(row)) {
      return NextResponse.json({ error: "row is upkeep, epic:<id> or the opaque key Plan sent, the rows with a fold" }, { status: 400 });
    }
    const plan = await keptPlan(id, sight);
    if (!plan) return NextResponse.json({ error: "not found" }, { status: 404 });
    const done = row === UPKEEP ? plan.upkeep.done : (plan.rows.find((r) => r.key === row)?.done ?? []);
    return NextResponse.json({ done });
  },
  { memo: true, perPerson: true },
);

export async function GET(req: Request, ctx: Params) {
  return await foldGET(req, ctx, sightFrom(req));
}
