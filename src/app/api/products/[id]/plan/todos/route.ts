import { NextResponse } from "next/server";
import { sightFrom } from "@/lib/access";
import { parseRowKey, UPKEEP } from "@/lib/order";
import { keptPlan } from "@/lib/plan-kept";
import { readPlan } from "@/lib/plan-read";
import { readRoute } from "@/lib/read-memo";
import { DROPPED_ANSWER, DROPPED_INIT, orDropped, wantAsked } from "@/lib/schedule-kept";
import { personFrom } from "@/lib/sign-in";
import { isHiddenKey } from "@/lib/hidden-key";
import type { Sight } from "@/lib/sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One row of Plan as it unfolds (AFK-4525): `?row=` names the row, `upkeep`
 * or any row's key as Plan sent it, an opaque one included (AFK-3785), and
 * the answer is its open todos as the unfolded row draws them, in
 * `orderTodos`' order. Plan's own GET, asked `rows=folded`, sends each row
 * without them. At the product's own pace it answers from the
 * kept Plan reading (`plan-kept.ts`) that Plan's GET keeps fresh, so it makes
 * no statement of its own and its list is the one the row's figures were
 * read from. At `&pace=`, dollars a day, the bars are drawn at that tried
 * pace, so Plan is worked out in the request, as Plan's GET at a tried pace
 * is, and a tried pace a later one dropped answers 409 (AFK-11366). Either
 * reading is cut to the reader's sight, so it is remembered per
 * person. A row the reading doesn't hold, such as one on another product,
 * lists nothing.
 */
const rowGET = readRoute(
  async (req: Request, { params }: Params, sight: Sight) => {
    const { id } = await params;
    const asked = new URL(req.url).searchParams;
    const row = asked.get("row") ?? "";
    // A row Plan sent by an opaque key (AFK-3785) is that key in the reader's own cut reading.
    if (row !== UPKEEP && parseRowKey(row) === null && !isHiddenKey(row)) {
      return NextResponse.json({ error: "row is upkeep or a row's key" }, { status: 400 });
    }
    const plan = await planAt(id, Number(asked.get("pace")), sight);
    // A later pace tried, or one chosen, dropped this one (AFK-11366).
    if (plan === "dropped") return NextResponse.json(DROPPED_ANSWER, DROPPED_INIT);
    if (!plan) return NextResponse.json({ error: "not found" }, { status: 404 });
    const todos = row === UPKEEP ? plan.upkeep.todos : (plan.rows.find((r) => r.key === row)?.todos ?? []);
    return NextResponse.json({ todos });
  },
  { memo: true, perPerson: true },
);

/** The reading a row is cut from: at a tried pace worked out in the request, "dropped" where no viewer wants it any more, else the kept one. */
async function planAt(id: string, tried: number, sight: Sight) {
  if (Number.isFinite(tried) && tried > 0) return await orDropped(readPlan(id, undefined, tried, sight));
  return await keptPlan(id, sight);
}

export async function GET(req: Request, ctx: Params) {
  // The viewer's latest tried pace, outside the memo, which answers once per person and URL (AFK-11366).
  wantAsked((await ctx.params).id, personFrom(req), new URL(req.url).searchParams.get("pace"));
  return await rowGET(req, ctx, sightFrom(req));
}
