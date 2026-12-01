import { NextResponse } from "next/server";
import { getSession } from "@/lib/store/bound/sessions";
import { sessionRow } from "@/lib/explorations";
import { readRoute } from "@/lib/read-memo";
import { explorationFor } from "@/lib/ref-sight";
import type { Exploration } from "@/lib/domain/sessions";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One session's own row, by id, whatever list would otherwise leave it out
 * (AFK-379): `listExplorations` excludes a product manager's own sessions
 * from the Explorations screen's payload outright, `openId` included, so a
 * viewer that has landed on `?session=<id>` for one still needs a way to
 * learn its `job` and `attachId` to know it should render the stage rather
 * than the ordinary chat. Nothing here is secret beyond what the listing
 * routes already hand back for every other session.
 *
 * It is the row Explorations' list gives (`sessionRow`), its status the live
 * one as every list's is (`withLiveStatus`), with its work's owner — a Do's
 * is its todo's (AFK-1132). The session's own page (AFK-831) heads its
 * transcript with it, End asks first or not by what the session is doing
 * now, and its Details reads Owner, Started and who it waits on from it
 * (AFK-1268).
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const session = await getSession(id);
  if (!session) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json(await sessionRow(session));
  // What it filed, created and was woken by may be on a product the reader can't see (AFK-2033).
}, { sight: (row: Exploration, sight) => explorationFor(row, sight) });
