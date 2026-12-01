import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { clientAllowListView } from "@/lib/gateway/allow-list-view";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A client's own allow-list as its Settings card draws it (AFK-11819). Read
 * only: a session on one of the client's products proposes a change, which
 * that product's Security lead judges, and no press here adds or removes one.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await clientAllowListView(id));
});
