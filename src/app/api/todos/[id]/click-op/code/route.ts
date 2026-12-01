import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { sendCode } from "@/lib/click-op-driver";
import { notAPersonRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The code a code-back run's sign-in page handed back (AFK-11666, the
 * Security standard's *Click ops* as AFK-11904 amends it): the approver's
 * paste, sent once to the run's pod and kept nowhere. Nothing here logs
 * the body, and a refusal never repeats it.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Sending a click op's sign-in code");
  if (refused) return refused;
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { code?: unknown } | null;
  if (typeof body?.code !== "string") return NextResponse.json({ error: "Paste the code the sign-in page showed you." }, { status: 400 });
  const sent = await sendCode(id, await actorFrom(req), body.code);
  if (!sent.ok) return NextResponse.json({ error: sent.error }, { status: sent.status });
  return NextResponse.json({ ok: true, run: sent.run });
}
