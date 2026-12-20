import { NextResponse } from "next/server";
import { getTodo } from "@/lib/store/bound/products";
import { readJourneyReleased } from "@/lib/todo-journey";
import { releasesUnreadAt } from "@/lib/releases-read";
import { releasesReaderOf } from "@/lib/releases-reader";
import { carriesUnreadAt } from "@/lib/carries-kept";
import { FAILED_HEADER } from "@/lib/route-timings";
import { readRoute } from "@/lib/read-memo";
import { sightFrom } from "@/lib/access";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Where a todo's change has got to (AFK-1663): each thing released in a repo
 * it landed in, place by place, for its journey's last step. A read of its
 * own, since Releases can take seconds on a chained product. It reads only
 * the rows Releases shows the person asking (`releasesSeenBy`), with whose
 * approval a move waits on as they read it (AFK-14586).
 *
 * Not memoised (AFK-2270): its Releases is the product's kept reading
 * (`keptReleases`), which answers from memory and so names no tables a
 * memo could stand on; a memo would keep the answer past the reading.
 * Where Releases' first reading failed, or the reading of what its places
 * carry (`carries-kept.ts`, AFK-10005), `released` is null beside
 * `retryAt`, when afk reads it again, marked failed for route timings
 * (AFK-8806), so the step says it couldn't be read rather than Loading….
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const released = await readJourneyReleased(todo, undefined, sightFrom(req), await releasesReaderOf(req, todo.productId));
  const retryAt = released === null ? (releasesUnreadAt(todo.productId) ?? carriesUnreadAt(todo.productId)) : null;
  if (retryAt) return NextResponse.json({ released, retryAt }, { headers: { [FAILED_HEADER]: "unread" } });
  return NextResponse.json({ released });
});
