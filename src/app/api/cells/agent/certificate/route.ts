import { NextResponse } from "next/server";
import { renew } from "@/lib/cells/joining";
import { agentCell, body, refused } from "@/lib/cells/http";
import { CELL_RENEWAL } from "@/lib/cells/requests";
import { readFields } from "@/lib/wire-read";

export const dynamic = "force-dynamic";

/** A cell's agent renews its short-lived client certificate with the one it holds (AFK-811). */
export async function POST(req: Request) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const { csr } = readFields(CELL_RENEWAL, read);
  if (!csr) return refused(400, "a certificate request is needed");
  try {
    return NextResponse.json(await renew(who.cellId, csr));
  } catch (e) {
    return refused(403, (e as Error).message);
  }
}
