import { NextResponse } from "next/server";
import { revokeGrant } from "@/lib/store/bound/reach";
import { actorFrom } from "@/lib/actor";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; grant: string }> };

/** Revoke a grant this client gave (AFK-993); the row stays, stamped with who and when. */
export async function DELETE(req: Request, { params }: Params) {
  const { id, grant } = await params;
  const you = await actorFrom(req);
  const revoked = await revokeGrant(grant, id, you?.name ?? "Signed in", you?.id ?? null);
  if (!revoked) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(revoked);
}
