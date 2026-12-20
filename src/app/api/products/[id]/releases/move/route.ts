import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";
import { sightFrom } from "@/lib/access";
import { AFK_RELEASE_ROW, moveNow, waitingJson } from "@/lib/releases-read";
import { adminAll } from "@/lib/sight";
import { moveReadBy } from "@/lib/releases-reader";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A move opened on Releases (AFK-1660): `?row=<row key>&index=<move>`, its
 * gates as evidence lines, what waits on it and what it carries
 * (`readMove`). It writes nothing: a gate's Override is the delivery's own
 * override route, held to a Production approver there. afk's own release
 * row is an Admin's at All clients (AFK-1723): anyone else is answered as
 * though nothing waited there. While Releases' first reading after a boot
 * is under way it answers that it is still being read, as the product's
 * Releases route does (AFK-5438), and where that reading failed, when afk
 * reads it again (AFK-8806). Whose approval a gate or a rollback waits on
 * is read for the person asking, as Releases reads it (`moveReadBy`,
 * AFK-14591).
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const url = new URL(req.url);
  const row = url.searchParams.get("row") ?? "";
  const index = Number(url.searchParams.get("index"));
  if (!row || !Number.isInteger(index) || index < 0) return NextResponse.json({ error: "name a row and a move's index" }, { status: 400 });
  const sheet = row === AFK_RELEASE_ROW && !adminAll(sightFrom(req)) ? null : await moveNow(id, row, index);
  if (!sheet) return NextResponse.json({ error: "nothing waits to move there" }, { status: 404 });
  return waitingJson(await moveReadBy(sheet, req, id), url.searchParams);
});
