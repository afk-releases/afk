import { NextResponse } from "next/server";
import { listProductNames } from "@/lib/store/bound/products";
import { sightFrom } from "@/lib/access";
import { readRoute } from "@/lib/read-memo";
import { readVersionsAcross } from "@/lib/versions-across";
import { versionsNow, versionsSeenBy } from "@/lib/versions-read";
import { isWaiting } from "@/lib/domain/releases";
import { readScope, unmatchedScope } from "@/lib/scope-server";
import { seesClient, seesProduct } from "@/lib/sight";

export const dynamic = "force-dynamic";

/**
 * Releases at a client (`?client=`) or at All clients (AFK-5513): a row per
 * live product at its newest moving version (`versions-across.ts`). Cut to
 * the person's sight before any product's versions are read, so neither a
 * product they can't reach nor its count reaches them; the release train's
 * group is cut as its product read cuts it (`versionsSeenBy`). A Mac's
 * person sees everything. It writes nothing.
 *
 * A client or product the person can't reach is answered exactly as one
 * afk doesn't have (AFK-1723), so no one learns which exist by asking. A
 * client is theirs to reach where they hold a role on it or on one of its
 * products, as the switcher shows it.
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
  const seen = async (id: string) => {
    const payload = await versionsNow(id);
    return payload && !isWaiting(payload) ? versionsSeenBy(payload, sight) : payload;
  };
  return NextResponse.json(await readVersionsAcross(ids.filter((id) => seesProduct(sight, id)), seen));
});
