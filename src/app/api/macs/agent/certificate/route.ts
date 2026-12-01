import { NextResponse } from "next/server";
import { renew } from "@/lib/mac-service/joining";
import { agentMac, body, refused } from "@/lib/mac-service/http";
import { MAC_RENEWAL } from "@/lib/mac-service/requests";
import { readFields } from "@/lib/wire-read";

export const dynamic = "force-dynamic";

/** A Mac's agent renews its short-lived client certificate with the one it holds (AFK-1931), as a cell's does. */
export async function POST(req: Request) {
  const who = await agentMac(req);
  if (who instanceof NextResponse) return who;
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const { csr } = readFields(MAC_RENEWAL, read);
  if (!csr) return refused(400, "a certificate request is needed");
  try {
    return NextResponse.json(await renew(who.macId, csr));
  } catch (e) {
    return refused(403, (e as Error).message);
  }
}
