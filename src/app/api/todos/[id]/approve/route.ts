import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { countLine } from "@/lib/approvals";
import { approveClickOpAsPerson } from "@/lib/click-op-approve";
import { notAPersonRefusal } from "@/lib/person-only";
import { startDriver } from "@/lib/click-op-driver";
import { CLICK_OPS_OFF, clickOpsOn } from "@/lib/click-ops-switch";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Approve on a click op (AFK-10219, the Security standard's *Click ops*):
 * POST `{ hash }`, the hash of the click op as the person's pane drew it. A
 * person's press alone, on the board's own origin: refused to a session's
 * token, a driver, a proof's steps and Proof session, and a machine. 403
 * where the person isn't in the group the act needs, naming who is; 409
 * where the click op changed since the pane drew it, was approved already
 * or closed; 202 with the count while its group needs more approvals.
 * While Click ops are off it is refused, 409, and nothing is approved; once
 * the gate has its approvals, afk's server starts the driver (AFK-10220),
 * whose run the answer carries, the presser its approver. A click op on
 * afk's own Settings starts no driver: once approved, the approver's
 * browser sends its one call itself (AFK-10224, `settings-call.ts`).
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Approving a click op");
  if (refused) return refused;
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const hash = typeof body.hash === "string" ? body.hash : "";
  if (!hash) return NextResponse.json({ error: "say which click op you approve: its hash, as your pane drew it" }, { status: 400 });
  if (!(await clickOpsOn())) return NextResponse.json({ error: CLICK_OPS_OFF }, { status: 409 });
  const person = await actorFrom(req);
  const result = await approveClickOpAsPerson(id, hash, person);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  if ("waiting" in result) return NextResponse.json({ ok: true, waiting: countLine(result.waiting), gate: result.waiting }, { status: 202 });
  // A write on afk's own Settings starts nothing here: the approver's browser sends it, as their own press (AFK-10224).
  if (result.todo.clickOp?.settings) return NextResponse.json({ ok: true, todo: result.todo });
  // The approval stands whatever the start says; the run says why where none started.
  const started = await startDriver(result.todo.id, person, { checkGroup: false });
  return NextResponse.json({ ok: true, todo: result.todo, ...(started.ok ? { run: started.run } : { notStarted: started.error }) });
}
