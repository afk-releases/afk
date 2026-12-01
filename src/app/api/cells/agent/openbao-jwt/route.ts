import { NextResponse } from "next/server";
import { openBaoJwt } from "@/lib/cells/coordinator";
import { agentCell, body, refused } from "@/lib/cells/http";
import { OPENBAO_ASK } from "@/lib/cells/requests";
import { readFields } from "@/lib/wire-read";

export const dynamic = "force-dynamic";

/**
 * A JWT for the hub's OpenBao (AFK-811), for one client this cell serves and
 * one purpose: its External Secrets (`eso`), a delivery's copy (`delivery`)
 * or its egress gateway's credentials (`gateway`, AFK-1000). An `eso` one
 * names the environment whose store holds it (AFK-2529): `product`, its
 * slug, and `environment`, its name.
 */
export async function POST(req: Request) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const { clientId, purpose, product, environment } = readFields(OPENBAO_ASK, read);
  if (!clientId || !purpose) return refused(400, "a clientId and a purpose (eso, delivery or gateway) are needed");
  const named = product !== undefined || environment !== undefined;
  const valid = typeof product === "string" && typeof environment === "string";
  if (named && (purpose !== "eso" || !valid)) {
    return refused(400, "an environment is named only on an eso JWT, by a product's slug and integration, demo or do-<ref>");
  }
  try {
    return NextResponse.json(await openBaoJwt(who.cellId, clientId, purpose, valid ? { product, environment } : undefined));
  } catch (e) {
    return refused(403, (e as Error).message);
  }
}
