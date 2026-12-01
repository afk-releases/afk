import { NextResponse } from "next/server";
import { personOnly, refused } from "@/lib/cells/http";
import { MAX_WEIGHT, setClientWeight } from "@/lib/capacity";
import { noteSettingWrite } from "@/lib/people";
import { nudgeTick } from "@/lib/ready-sweep";

export const dynamic = "force-dynamic";

/**
 * A client's weight in a cell (AFK-1188): `{ clientId, weight }`, a whole
 * number from 0 to 10. A full cell's Do slots go to its clients in
 * proportion; nothing running is stopped to even things out.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const no = personOnly(req);
  if (no) return no;
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as { clientId?: unknown; weight?: unknown };
  if (typeof body.clientId !== "string") return refused(400, "send clientId");
  const weight = body.weight;
  if (typeof weight !== "number" || !Number.isInteger(weight) || weight < 0 || weight > MAX_WEIGHT) {
    return refused(400, `weight must be a whole number from 0 to ${MAX_WEIGHT}`);
  }
  try {
    await setClientWeight(id, body.clientId, weight);
  } catch (e) {
    return refused(409, e instanceof Error ? e.message : String(e));
  }
  await noteSettingWrite(req, "all", "cell.share", { id, clientId: body.clientId, weight });
  nudgeTick();
  return NextResponse.json({ ok: true });
}
