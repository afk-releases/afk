import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { setPace } from "@/lib/store/bound/roadmap";
import { paceView } from "@/lib/pace-view";
import type { PaceView } from "@/lib/pace-view-types";
import { rowFor } from "@/lib/ref-sight";
import { invalidatePaceSpend } from "@/lib/pace-read";
import { nudgeTick } from "@/lib/ready-sweep";
import { noteSettingWrite } from "@/lib/people";
import { readRoute } from "@/lib/read-memo";
import { ORDERS_KEEP_MS } from "@/lib/order-read";
import { sightFrom } from "@/lib/access";
import { planAfterWrite } from "@/lib/plan-kept";
import { DROPPED_ANSWER, DROPPED_INIT, dropTried, freshenSchedule, orDropped, scheduleAfterWrite, wantAsked } from "@/lib/schedule-kept";
import { personFrom } from "@/lib/sign-in";
import { cents } from "@/lib/pace-words";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A product's pace (AFK-1187, P7 of AFK-1179's plan).
 *
 * GET reads what the pace popover shows; `?try=<dollars a day>` adds the
 * order projected at that pace beside its own, which changes nothing.
 *
 * PUT `{ usdPerDay: number | null }` chooses the pace the sweep holds the
 * product to, or with null lets it run unheld again. It ticks the sweep, so
 * a raised pace starts work within the request. The settings log records who
 * chose it, and the pace chosen, null included (AFK-1758). It answers once
 * the Roadmap's kept reading is worked out at the new pace (AFK-1832).
 *
 * The GET is remembered per URL, so the what-if per tried pace, until a
 * table it read is written, the kept schedule moves (AFK-5094) or the shared
 * orders' bucket ends (AFK-1814): Plan's toolbar fetches it on every nudge.
 * It reads the cells' schedule as last kept, and a tried pace works out only
 * its own cell from it, so neither waits for a schedule once one is kept.
 * A tried pace a later one dropped answers 409, which the memo never keeps,
 * and so does one the PUT dropped (AFK-11366).
 */
const memoised = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const raw = new URL(req.url).searchParams.get("try");
  const tried = raw === null || raw === "" ? null : Number(raw);
  if (tried !== null && !(Number.isFinite(tried) && tried >= 0)) {
    return NextResponse.json({ error: "try is a number of dollars a day" }, { status: 400 });
  }
  const view = await orDropped(paceView(id, tried));
  if (view === "dropped") return NextResponse.json(DROPPED_ANSWER, DROPPED_INIT);
  if (!view) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(view);
}, {
  memo: true,
  bucketMs: ORDERS_KEEP_MS,
  // A placed row is named by its epic or the exploration that filed it, which may be on a product the reader can't see (AFK-2033).
  sight: (view: PaceView, sight) => ({ ...view, placed: view.placed.map((r) => rowFor(r, sight)) }),
});

/** The kept schedule freshened outside the memo, so a memoised answer never holds the popover behind a write (AFK-5094). */
export async function GET(req: Request, ctx: Params): Promise<Response> {
  void freshenSchedule();
  // The viewer's latest tried pace, outside the memo, which answers once for everyone sharing the URL (AFK-11366).
  wantAsked((await ctx.params).id, personFrom(req), new URL(req.url).searchParams.get("try"));
  return await memoised(req, ctx);
}

export async function PUT(req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const usd = body.usdPerDay;
  if (usd !== null && !(typeof usd === "number" && Number.isFinite(usd) && usd >= 0)) {
    return NextResponse.json({ error: "usdPerDay is a number of dollars a day, at least 0, or null" }, { status: 400 });
  }
  const usdPerDay = usd === null ? null : cents(usd);
  await setPace(product.id, usdPerDay);
  await noteSettingWrite(req, `product:${product.id}`, "product.pace", { usdPerDay });
  invalidatePaceSpend();
  // A pace still being tried is the stepper's, now chosen: the refreshes below never wait behind it (AFK-11366).
  dropTried(product.id);
  // The Roadmap's kept reading at the new pace before the answer, so the popover's close draws its bars there (AFK-1832).
  await planAfterWrite(product.id, sightFrom(req));
  // And the kept schedule, which the popover's view reads, begun after the write (AFK-5094).
  await scheduleAfterWrite();
  const view = await paceView(product.id, null);
  // The sweep once the answer is worked out, so the two never race for the store (AFK-3676).
  nudgeTick();
  return NextResponse.json(view);
}
