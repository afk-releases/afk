import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { clientPlatformsView } from "@/lib/click-op-platforms-view";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The Click-op platforms card on a client's Settings (AFK-11817): the
 * client's own declarations, afk's own and the two switches. Read only: a
 * session on one of its products proposes a platform, and that product's
 * Security lead judges it.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await clientPlatformsView(id));
}, { memo: true });
