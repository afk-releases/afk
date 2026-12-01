import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { prepareKickOff } from "@/lib/kick-off";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressedByFrom } from "@/lib/proof-session";
import { roleWakeRefused } from "../role-wake-refusal";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Hold a kick-off (AFK-1955, AFK-1909's plan, Decided 8): a person's press
 * alone, from the product manager page, which wakes the product manager,
 * unattended, to prepare a kick-off — from the goals on a product that has
 * never held one, and from the Roadmap as it stands, redrawn with the
 * changes it proposes, on one that has. Never waits for money, as a person's
 * press never does (AFK-1948). Refused while a kick-off is already open:
 * only one is open at a time. Proof session's press on a fixture board
 * (AFK-9887) wakes it told so, never as the user's.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Holding a kick-off");
  if (refused) return refused;
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const result = await prepareKickOff(product, undefined, undefined, !!pressedByFrom(req));
  if (!result.ok) {
    if (result.reason === "open") {
      return NextResponse.json({ error: "a kick-off is already open on this product — start it, or end it, before holding another" }, { status: 409 });
    }
    // Replacing an idle product manager is the preparation's own rule, so
    // one still live here is mid-turn — said in this press's words.
    if (result.reason === "already-live") {
      return NextResponse.json({ error: "the product manager is mid-turn on this product — try again once it rests" }, { status: 409 });
    }
    return roleWakeRefused("product_manager", result);
  }
  return NextResponse.json({ sessionId: result.sessionId }, { status: 201 });
}
