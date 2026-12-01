import { NextResponse } from "next/server";
import { getDesignShare, revokeDesignShare } from "@/lib/store/bound/designs";
import { actorFrom } from "@/lib/actor";

type Params = { params: Promise<{ id: string; share: string }> };

/** Revoke a share link (AFK-845): the design origin refuses its page and its frames from the next request. */
export async function DELETE(req: Request, { params }: Params) {
  const { id, share } = await params;
  const found = await getDesignShare({ id: share });
  if (!found || found.designId !== id) return NextResponse.json({ error: "no such share" }, { status: 404 });
  await revokeDesignShare(share, await actorFrom(req));
  return NextResponse.json({ revoked: share });
}
