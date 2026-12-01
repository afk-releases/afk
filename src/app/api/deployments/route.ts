import { NextResponse } from "next/server";
import { listProductNames } from "@/lib/store/bound/products";
import { sightFrom } from "@/lib/access";
import { readDeploymentsAcross } from "@/lib/deployments-read";
import { readRoute } from "@/lib/read-memo";
import { readScope, unmatchedScope } from "@/lib/scope-server";
import { seesClient, seesProduct } from "@/lib/sight";

export const dynamic = "force-dynamic";

/**
 * Deployments at a client (`?client=`) or at All clients (AFK-5512): a row
 * per live product, what its rungs hold and where it stands, read from the
 * store alone (`readDeploymentsAcross`). Cut to the person's sight before any
 * product is read, and a client or product they can't reach is answered as
 * one afk doesn't have (AFK-1723), as Releases across products is. It
 * writes nothing. It reads only the store, so it is remembered (`memo`), and
 * per person on a hub, since afk's hub target counts only for an Admin at
 * All clients.
 */
export const GET = readRoute(async (req: Request) => {
  const params = new URL(req.url).searchParams;
  const read = await readScope(params);
  if ("unmatched" in read) return unmatchedScope(read);
  const sight = sightFrom(req);
  if (read.scope) {
    const s = read.scope;
    const reached = s.kind === "product" ? seesProduct(sight, s.productIds[0]) : seesClient(sight, s.clientId) || s.productIds.some((id) => seesProduct(sight, id));
    if (!reached) return unmatchedScope({ unmatched: `${s.kind} ${params.get(s.kind)}` });
  }
  const ids = read.scope
    ? read.scope.productIds
    : (await listProductNames()).filter((p) => p.status === "active").map((p) => p.id);
  return NextResponse.json(await readDeploymentsAcross(ids.filter((id) => seesProduct(sight, id)), sight));
}, { memo: true, perPerson: true });
