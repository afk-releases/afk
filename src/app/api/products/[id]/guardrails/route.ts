import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { guardrailPage } from "@/lib/guardrails/hold";
import { setGuardrailSwitch } from "@/lib/held-settings";
import { actorFrom } from "@/lib/actor";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A product's held guardrail changes as the Security lead's page shows them
 * (AFK-1004, AFK-2863): whether they're held, the Security lead's last few
 * verdicts with their rules, and any widening waiting on the user.
 */
export const GET = readRoute(
  async (_req: Request, { params }: Params) => {
    const { id } = await params;
    if (!(await getProduct(id))) return NextResponse.json({ error: "no such product" }, { status: 404 });
    return NextResponse.json(await guardrailPage(id));
  },
  { memo: true },
);

/**
 * `{ which: "hold", on }`: switch the hold. On is written at once; off is
 * answered 202, held for another Guardrail approver, on a hub.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getProduct(id))) return NextResponse.json({ error: "no such product" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { which?: unknown; on?: unknown };
  if (body.which !== "hold" || typeof body.on !== "boolean") {
    return NextResponse.json({ error: 'say which ("hold") and on: true or false' }, { status: 400 });
  }
  const out = await setGuardrailSwitch(id, body.on, await actorFrom(req));
  if (out.kind === "error") return NextResponse.json({ error: out.error }, { status: out.status });
  if (out.kind === "held") return NextResponse.json({ ok: true, held: out.held }, { status: 202 });
  return NextResponse.json({ ok: true, ...(await guardrailPage(id)) });
}
