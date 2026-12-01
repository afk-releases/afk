import { NextResponse } from "next/server";
import { getSession } from "@/lib/store/bound/sessions";
import { explorationDetailsFor } from "@/lib/exploration-details";
import { readRoute } from "@/lib/read-memo";
import { detailsFor } from "@/lib/ref-sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The store's half of an exploration's details pane (AFK-231): its yield with
 * each row's state, and the trust it changed. The pane folds the rest out of
 * the transcript it already streams, so this never touches the events.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!await getSession(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await explorationDetailsFor(id));
}, { sight: detailsFor });
