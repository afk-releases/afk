import { NextResponse } from "next/server";
import { sightFrom } from "@/lib/access";
import { readDeployments } from "@/lib/deployments-read";
import { historyMovesAsked } from "@/lib/domain/deployments";
import { readRoute } from "@/lib/read-memo";
import { waitingJson } from "@/lib/releases-read";
import { releasesReaderOf } from "@/lib/releases-reader";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Deployments at product scope (AFK-5512): every place, where it stands now
 * and what waits to move onto it, read from Releases' kept reading, and its
 * moves from the product's deliveries (`deployments-read.ts`). It writes
 * nothing: a place's Install now, Override and environment controls act on
 * the routes Releases' own controls use. A place line names whose approval
 * it waits on as the person asking reads it (AFK-14586). afk's hub and the cells that follow
 * it go only to an Admin at All clients, as afk's release row does (AFK-1723).
 *
 * Not behind `memo`: what each place runs and what waits to move onto it is
 * Releases' kept reading (`releasesNow`), which moves with git, the
 * environments and the clock, none of which `remember` sees, so a memoised
 * answer could stand stale. Releases' own route leaves it out for the same
 * reason. The rest of the look is the store: targets and chains from reads
 * kept until their tables are written, and one lean statement of moves
 * (`deliveryMovesOf`), which reads no change set or output, and of the
 * evidence only whether a chain step's delivered move recorded a rollback
 * line, after its limit (AFK-6661). `moves` asks for more of them than
 * the first page, Show older's ask (AFK-8984). While Releases' first reading after a
 * boot is under way it answers that it is still being read (AFK-5438), as
 * the product's Releases route answers it, and where that reading failed,
 * when afk reads it again (AFK-8806).
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const q = new URL(req.url).searchParams;
  // `moves`: how many of its moves History asks for, a page of HISTORY_MOVES at a time (AFK-8984).
  const payload = await readDeployments(id, sightFrom(req), historyMovesAsked(q.get("moves")), await releasesReaderOf(req, id));
  if (!payload) return NextResponse.json({ error: "not found" }, { status: 404 });
  return waitingJson(payload, q);
});
